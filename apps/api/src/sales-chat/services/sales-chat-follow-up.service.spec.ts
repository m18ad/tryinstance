import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SalesChatFollowUpService } from './sales-chat-follow-up.service';

vi.mock('@instance/ai-connectors', () => ({
  sanitizeDmOutput: (text: string) => text,
}));

describe('SalesChatFollowUpService - sendFollowUpNow', () => {
  const companyId = 'comp_1';
  const followUpId = 'fu_1';
  const conversationId = 'conv_1';

  let mockPrisma: any;
  let mockAi: any;
  let service: SalesChatFollowUpService;

  beforeEach(() => {
    mockPrisma = {
      pendingFollowUp: {
        // an empty message means "auto-write the follow-up"
        findUnique: vi.fn().mockResolvedValue({
          id: followUpId,
          conversationId,
          message: '',
          instagramAccountId: 'ig_1',
          instagramUserId: 'user_1',
          conversation: { instagramAccount: { companyId }, aiAgentConfig: {}, messages: [] },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([{ direction: 'INBOUND', content: 'How much is it?' }]),
      },
      company: { findUnique: vi.fn().mockResolvedValue({ name: 'Acme', customSalesPrompt: null }) },
      salesPrompt: { findUnique: vi.fn().mockResolvedValue(null) },
      instagramUserProfile: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    mockAi = {
      dispatchCompletion: vi.fn().mockResolvedValue({ content: 'Hi! Still interested?' }),
    };
    service = new SalesChatFollowUpService(mockPrisma, mockAi);
  });

  it('does not load private whisper notes into the AI transcript', async () => {
    await service.sendFollowUpNow(companyId, followUpId);

    expect(mockPrisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId, messageType: { not: 'INTERNAL_NOTE' } },
      }),
    );
  });

  it('wraps the transcript in conversation_transcript tags', async () => {
    await service.sendFollowUpNow(companyId, followUpId);

    const prompt = mockAi.dispatchCompletion.mock.calls[0][1].messages[0].content;
    expect(prompt).toContain('<conversation_transcript>');
    expect(prompt).toContain('Lead: How much is it?');
    expect(prompt).toContain('</conversation_transcript>');
  });

  it('still sends the generated follow-up and marks it as sent', async () => {
    const sendFn = vi.fn().mockResolvedValue({});

    const result = await service.sendFollowUpNow(companyId, followUpId, sendFn);

    expect(result).toEqual({ success: true, message: 'Hi! Still interested?' });
    expect(sendFn).toHaveBeenCalledWith(companyId, conversationId, 'Hi! Still interested?');
    expect(mockPrisma.pendingFollowUp.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SENT' }) }),
    );
  });
});
