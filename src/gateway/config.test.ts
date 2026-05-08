import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGatewayConfig, resolveFeishuAccount } from './config.js';

describe('gateway config', () => {
  test('defaults Feishu channel to disabled when config is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dexter-gateway-config-'));
    try {
      const cfg = loadGatewayConfig(join(dir, 'missing.json'));
      expect(cfg.channels.feishu).toEqual({ enabled: false, accounts: {}, allowFrom: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves Feishu account credentials from env and preserves open ids', () => {
    const originalAppId = process.env.FEISHU_APP_ID;
    const originalAppSecret = process.env.FEISHU_APP_SECRET;
    process.env.FEISHU_APP_ID = 'cli_app_id';
    process.env.FEISHU_APP_SECRET = 'cli_secret';

    const dir = mkdtempSync(join(tmpdir(), 'dexter-gateway-config-'));
    const path = join(dir, 'gateway.json');
    writeFileSync(path, JSON.stringify({
      channels: {
        feishu: {
          enabled: true,
          allowFrom: ['ou_user'],
          accounts: {
            default: {
              groupAllowFrom: ['oc_group'],
            },
          },
        },
      },
    }));

    try {
      const cfg = loadGatewayConfig(path);
      const account = resolveFeishuAccount(cfg, 'default');
      expect(account.appId).toBe('cli_app_id');
      expect(account.appSecret).toBe('cli_secret');
      expect(account.allowFrom).toEqual(['ou_user']);
      expect(account.groupAllowFrom).toEqual(['oc_group']);
      expect(account.dmPolicy).toBe('allowlist');
      expect(account.groupPolicy).toBe('allowlist');
      expect(account.requireMention).toBe(true);
    } finally {
      if (originalAppId === undefined) delete process.env.FEISHU_APP_ID;
      else process.env.FEISHU_APP_ID = originalAppId;
      if (originalAppSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = originalAppSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
