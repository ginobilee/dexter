import { createChannelManager } from './channels/manager.js';
import { createFeishuPlugin } from './channels/feishu/plugin.js';
import type { FeishuInboundMessage } from './channels/feishu/index.js';
import { createWhatsAppPlugin } from './channels/whatsapp/plugin.js';
import {
  assertOutboundAllowed,
  sendMessageWhatsApp,
  type WhatsAppInboundMessage,
} from './channels/whatsapp/index.js';
import { resolveRoute } from './routing/resolve-route.js';
import { resolveSessionStorePath, upsertSessionMeta } from './sessions/store.js';
import { loadGatewayConfig, type GatewayConfig } from './config.js';
import { runAgentForMessage, isSessionRunning, enqueueForSession } from './agent-runner.js';
import { cleanMarkdownForWhatsApp } from './utils.js';
import { startCronRunner } from '../cron/runner.js';
import { ensureHeartbeatCronJob } from '../cron/heartbeat-migration.js';
import {
  isBotMentioned,
  recordGroupMessage,
  getAndClearGroupHistory,
  formatGroupHistoryContext,
  noteGroupMember,
  formatGroupMembersList,
} from './group/index.js';
import type { GroupContext } from '../agent/prompts.js';
import { appendFileSync } from 'node:fs';
import { dexterPath } from '../utils/paths.js';
import { getSetting } from '../utils/config.js';

const LOG_PATH = dexterPath('gateway-debug.log');
const FEISHU_ACK_MESSAGE = '分析中...';
function debugLog(msg: string) {
  appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`);
}

export type GatewayService = {
  stop: () => Promise<void>;
  snapshot: () => Record<string, { accountId: string; running: boolean; connected?: boolean }>;
};

type GatewayInboundMessage = {
  id?: string;
  channel: 'whatsapp' | 'feishu';
  accountId: string;
  chatId: string;
  chatType: 'direct' | 'group';
  from: string;
  senderId: string;
  senderName?: string;
  body: string;
  timestamp?: number;
  mentionedBot?: boolean;
  mentionedJids?: string[];
  selfJid?: string | null;
  selfLid?: string | null;
  selfE164?: string | null;
  groupSubject?: string;
  groupParticipants?: string[];
  replyToJid?: string;
  sendComposing: () => Promise<void>;
  reply: (text: string) => Promise<void>;
};

function elide(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + '...';
}

function fromWhatsAppInbound(inbound: WhatsAppInboundMessage): GatewayInboundMessage {
  return { ...inbound, channel: 'whatsapp' };
}

function fromFeishuInbound(inbound: FeishuInboundMessage): GatewayInboundMessage {
  return { ...inbound, channel: 'feishu' };
}

function formatOutboundAnswer(channel: GatewayInboundMessage['channel'], answer: string): string {
  if (channel === 'whatsapp') return cleanMarkdownForWhatsApp(answer).trim();
  return answer.trim();
}

async function sendGatewayReply(inbound: GatewayInboundMessage, answer: string): Promise<void> {
  const cleanedAnswer = formatOutboundAnswer(inbound.channel, answer);
  if (!cleanedAnswer) return;

  if (inbound.channel === 'whatsapp' && inbound.chatType === 'direct') {
    await sendMessageWhatsApp({
      to: inbound.replyToJid ?? inbound.from,
      body: cleanedAnswer,
      accountId: inbound.accountId,
    });
    return;
  }

  await inbound.reply(cleanedAnswer);
}

async function sendProcessingAck(inbound: GatewayInboundMessage): Promise<void> {
  if (inbound.channel !== 'feishu') return;
  try {
    await inbound.reply(FEISHU_ACK_MESSAGE);
    debugLog('[gateway] sent feishu processing ack');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    debugLog(`[gateway] failed to send feishu processing ack: ${msg}`);
  }
}

async function handleInbound(cfg: GatewayConfig, inbound: GatewayInboundMessage): Promise<void> {
  const bodyPreview = elide(inbound.body.replace(/\n/g, ' '), 50);
  const isGroup = inbound.chatType === 'group';
  console.log(`Inbound ${inbound.channel} message ${inbound.from} (${inbound.chatType}, ${inbound.body.length} chars): "${bodyPreview}"`);
  debugLog(`[gateway] handleInbound channel=${inbound.channel} from=${inbound.from} isGroup=${isGroup} body="${inbound.body.slice(0, 30)}..."`);

  // --- Group-specific: track member, check mention gating ---
  if (isGroup) {
    noteGroupMember(inbound.chatId, inbound.senderId, inbound.senderName);

    const mentioned = inbound.channel === 'feishu'
      ? inbound.mentionedBot === true
      : isBotMentioned({
          mentionedJids: inbound.mentionedJids,
          selfJid: inbound.selfJid,
          selfLid: inbound.selfLid,
          selfE164: inbound.selfE164,
          body: inbound.body,
        });
    debugLog(`[gateway] group mention check: mentioned=${mentioned}`);

    if (inbound.channel === 'whatsapp' && !mentioned) {
      // Buffer the message for future context but don't reply
      recordGroupMessage(inbound.chatId, {
        senderName: inbound.senderName ?? inbound.senderId,
        senderId: inbound.senderId,
        body: inbound.body,
        timestamp: inbound.timestamp ?? Date.now(),
      });
      debugLog(`[gateway] group message buffered (no mention), skipping reply`);
      return;
    }
  }

  // --- Routing: use chatId for groups (group JID), senderId for DMs ---
  const peerId = isGroup ? inbound.chatId : inbound.senderId;
  const route = resolveRoute({
    cfg,
    channel: inbound.channel,
    accountId: inbound.accountId,
    peer: { kind: inbound.chatType, id: peerId },
  });

  const storePath = resolveSessionStorePath(route.agentId);
  upsertSessionMeta({
    storePath,
    sessionKey: route.sessionKey,
    channel: inbound.channel,
    to: inbound.from,
    accountId: route.accountId,
    agentId: route.agentId,
  });

  // Start typing indicator loop to keep it alive during long agent runs
  const TYPING_INTERVAL_MS = 5000; // Refresh every 5 seconds
  let typingTimer: ReturnType<typeof setInterval> | undefined;

  const startTypingLoop = async () => {
    await inbound.sendComposing();
    typingTimer = setInterval(() => { void inbound.sendComposing(); }, TYPING_INTERVAL_MS);
  };

  const stopTypingLoop = () => {
    if (typingTimer) {
      clearInterval(typingTimer);
      typingTimer = undefined;
    }
  };

  try {
    // Defense-in-depth: verify WhatsApp outbound destination before any messaging
    // For groups, use chatId (the group JID); for DMs, use replyToJid
    if (inbound.channel === 'whatsapp') {
      const outboundTarget = isGroup ? inbound.chatId : inbound.replyToJid ?? inbound.from;
      try {
        assertOutboundAllowed({ to: outboundTarget, accountId: inbound.accountId });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        debugLog(`[gateway] outbound BLOCKED: ${msg}`);
        console.log(msg);
        return;
      }
    }

    await startTypingLoop();
    await sendProcessingAck(inbound);

    // --- Build query: for groups, include buffered history context ---
    let query = inbound.body;
    let groupContext: GroupContext | undefined;

    if (isGroup) {
      const history = getAndClearGroupHistory(inbound.chatId);
      query = formatGroupHistoryContext({
        history,
        currentSenderName: inbound.senderName ?? inbound.senderId,
        currentSenderId: inbound.senderId,
        currentBody: inbound.body,
      });
      debugLog(`[gateway] group query with ${history.length} history entries`);

      const membersList = formatGroupMembersList({
        groupId: inbound.chatId,
        participants: inbound.groupParticipants,
      });
      groupContext = {
        groupName: inbound.groupSubject,
        membersList: membersList || undefined,
        activationMode: 'mention',
      };
    }

    console.log(`Processing message with agent...`);
    const model = getSetting('modelId', 'gpt-5.6-sol') as string;
    const modelProvider = getSetting('provider', 'openai') as string;

    // If agent is already running for this session, enqueue for mid-run injection
    if (isSessionRunning(route.sessionKey)) {
      debugLog(`[gateway] agent busy for session=${route.sessionKey}, enqueueing`);
      enqueueForSession(route.sessionKey, model, query, 'next', `${inbound.channel}:${route.sessionKey}`);
      return;
    }

    debugLog(`[gateway] running agent for session=${route.sessionKey}`);
    const startedAt = Date.now();
    const answer = await runAgentForMessage({
      sessionKey: route.sessionKey,
      query,
      model,
      modelProvider,
      channel: inbound.channel,
      groupContext,
    });
    const durationMs = Date.now() - startedAt;
    debugLog(`[gateway] agent answer length=${answer.length}`);

    // Stop typing loop before sending reply
    stopTypingLoop();

    if (answer.trim()) {
      debugLog(`[gateway] sending ${inbound.channel} reply to ${isGroup ? inbound.chatId : inbound.from}`);
      await sendGatewayReply(inbound, answer);
      console.log(`Sent reply (${answer.length} chars, ${durationMs}ms)`);
      debugLog(`[gateway] reply sent`);
    } else {
      console.log(`Agent returned empty response (${durationMs}ms)`);
      debugLog(`[gateway] empty answer, not sending`);
    }
  } catch (err) {
    stopTypingLoop();
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`Error: ${msg}`);
    debugLog(`[gateway] ERROR: ${msg}`);
  }
}

export async function startGateway(params: { configPath?: string } = {}): Promise<GatewayService> {
  const whatsappPlugin = createWhatsAppPlugin({
    loadConfig: () => loadGatewayConfig(params.configPath),
    onMessage: async (inbound) => {
      const current = loadGatewayConfig(params.configPath);
      await handleInbound(current, fromWhatsAppInbound(inbound));
    },
  });
  const feishuPlugin = createFeishuPlugin({
    loadConfig: () => loadGatewayConfig(params.configPath),
    onMessage: async (inbound) => {
      const current = loadGatewayConfig(params.configPath);
      await handleInbound(current, fromFeishuInbound(inbound));
    },
  });
  const whatsappManager = createChannelManager({
    plugin: whatsappPlugin,
    loadConfig: () => loadGatewayConfig(params.configPath),
  });
  const feishuManager = createChannelManager({
    plugin: feishuPlugin,
    loadConfig: () => loadGatewayConfig(params.configPath),
  });
  await whatsappManager.startAll();
  await feishuManager.startAll();

  ensureHeartbeatCronJob(params.configPath);
  const cron = startCronRunner({ configPath: params.configPath });

  return {
    stop: async () => {
      cron.stop();
      await Promise.all([
        whatsappManager.stopAll(),
        feishuManager.stopAll(),
      ]);
    },
    snapshot: () => ({
      ...Object.fromEntries(
        Object.entries(whatsappManager.getSnapshot()).map(([key, value]) => [`whatsapp:${key}`, value]),
      ),
      ...Object.fromEntries(
        Object.entries(feishuManager.getSnapshot()).map(([key, value]) => [`feishu:${key}`, value]),
      ),
    }),
  };
}
