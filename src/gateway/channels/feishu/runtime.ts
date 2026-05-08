import {
  createLarkChannel,
  LoggerLevel,
  type LarkChannel,
  type MentionInfo,
  type NormalizedMessage,
} from '@larksuiteoapi/node-sdk';
import type { FeishuInboundMessage } from './types.js';

type FeishuAccessPolicy = {
  allowFrom: string[];
  dmPolicy: 'allowlist' | 'open' | 'disabled';
  groupPolicy: 'open' | 'allowlist' | 'disabled';
  groupAllowFrom: string[];
  requireMention: boolean;
};

function normalizeDomain(domain: string): string | undefined {
  const value = domain.trim().toLowerCase();
  if (!value || value === 'feishu') return undefined;
  if (value === 'lark') return 'https://open.larksuite.com';
  return domain;
}

function hasWildcard(list: string[]): boolean {
  return list.includes('*');
}

function messageMatchesAllowlist(msg: NormalizedMessage, allowlist: string[]): boolean {
  if (hasWildcard(allowlist)) return true;
  return allowlist.includes(msg.senderId) || allowlist.includes(msg.chatId);
}

export function checkFeishuMessageAccess(
  msg: NormalizedMessage,
  policy: FeishuAccessPolicy,
): { allowed: boolean; reason?: string } {
  if (msg.chatType === 'p2p') {
    if (policy.dmPolicy === 'disabled') return { allowed: false, reason: 'dm_disabled' };
    if (policy.dmPolicy === 'open') return { allowed: true };
    if (!policy.allowFrom.length) return { allowed: false, reason: 'dm_allowlist_empty' };
    return messageMatchesAllowlist(msg, policy.allowFrom)
      ? { allowed: true }
      : { allowed: false, reason: 'sender_not_allowlisted' };
  }

  if (policy.groupPolicy === 'disabled') return { allowed: false, reason: 'group_disabled' };
  if (policy.requireMention && !msg.mentionedBot) return { allowed: false, reason: 'no_mention' };
  if (policy.groupPolicy === 'open') return { allowed: true };
  if (!policy.groupAllowFrom.length) return { allowed: false, reason: 'group_allowlist_empty' };
  return hasWildcard(policy.groupAllowFrom) || policy.groupAllowFrom.includes(msg.chatId)
    ? { allowed: true }
    : { allowed: false, reason: 'group_not_allowlisted' };
}

export function toFeishuInboundMessage(params: {
  accountId: string;
  msg: NormalizedMessage;
  channel: Pick<LarkChannel, 'send'>;
}): FeishuInboundMessage | null {
  const { msg } = params;
  const body = msg.content.trim();
  if (!body) return null;
  return {
    id: msg.messageId,
    accountId: params.accountId,
    chatId: msg.chatId,
    chatType: msg.chatType === 'group' ? 'group' : 'direct',
    from: msg.senderId,
    senderId: msg.senderId,
    senderName: msg.senderName,
    body,
    timestamp: msg.createTime,
    mentionedBot: msg.mentionedBot,
    mentions: msg.mentions as MentionInfo[],
    sendComposing: async () => {},
    reply: async (text: string) => {
      await params.channel.send(
        msg.chatId,
        { markdown: text },
        { replyTo: msg.messageId },
      );
    },
  };
}

export async function monitorFeishuChannel(params: {
  accountId: string;
  appId: string;
  appSecret: string;
  domain: string;
  allowFrom: string[];
  dmPolicy: 'allowlist' | 'open' | 'disabled';
  groupPolicy: 'open' | 'allowlist' | 'disabled';
  groupAllowFrom: string[];
  requireMention: boolean;
  abortSignal: AbortSignal;
  onMessage: (msg: FeishuInboundMessage) => Promise<void>;
  onStatus?: (status: { connected: boolean; lastError?: string | null }) => void;
}): Promise<void> {
  const channel = createLarkChannel({
    appId: params.appId,
    appSecret: params.appSecret,
    transport: 'websocket',
    domain: normalizeDomain(params.domain),
    source: 'dexter',
    loggerLevel: LoggerLevel.info,
    includeRawEvent: false,
  });

  const unsubscribeMessage = channel.on('message', async (msg) => {
    const access = checkFeishuMessageAccess(msg, {
      allowFrom: params.allowFrom,
      dmPolicy: params.dmPolicy,
      groupPolicy: params.groupPolicy,
      groupAllowFrom: params.groupAllowFrom,
      requireMention: params.requireMention,
    });
    if (!access.allowed) return;

    const inbound = toFeishuInboundMessage({ accountId: params.accountId, msg, channel });
    if (!inbound) return;
    await params.onMessage(inbound);
  });
  const unsubscribeError = channel.on('error', (error) => {
    params.onStatus?.({ connected: false, lastError: error.message });
  });
  const unsubscribeReconnecting = channel.on('reconnecting', () => {
    params.onStatus?.({ connected: false, lastError: 'reconnecting' });
  });
  const unsubscribeReconnected = channel.on('reconnected', () => {
    params.onStatus?.({ connected: true, lastError: null });
  });

  const cleanup = async () => {
    unsubscribeMessage();
    unsubscribeError();
    unsubscribeReconnecting();
    unsubscribeReconnected();
    await channel.disconnect().catch(() => undefined);
    params.onStatus?.({ connected: false, lastError: null });
  };

  try {
    await channel.connect();
    params.onStatus?.({ connected: true, lastError: null });
    await new Promise<void>((resolve) => {
      if (params.abortSignal.aborted) {
        resolve();
        return;
      }
      params.abortSignal.addEventListener('abort', () => resolve(), { once: true });
    });
  } finally {
    await cleanup();
  }
}
