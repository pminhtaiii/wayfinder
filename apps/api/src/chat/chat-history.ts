import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { ChatMessageCryptoService } from '@/common/chat-message-crypto.service';
import { ListMessagesQueryDto } from './dto/list-messages-query.dto';
import { MemoryQueryDto } from './dto/memory-query.dto';
import { Prisma, ChatMessage } from '@prisma/client';

export class ChatHistory {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cryptoService: ChatMessageCryptoService,
  ) {}
  async listMessages(userId: string, sessionId: string, query: ListMessagesQueryDto) {
    const session = await this.prisma.chatSession.findFirst({
      where: {
        id: sessionId,
        userId,
        deletedAt: null,
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const where: Prisma.ChatMessageWhereInput = {
      sessionId,
    };

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;
    if (query.cursor) {
      const parts = query.cursor.split('_');
      if (parts.length === 2) {
        cursorDate = new Date(parts[0]);
        cursorId = parts[1];
      } else {
        cursorDate = new Date(query.cursor);
      }
    }

    let messages: ChatMessage[] = [];
    let nextCursor: string | null = null;

    if (query.direction === 'before') {
      if (cursorDate && cursorId) {
        where.OR = [
          {
            createdAt: { lt: cursorDate },
          },
          {
            createdAt: cursorDate,
            id: { lt: cursorId },
          },
        ];
      } else if (cursorDate) {
        where.createdAt = { lt: cursorDate };
      }

      const rawMessages = await this.prisma.chatMessage.findMany({
        where,
        take: query.limit + 1,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });

      if (rawMessages.length > query.limit) {
        rawMessages.pop();
        const lastMsg = rawMessages[rawMessages.length - 1];
        nextCursor = `${lastMsg.createdAt.toISOString()}_${lastMsg.id}`;
      }

      messages = rawMessages.reverse();
    } else {
      if (cursorDate && cursorId) {
        where.OR = [
          {
            createdAt: { gt: cursorDate },
          },
          {
            createdAt: cursorDate,
            id: { gt: cursorId },
          },
        ];
      } else if (cursorDate) {
        where.createdAt = { gt: cursorDate };
      }

      const rawMessages = await this.prisma.chatMessage.findMany({
        where,
        take: query.limit + 1,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      if (rawMessages.length > query.limit) {
        rawMessages.pop();
        const lastMsg = rawMessages[rawMessages.length - 1];
        nextCursor = `${lastMsg.createdAt.toISOString()}_${lastMsg.id}`;
      }

      messages = rawMessages;
    }

    const totalCount = await this.prisma.chatMessage.count({
      where: {
        sessionId,
      },
    });

    const decryptedMessages = await Promise.all(
      messages.map(async (m) => {
        const decryptedContent = await this.cryptoService.decryptMessageContent(m);
        return {
          id: m.id,
          sender: m.sender,
          type: m.type,
          content: decryptedContent,
          createdAt: m.createdAt,
        };
      }),
    );

    return {
      messages: decryptedMessages,
      nextCursor,
      totalCount,
    };
  }

  async getMemory(userId: string, sessionId: string, query: MemoryQueryDto) {
    const session = await this.prisma.chatSession.findFirst({
      where: {
        id: sessionId,
        userId,
        deletedAt: null,
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const lastSummaryMessage = await this.prisma.chatMessage.findFirst({
      where: {
        sessionId,
        type: 'SUMMARY',
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const whereClause: Prisma.ChatMessageWhereInput = {
      sessionId,
      type: 'STANDARD',
    };

    if (query.unsummarizedOnly && lastSummaryMessage) {
      whereClause.OR = [
        { createdAt: { gt: lastSummaryMessage.createdAt } },
        {
          createdAt: lastSummaryMessage.createdAt,
          id: { gt: lastSummaryMessage.id },
        },
      ];
    }

    const recentStandardMessages = await this.prisma.chatMessage.findMany({
      where: whereClause,
      take: query.recentCount,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const decryptedRecentMessages = await Promise.all(
      recentStandardMessages.reverse().map(async (m) => {
        const decryptedContent = await this.cryptoService.decryptMessageContent(m);
        return {
          id: m.id,
          sender: m.sender,
          content: decryptedContent,
          createdAt: m.createdAt,
        };
      }),
    );

    let decryptedSummary: string | null = null;
    if (lastSummaryMessage) {
      decryptedSummary = await this.cryptoService.decryptMessageContent(lastSummaryMessage);
    }

    const totalMessageCount = await this.prisma.chatMessage.count({
      where: {
        sessionId,
      },
    });

    return {
      summary: decryptedSummary,
      recentMessages: decryptedRecentMessages,
      totalMessageCount,
    };
  }
}
