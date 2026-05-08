import { describe, expect, test } from 'bun:test';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { checkFeishuMessageAccess, toFeishuInboundMessage } from './runtime.js';

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_123',
    chatId: 'oc_group',
    chatType: 'group',
    senderId: 'ou_user',
    senderName: 'Ada',
    content: 'hello',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1710000000000,
    ...overrides,
  };
}

describe('checkFeishuMessageAccess', () => {
  test('allows direct messages from allowlisted sender ids', () => {
    const result = checkFeishuMessageAccess(message({ chatType: 'p2p', chatId: 'oc_dm' }), {
      allowFrom: ['ou_user'],
      dmPolicy: 'allowlist',
      groupPolicy: 'disabled',
      groupAllowFrom: [],
      requireMention: true,
    });
    expect(result.allowed).toBe(true);
  });

  test('blocks group messages without a bot mention when required', () => {
    const result = checkFeishuMessageAccess(message({ mentionedBot: false }), {
      allowFrom: ['*'],
      dmPolicy: 'open',
      groupPolicy: 'open',
      groupAllowFrom: ['*'],
      requireMention: true,
    });
    expect(result).toEqual({ allowed: false, reason: 'no_mention' });
  });

  test('allows group messages from allowlisted chat ids', () => {
    const result = checkFeishuMessageAccess(message(), {
      allowFrom: [],
      dmPolicy: 'disabled',
      groupPolicy: 'allowlist',
      groupAllowFrom: ['oc_group'],
      requireMention: true,
    });
    expect(result.allowed).toBe(true);
  });
});

describe('toFeishuInboundMessage', () => {
  test('normalizes SDK messages into gateway inbound messages and replies with markdown', async () => {
    const sends: unknown[] = [];
    const inbound = toFeishuInboundMessage({
      accountId: 'default',
      msg: message({ content: '  财报摘要  ' }),
      channel: {
        send: async (...args: unknown[]) => {
          sends.push(args);
          return { messageId: 'reply' };
        },
      },
    });

    expect(inbound?.chatType).toBe('group');
    expect(inbound?.body).toBe('财报摘要');
    await inbound?.reply('好的');
    expect(sends).toEqual([
      ['oc_group', { markdown: '好的' }, { replyTo: 'om_123' }],
    ]);
  });

  test('drops empty text messages', () => {
    expect(toFeishuInboundMessage({
      accountId: 'default',
      msg: message({ content: '   ' }),
      channel: { send: async () => ({ messageId: 'reply' }) },
    })).toBeNull();
  });
});
