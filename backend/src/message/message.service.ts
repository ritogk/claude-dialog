import { Injectable, NotFoundException } from '@nestjs/common';
import { DynamoService } from '../dynamo/dynamo.service';
import { ClaudeService } from '../claude/claude.service';
import { ConversationService } from '../conversation/conversation.service';
import { MessageResponseDto } from './dto';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class MessageService {
  constructor(
    private readonly dynamoService: DynamoService,
    private readonly claudeService: ClaudeService,
    private readonly conversationService: ConversationService,
  ) {}

  async listByConversation(conversationId: string): Promise<MessageResponseDto[]> {
    const items = await this.dynamoService.query({
      pk: `CONV#${conversationId}`,
      skPrefix: 'MSG#',
    });

    return items.map((item) => this.toResponseDto(item));
  }

  async saveMessage(
    conversationId: string,
    role: string,
    content: string,
  ): Promise<MessageResponseDto> {
    const msgId = uuidv4();
    const now = new Date().toISOString();

    const item = {
      PK: `CONV#${conversationId}`,
      SK: `MSG#${now}#${msgId}`,
      id: msgId,
      conversationId,
      role,
      content,
      createdAt: now,
    };

    await this.dynamoService.putItem(item);

    return this.toResponseDto(item);
  }

  private estimateTokens(text: string): number {
    // Japanese text: ~1.5 chars per token; ASCII: ~4 chars per token
    // Use conservative estimate biased toward Japanese
    return Math.ceil(text.length / 1.5);
  }

  private trimToTokenLimit(
    messages: Array<{ role: string; content: string }>,
    maxTokens: number,
  ): Array<{ role: string; content: string }> {
    let totalTokens = 0;
    const result: Array<{ role: string; content: string }> = [];

    // Keep messages from newest to oldest, then reverse
    for (let i = messages.length - 1; i >= 0; i--) {
      const msgTokens = this.estimateTokens(messages[i].content);
      if (totalTokens + msgTokens > maxTokens && result.length > 0) {
        break;
      }
      totalTokens += msgTokens;
      result.unshift(messages[i]);
    }

    // Ensure first message is from user (Claude API requirement)
    while (result.length > 0 && result[0].role !== 'user') {
      result.shift();
    }

    return result;
  }

  async getHistory(
    conversationId: string,
    maxTokens = 50000,
  ): Promise<Array<{ role: string; content: string }>> {
    const items = await this.dynamoService.query({
      pk: `CONV#${conversationId}`,
      skPrefix: 'MSG#',
    });

    const messages = items.map((item) => ({
      role: item.role as string,
      content: item.content as string,
    }));

    return this.trimToTokenLimit(messages, maxTokens);
  }

  async *sendAndStream(
    conversationId: string,
    content: string,
  ): AsyncGenerator<{ type: string; text?: string; title?: string }> {
    // Verify conversation exists
    const conversation = await this.conversationService.getById(conversationId);
    if (!conversation) {
      throw new NotFoundException(`Conversation ${conversationId} not found`);
    }

    // Save the user message
    await this.saveMessage(conversationId, 'user', content);

    const needsTitle =
      conversation.title === 'New Conversation' ||
      conversation.title === '新しい会話';

    // Get full conversation history for Claude
    const history = await this.getHistory(conversationId);

    // Stream Claude's response
    let fullResponse = '';

    for await (const textDelta of this.claudeService.streamChat(history)) {
      fullResponse += textDelta;
      yield { type: 'content_block_delta', text: textDelta };
    }

    // Save the assistant's full response
    await this.saveMessage(conversationId, 'assistant', fullResponse);

    // Update conversation timestamp
    const now = new Date().toISOString();
    await this.conversationService.updateTimestamp(conversationId, now);

    // Auto-generate title with LLM after first exchange
    if (needsTitle && fullResponse) {
      try {
        const title = await this.claudeService.generateTitle(
          content,
          fullResponse,
        );
        if (title) {
          await this.conversationService.updateTitle(conversationId, title);
          yield { type: 'title_update', title };
        }
      } catch (e) {
        // Title generation failure is non-critical; fall back to truncated message
        const fallback =
          content.length > 50 ? content.substring(0, 50) + '...' : content;
        await this.conversationService.updateTitle(conversationId, fallback);
        yield { type: 'title_update', title: fallback };
      }
    }

    // Send final event
    yield { type: 'message_stop' };
  }

  private toResponseDto(item: Record<string, any>): MessageResponseDto {
    return {
      id: item.id,
      conversationId: item.conversationId,
      role: item.role,
      content: item.content,
      createdAt: item.createdAt,
    };
  }
}
