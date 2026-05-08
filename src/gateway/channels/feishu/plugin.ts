import type { FeishuAccountConfig, GatewayConfig } from '../../config.js';
import { listFeishuAccountIds, resolveFeishuAccount } from '../../config.js';
import type { ChannelPlugin } from '../types.js';
import { monitorFeishuChannel, type FeishuInboundMessage } from './index.js';

export function createFeishuPlugin(params: {
  loadConfig: () => GatewayConfig;
  onMessage: (msg: FeishuInboundMessage) => Promise<void>;
}): ChannelPlugin<GatewayConfig, FeishuAccountConfig> {
  return {
    id: 'feishu',
    config: {
      listAccountIds: (cfg) => listFeishuAccountIds(cfg),
      resolveAccount: (cfg, accountId) => resolveFeishuAccount(cfg, accountId),
      isEnabled: (account, cfg) => account.enabled && cfg.channels.feishu.enabled !== false,
      isConfigured: (account) => Boolean(account.appId && account.appSecret),
    },
    gateway: {
      startAccount: async (ctx) => {
        await monitorFeishuChannel({
          accountId: ctx.accountId,
          appId: ctx.account.appId,
          appSecret: ctx.account.appSecret,
          domain: ctx.account.domain,
          allowFrom: ctx.account.allowFrom,
          dmPolicy: ctx.account.dmPolicy,
          groupPolicy: ctx.account.groupPolicy,
          groupAllowFrom: ctx.account.groupAllowFrom,
          requireMention: ctx.account.requireMention,
          abortSignal: ctx.abortSignal,
          onMessage: params.onMessage,
          onStatus: (status) => {
            ctx.setStatus({
              connected: status.connected,
              lastError: status.lastError ?? null,
            });
          },
        });
      },
    },
    status: {
      defaultRuntime: {
        accountId: 'default',
        running: false,
        connected: false,
        lastError: null,
      },
    },
  };
}
