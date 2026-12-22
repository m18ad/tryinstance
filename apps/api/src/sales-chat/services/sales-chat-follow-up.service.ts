import { Injectable, NotFoundException, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AiConnectorsService } from '../../ai-connectors/ai-connectors.service';
import { sanitizeDmOutput } from '@instance/ai-connectors';
import { SYSTEM_GUARDRAIL_LAYER, HUMAN_VOICE_LAYER } from '../../company/constants/default-prompts';

@Injectable()
export class SalesChatFollowUpService {
  private readonly logger = new Logger(SalesChatFollowUpService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly aiConnectorsService?: AiConnectorsService,
  ) {}

  async storeHumanFollowUp(companyId: string, conversationId: string, message: string) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { instagramAccount: true },
    });

    if (!conversation || conversation.instagramAccount.companyId !== companyId) {
      throw new NotFoundException('Conversation not found');
    }

    await this.prisma.message.create({
      data: {
        conversationId,
        direction: 'OUTBOUND',
        content: message.trim(),
        messageType: 'TEXT',
        automationId: 'human-followup',
        sentAt: new Date(),
      },
    });

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageAt: new Date() },
    });

    return { success: true };
  }

  async getFollowUps(companyId: string, conversationId: string) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { instagramAccount: true },
    });
    if (!conversation || conversation.instagramAccount.companyId !== companyId) {
      throw new NotFoundException('Conversation not found');
    }
    const followUps = await this.prisma.pendingFollowUp.findMany({
      where: { conversationId, status: 'PENDING' },
      orderBy: { scheduledFor: 'asc' },
    });
    return { followUps };
  }

  async cancelFollowUp(companyId: string, followUpId: string) {
    const followUp = await this.prisma.pendingFollowUp.findUnique({
      where: { id: followUpId },
      include: { conversation: { include: { instagramAccount: true } } },
    });
    if (!followUp || followUp.conversation.instagramAccount.companyId !== companyId) {
      throw new NotFoundException('Follow-up not found');
    }
    await this.prisma.pendingFollowUp.delete({
      where: { id: followUpId },
    }).catch(async () => {
      await this.prisma.pendingFollowUp.update({
        where: { id: followUpId },
        data: { status: 'CANCELLED' },
      });
    });
    return { success: true };
  }

  async sendFollowUpNow(
    companyId: string,
    followUpId: string,
    sendMessageFn?: (companyId: string, conversationId: string, message: string) => Promise<any>,
  ) {
    const followUp = await this.prisma.pendingFollowUp.findUnique({
      where: { id: followUpId },
      include: {
        conversation: {
          include: {
            instagramAccount: true,
            messages: {
              where: { direction: 'INBOUND' },
              orderBy: { sentAt: 'desc' },
              take: 1,
            },
          },
        },
      },
    });
    if (!followUp || followUp.conversation.instagramAccount.companyId !== companyId) {
      throw new NotFoundException('Follow-up not found');
    }

    let msgText = followUp.message?.trim() || '';
    const isAutoNudge =
      !msgText ||
      msgText.toLowerCase().includes('auto-write') ||
      msgText.toLowerCase().includes('follow-up nudge');

    if (isAutoNudge) {
      try {
        const [recentMessages, company, salesPromptRecord, profile] = await Promise.all([
          this.prisma.message.findMany({
            // private team whisper notes must never reach the AI (it could repeat them to the customer)
            where: { conversationId: followUp.conversationId, messageType: { not: 'INTERNAL_NOTE' } },
            orderBy: { sentAt: 'desc' },
            take: 20,
          }),
          this.prisma.company.findUnique({
            where: { id: companyId },
            select: { name: true, customSalesPrompt: true },
          }),
          this.prisma.salesPrompt.findUnique({
            where: { companyId },
            select: { salesPrompt: true },
          }),
          this.prisma.instagramUserProfile.findUnique({
            where: {
              instagramAccountId_instagramUserId: {
                instagramAccountId: followUp.instagramAccountId,
                instagramUserId: followUp.instagramUserId,
              },
            },
          }),
        ]);

        const transcript = recentMessages
          .reverse()
          .map((m) => {
            const role = m.direction === 'INBOUND' ? 'Lead' : 'AI';
            const cleanContent = String(m.content || '').replace(/<\/?[^>]+(>|$)/g, '').trim();
            return `${role}: ${cleanContent}`;
          })
          .join('\n');

        const aiConfig = (followUp.conversation.aiAgentConfig as any) || {};
        const leadName = profile?.fullName || profile?.username || 'there';
        const leadUsername = profile?.username || '';
        const rawCompanyPrompt = company?.customSalesPrompt || salesPromptRecord?.salesPrompt;
        let parsedCompanyPrompt = '';
        if (rawCompanyPrompt) {
          try {
            const parsed = typeof rawCompanyPrompt === 'string' ? JSON.parse(rawCompanyPrompt) : rawCompanyPrompt;
            parsedCompanyPrompt = parsed.salesPrompt || rawCompanyPrompt;
          } catch {
            parsedCompanyPrompt = rawCompanyPrompt;
          }
        }

        const promptSource =
          aiConfig.nodePrompt ||
          aiConfig.prompt ||
          aiConfig.systemPrompt ||
          parsedCompanyPrompt ||
          'Helpful, warm, concise sales assistant.';

        const systemInstructions = promptSource
          .replace(/\{name\}/gi, () => leadName)
          .replace(/\{username\}/gi, () => leadUsername);

        const prompt = `${SYSTEM_GUARDRAIL_LAYER}
${HUMAN_VOICE_LAYER}
You are an autonomous sales assistant following up with a prospective buyer.
Brand Voice & Guidelines:
${systemInstructions}

Recent direct message conversation transcript:
<conversation_transcript>
${transcript || 'No previous messages.'}
</conversation_transcript>

Task:
Write a warm, natural, human-like follow-up check-in direct message (under 160 characters) to politely re-engage the prospect. Do NOT repeat yourself. Ask 1 gentle question or offer help based on their last topic.
Format: Return ONLY the exact text message to send. No quotes, no intro preamble, no markdown.`;

        let generated = '';
        if (this.aiConnectorsService) {
          const res = await this.aiConnectorsService.dispatchCompletion(
            companyId,
            {
              messages: [{ role: 'user', content: prompt }],
              temperature: 0.7,
              maxTokens: 80,
            },
            followUp.conversationId,
            {
              overrideRouting: Boolean(aiConfig.overrideAiRouting),
              overrideProviderKey: aiConfig.overrideProviderKey,
              overrideModelId: aiConfig.overrideModelId,
              fallbackProviderKey: aiConfig.fallbackProviderKey,
              fallbackModelId: aiConfig.fallbackModelId,
            },
          );
          generated = (res.content || res.text || '').trim();
        } else if (process.env.GROQ_API_KEY) {
          const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
              messages: [{ role: 'user', content: prompt }],
              max_tokens: 80,
            }),
          });
          if (groqRes.ok) {
            const data = await groqRes.json();
            generated = (data.choices?.[0]?.message?.content || '').trim();
          }
        }

        if (generated) {
          msgText = sanitizeDmOutput(generated);
        }
      } catch (err: any) {
        this.logger.warn(`Failed to dynamically generate follow-up on Send Now: ${err.message}`);
      }
    }

    if (!msgText || msgText.toLowerCase().includes('auto-write') || msgText.toLowerCase().includes('follow-up nudge')) {
      msgText = 'Hey! Just following up on our previous chat. Let me know if you have any questions!';
    }

    if (sendMessageFn) {
      await sendMessageFn(companyId, followUp.conversationId, msgText);
    }

    await this.prisma.pendingFollowUp.update({
      where: { id: followUpId },
      data: { status: 'SENT', sentAt: new Date(), message: msgText },
    });
    return { success: true, message: msgText };
  }
}
