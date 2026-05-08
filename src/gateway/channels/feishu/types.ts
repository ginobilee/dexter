import type { MentionInfo } from '@larksuiteoapi/node-sdk';

export type FeishuInboundMessage = {
  id: string;
  accountId: string;
  chatId: string;
  chatType: 'direct' | 'group';
  from: string;
  senderId: string;
  senderName?: string;
  body: string;
  timestamp?: number;
  mentionedBot: boolean;
  mentions: MentionInfo[];
  sendComposing: () => Promise<void>;
  reply: (text: string) => Promise<void>;
};
