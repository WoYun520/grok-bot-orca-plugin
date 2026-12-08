// Grok Bot 云端接口函数（纯单文件、零外部依赖，仅通过 ctx.fetch 与 api2.cursor.sh 通信）

const API_ORIGIN = 'https://api2.cursor.sh';
const CLIENT_VERSION = '0.78.1';
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function decodeBase64Utf8(b64) {
  if (typeof b64 !== 'string' || !b64) return '';
  const clean = b64.replace(/[\r\n\s=]+/g, '');
  const len = clean.length;
  const out = new Uint8Array(Math.floor((len * 3) / 4));
  let pos = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i) < 128 ? B64_LOOKUP[clean.charCodeAt(i)] : -1;
    const c1 = i + 1 < len && clean.charCodeAt(i + 1) < 128 ? B64_LOOKUP[clean.charCodeAt(i + 1)] : -1;
    const c2 = i + 2 < len && clean.charCodeAt(i + 2) < 128 ? B64_LOOKUP[clean.charCodeAt(i + 2)] : -1;
    const c3 = i + 3 < len && clean.charCodeAt(i + 3) < 128 ? B64_LOOKUP[clean.charCodeAt(i + 3)] : -1;
    if (c0 < 0 || c1 < 0) break;
    out[pos++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) {
      out[pos++] = ((c1 & 15) << 4) | (c2 >> 2);
      if (c3 >= 0) out[pos++] = ((c2 & 3) << 6) | c3;
    }
  }
  return new TextDecoder('utf-8').decode(out.subarray(0, pos));
}

function decodeTranscriptBody(entry) {
  if (!entry || typeof entry.body !== 'string' || !entry.body) return null;
  try {
    const text = decodeBase64Utf8(entry.body);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseAuthSecret(ctx) {
  const raw = ctx && ctx.secrets && typeof ctx.secrets.GROK_BOT_ACCESS_TOKEN === 'string'
    ? ctx.secrets.GROK_BOT_ACCESS_TOKEN.trim()
    : '';
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) {
        return {
          accessToken: parsed.accessToken.trim(),
          teamId: typeof parsed.selectedTeamId === 'number'
            ? parsed.selectedTeamId
            : typeof parsed.teamId === 'number'
              ? parsed.teamId
              : undefined,
        };
      }
    } catch {
      return null;
    }
  }
  return { accessToken: raw, teamId: undefined };
}

function ensureAuth(ctx) {
  const auth = parseAuthSecret(ctx);
  if (!auth) {
    throw new Error(
      '尚未配置 GROK_BOT_ACCESS_TOKEN 密钥：请在「管理应用 › 密钥」填入，或在仓库目录运行 node mirasim/login.mjs 完成浏览器授权写入'
    );
  }
  return auth;
}

function buildHeaders(auth) {
  const headers = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    authorization: 'Bearer ' + auth.accessToken,
    'x-cursor-client-type': 'sand',
    'x-cursor-client-version': CLIENT_VERSION,
    'x-cursor-client-source': 'sand-desktop',
    'x-cursor-client-os': 'darwin',
    'x-sand-box-namespace': 'prod',
    'x-ghost-mode': 'true',
    'x-request-id': makeUuid(),
  };
  if (auth.teamId !== undefined) headers['x-cursor-team-id'] = String(auth.teamId);
  return headers;
}

async function rpc(ctx, auth, service, method, body) {
  const url = API_ORIGIN + '/aiserver.v1.' + service + '/' + method;
  const res = await ctx.fetch(url, {
    method: 'POST',
    headers: buildHeaders(auth),
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    if (!res.ok) throw new Error('云端返回 HTTP ' + res.status);
    throw new Error('云端返回了非 JSON 响应');
  }
  if (!res.ok) {
    const code = (data && (data.code || data.error || data.message)) || ('HTTP_' + res.status);
    if (res.status === 401 || res.status === 403) {
      throw new Error('凭证无效或已过期（' + code + '），请重新更新 GROK_BOT_ACCESS_TOKEN 密钥');
    }
    throw new Error('云端调用失败：' + code + '（HTTP ' + res.status + '）');
  }
  return data || {};
}

function validateBotId(value) {
  if (typeof value !== 'string' || !value || value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('botId 无效');
  }
  return value;
}

function asStr(v) {
  return typeof v === 'string' ? v : '';
}

function asMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return Date.now();
}

function extractTextFromBody(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.kind === 'send-message') {
    if (typeof body.message?.content === 'string') return body.message.content;
    if (typeof body.message?.text === 'string') return body.message.text;
  }
  if (typeof body.content === 'string') return body.content;
  if (typeof body.text === 'string') return body.text;
  if (typeof body.message?.content === 'string') return body.message.content;
  return '';
}

function isUserBody(body) {
  return !!body && typeof body === 'object' && body.kind === 'message' && body.role === 'user';
}

function isBotReplyBody(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.kind === 'send-message') return true;
  return body.kind === 'message' && typeof body.role === 'string' && body.role !== 'user';
}

function toBigIntSeq(val) {
  try {
    return BigInt(String(val || '0'));
  } catch {
    return 0n;
  }
}

function buildTurnsFromEntries(rawEntries, botId) {
  const decoded = (Array.isArray(rawEntries) ? rawEntries : []).map((e) => ({
    seq: String(e && e.seq ? e.seq : '0'),
    updatedSeq: String((e && (e.updatedSeq || e.seq)) || '0'),
    entryId: typeof (e && e.entryId) === 'string' ? e.entryId : '',
    entryKind: asStr(e && e.entryKind),
    body: decodeTranscriptBody(e),
  }));

  decoded.sort((a, b) => {
    const sa = toBigIntSeq(a.seq);
    const sb = toBigIntSeq(b.seq);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });

  let maxUpdated = 0n;
  let oldestSeq = null;
  for (const e of decoded) {
    const s = toBigIntSeq(e.seq);
    if (s > 0n && (oldestSeq === null || s < toBigIntSeq(oldestSeq))) oldestSeq = e.seq;
    const u = toBigIntSeq(e.updatedSeq);
    if (u > maxUpdated) maxUpdated = u;
  }

  const turns = [];
  const byReqId = new Map();

  for (const entry of decoded) {
    const body = entry.body;
    if (!body) continue;
    const text = extractTextFromBody(body).trim();
    if (!text) continue;
    const ts = asMs(body.timestampMs ?? body.createdAtMs ?? body.createdAt);
    const reqId = typeof body.requestId === 'string' && body.requestId ? body.requestId : '';
    const eid = entry.entryId || (typeof body.id === 'string' ? body.id : 'seq-' + entry.seq);

    if (isUserBody(body)) {
      const turn = {
        id: reqId || eid,
        seq: entry.seq,
        botId,
        text,
        createdAt: ts,
        replies: [],
      };
      turns.push(turn);
      if (reqId) byReqId.set(reqId, turn);
    } else if (isBotReplyBody(body)) {
      const reply = { id: eid, seq: entry.seq, text, createdAt: ts };
      let target = reqId ? byReqId.get(reqId) : undefined;
      if (!target && turns.length > 0) {
        const last = turns[turns.length - 1];
        if (last.text && ts - last.createdAt >= -5000 && ts - last.createdAt <= 15 * 60 * 1000) {
          target = last;
        }
      }
      if (target) {
        const idx = target.replies.findIndex((r) => r.id === reply.id);
        if (idx >= 0) target.replies[idx] = reply;
        else target.replies.push(reply);
      } else {
        turns.push({
          id: 'proactive-' + eid,
          seq: entry.seq,
          botId,
          text: '',
          createdAt: ts,
          replies: [reply],
        });
      }
    }
  }

  return {
    turns,
    lastUpdatedSeq: maxUpdated.toString(),
    oldestSeq,
    rawCount: decoded.length,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function status(args, ctx) {
  const auth = parseAuthSecret(ctx);
  if (!auth) {
    return {
      configured: false,
      connected: false,
      email: null,
      userId: null,
      error: '尚未配置 GROK_BOT_ACCESS_TOKEN 密钥',
    };
  }
  try {
    const me = await rpc(ctx, auth, 'DashboardService', 'GetMe', {});
    return {
      configured: true,
      connected: !!(me.authId || me.userId),
      email: asStr(me.email) || null,
      userId: asStr(me.authId || me.userId) || null,
      error: null,
    };
  } catch (e) {
    return {
      configured: true,
      connected: false,
      email: null,
      userId: null,
      error: e && e.message ? e.message : '连接失败',
    };
  }
}

export async function listBots(args, ctx) {
  const auth = ensureAuth(ctx);
  const query = args && typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const limit = Math.min(200, Math.max(1, Number(args && args.limit) || 100));

  const roster = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgents', {
    includeTeamAgents: true,
  });
  const agents = Array.isArray(roster.agents) ? roster.agents : [];
  const ids = agents
    .map((a) => (a && typeof a.agentId === 'string' ? a.agentId : ''))
    .filter(Boolean);

  const statusMap = new Map();
  if (ids.length > 0) {
    try {
      const st = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentStatuses', {
        agentIds: ids,
      });
      for (const row of Array.isArray(st.statuses) ? st.statuses : []) {
        if (row && typeof row.agentId === 'string') statusMap.set(row.agentId, row);
      }
    } catch {
      // 状态拉取失败时不阻断 Bot 列表
    }
  }

  let bots = agents
    .filter((a) => a && typeof a.agentId === 'string' && a.agentId)
    .map((a) => {
      const st = statusMap.get(a.agentId) || {};
      const live = st.live && typeof st.live === 'object' ? st.live : {};
      const client = st.client && typeof st.client === 'object' ? st.client : {};
      return {
        id: a.agentId,
        name: asStr(a.name) || a.agentId,
        title: asStr(a.title),
        description: asStr(a.description),
        kind: String(a.kind ?? ''),
        sessionId: asStr(a.viewerSessionId),
        avatarColor: asStr(a.avatarColor),
        avatarShape: asStr(a.avatarShape),
        isRunning: st.isRunning === true || live.isRunning === true,
        isComposing: live.isComposingMessage === true,
        unreadCount: Number.isInteger(client.unreadCount) ? client.unreadCount : 0,
        lastMessagePreview: asStr(client.lastMessagePreview),
        lastActivityAtMs: asStr(client.lastActivityAtMs || a.updatedAtMs),
        hidden: client.hiddenFromSidebar === true || client.removedFromSidebar === true,
      };
    });

  if (query) {
    bots = bots.filter(
      (b) =>
        b.name.toLowerCase().includes(query) ||
        b.title.toLowerCase().includes(query) ||
        b.description.toLowerCase().includes(query) ||
        b.id.toLowerCase().includes(query)
    );
  }

  bots.sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (a.unreadCount !== b.unreadCount) return b.unreadCount - a.unreadCount;
    const ta = Number(a.lastActivityAtMs || 0);
    const tb = Number(b.lastActivityAtMs || 0);
    if (ta !== tb) return tb - ta;
    return a.name.localeCompare(b.name);
  });

  const total = bots.length;
  const totalUnread = bots.reduce((acc, b) => acc + (b.unreadCount || 0), 0);
  return {
    total,
    totalUnread,
    bots: bots.slice(0, limit),
  };
}

export async function getStatuses(args, ctx) {
  const auth = ensureAuth(ctx);
  const ids = Array.isArray(args && args.botIds)
    ? args.botIds.filter((v) => typeof v === 'string' && v.length > 0).slice(0, 200)
    : [];
  const data = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentStatuses', {
    agentIds: ids,
  });
  const statuses = (Array.isArray(data.statuses) ? data.statuses : []).map((row) => {
    const live = row && row.live && typeof row.live === 'object' ? row.live : {};
    const client = row && row.client && typeof row.client === 'object' ? row.client : {};
    return {
      botId: asStr(row && row.agentId),
      isRunning: (row && row.isRunning === true) || live.isRunning === true,
      isComposing: live.isComposingMessage === true,
      activityKind: asStr(live.activity && live.activity.kind),
      unreadCount: Number.isInteger(client.unreadCount) ? client.unreadCount : 0,
      lastMessagePreview: asStr(client.lastMessagePreview),
      lastActivityAtMs: asStr(client.lastActivityAtMs),
    };
  });
  return { statuses };
}

export async function getHistory(args, ctx) {
  const auth = ensureAuth(ctx);
  const botId = validateBotId(args && args.botId);
  const sessionId = typeof (args && args.sessionId) === 'string' ? args.sessionId : '';
  const limit = Math.min(200, Math.max(1, Number(args && args.limit) || 60));
  const isOlderPage = !!(args && args.beforeSeq && /^\d+$/.test(String(args.beforeSeq)));
  const body = { agentId: botId, sessionId, limit };
  if (isOlderPage) {
    body.beforeSeq = String(args.beforeSeq);
  }
  const [data, stData] = await Promise.all([
    rpc(ctx, auth, 'GrokBotService', 'ListGrokBotTranscriptEntries', body),
    isOlderPage
      ? Promise.resolve(null)
      : rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentStatuses', { agentIds: [botId] }).catch(() => null),
  ]);
  const built = buildTurnsFromEntries(data.entries, botId);
  const stRow =
    stData && Array.isArray(stData.statuses)
      ? stData.statuses.find((r) => r && r.agentId === botId) || stData.statuses[0] || null
      : null;
  const isRunning = !!(stRow && (stRow.isRunning || (stRow.live && stRow.live.isRunning)));
  const isComposing = !!(stRow && stRow.live && stRow.live.isComposingMessage);
  return {
    botId,
    sessionId,
    generation: Number.isInteger(data.generation) ? data.generation : 0,
    lastUpdatedSeq: built.lastUpdatedSeq,
    oldestSeq: built.oldestSeq,
    hasMore: built.rawCount >= limit && !!built.oldestSeq && built.oldestSeq !== '1',
    isRunning,
    isComposing,
    turns: built.turns,
  };
}

export async function sendMessage(args, ctx) {
  const auth = ensureAuth(ctx);
  const botId = validateBotId(args && args.botId);
  const text = args && typeof args.text === 'string' ? args.text.trim() : '';
  if (!text) throw new Error('消息内容不能为空');
  const sessionId = typeof (args && args.sessionId) === 'string' ? args.sessionId : '';
  const messageId = makeUuid();
  const sentAtMs = Date.now();

  const data = await rpc(ctx, auth, 'GrokBotService', 'SendGrokBotUserMessage', {
    agentId: botId,
    text,
    sessionId,
    messageId,
    attachmentPaths: [],
    attachmentNames: [],
    sentAtMs: String(sentAtMs),
    isFork: false,
    source: 1,
    initiator: 1,
    sendSource: 1,
  });

  const deliveries = {
    1: 'accepted-box',
    2: 'accepted-temporal',
    3: 'duplicate',
    GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_BOX: 'accepted-box',
    GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL: 'accepted-temporal',
    GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE: 'duplicate',
  };
  const delivery = deliveries[data.delivery] || 'accepted';
  return {
    botId,
    sessionId,
    messageId,
    delivery,
    dispatched: data.dispatched === true,
    sentAtMs,
  };
}

export async function broadcast(args, ctx) {
  const auth = ensureAuth(ctx);
  const botIds = Array.isArray(args && args.botIds)
    ? Array.from(new Set(args.botIds.filter((v) => typeof v === 'string' && v.trim()))).slice(0, 6)
    : [];
  const text = args && typeof args.text === 'string' ? args.text.trim() : '';
  if (!botIds.length) throw new Error('请至少选择 1 个 Bot');
  if (!text) throw new Error('群发内容不能为空');

  const settled = await Promise.allSettled(
    botIds.map((botId) => sendMessage({ botId, text }, { ...ctx, _auth: auth }))
  );

  return {
    sentCount: settled.filter((r) => r.status === 'fulfilled').length,
    results: settled.map((r, idx) =>
      r.status === 'fulfilled'
        ? { botId: botIds[idx], ok: true, messageId: r.value.messageId, delivery: r.value.delivery }
        : { botId: botIds[idx], ok: false, error: (r.reason && r.reason.message) || '发送失败' }
    ),
  };
}

export async function askBot(args, ctx) {
  const auth = ensureAuth(ctx);
  const botId = validateBotId(args && args.botId);
  const text = args && typeof args.text === 'string' ? args.text.trim() : '';
  if (!text) throw new Error('提问内容不能为空');
  const sessionId = typeof (args && args.sessionId) === 'string' ? args.sessionId : '';
  const waitSeconds = Math.min(75, Math.max(5, Number(args && args.waitSeconds) || 45));

  const baseline = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotTranscriptEntries', {
    agentId: botId,
    sessionId,
    limit: 5,
  });
  const baseSeq = (Array.isArray(baseline.entries) ? baseline.entries : []).reduce((max, row) => {
    const s = toBigIntSeq(row && (row.updatedSeq || row.seq));
    return s > max ? s : max;
  }, 0n);

  const sent = await sendMessage({ botId, text, sessionId }, ctx);
  const deadline = Date.now() + waitSeconds * 1000;
  let lastReply = '';
  let prevReply = '';
  let stablePolls = 0;
  let isRunning = true;

  while (Date.now() < deadline) {
    await sleep(2200);
    const [hist, st] = await Promise.all([
      rpc(ctx, auth, 'GrokBotService', 'ListGrokBotTranscriptEntries', {
        agentId: botId,
        sessionId,
        limit: 20,
      }),
      rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentStatuses', { agentIds: [botId] }).catch(() => null),
    ]);

    const entries = Array.isArray(hist.entries) ? hist.entries : [];
    const replies = [];
    for (const row of entries) {
      const s = toBigIntSeq(row && (row.updatedSeq || row.seq));
      if (s <= baseSeq) continue;
      const body = decodeTranscriptBody(row);
      if (isBotReplyBody(body)) {
        const t = extractTextFromBody(body).trim();
        if (t) replies.push({ seq: toBigIntSeq(row.seq), text: t });
      }
    }
    replies.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    if (replies.length) lastReply = replies.map((r) => r.text).join('\n\n');

    if (lastReply && lastReply === prevReply) {
      stablePolls += 1;
    } else {
      prevReply = lastReply;
      stablePolls = 0;
    }

    const stRow =
      st && Array.isArray(st.statuses)
        ? st.statuses.find((r) => r && r.agentId === botId) || st.statuses[0] || null
        : null;
    isRunning = !!(stRow && (stRow.isRunning || (stRow.live && stRow.live.isRunning)));
    const isComposing = !!(stRow && stRow.live && stRow.live.isComposingMessage);

    // Finish cleanly once the server marks idle OR a received reply stays unchanged for 2 polls (guards against stale server isRunning)
    if (lastReply && ((!isRunning && !isComposing) || stablePolls >= 2)) {
      return {
        botId,
        messageId: sent.messageId,
        delivery: sent.delivery,
        completed: true,
        isRunning: false,
        reply: lastReply,
      };
    }
  }

  return {
    botId,
    messageId: sent.messageId,
    delivery: sent.delivery,
    completed: false,
    isRunning,
    reply: lastReply || null,
    note: lastReply ? 'Bot 可能仍在继续输出，可稍后用 getHistory 查看最新内容' : '等待超时，Bot 可能仍在思考，请稍后用 getHistory 查看',
  };
}

export async function listFiles(args, ctx) {
  const auth = ensureAuth(ctx);
  const botId = validateBotId(args && args.botId);
  const body = { agentId: botId };
  if (args && typeof args.pageToken === 'string' && args.pageToken) body.pageToken = args.pageToken;
  const data = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentFiles', body);
  const files = (Array.isArray(data.files) ? data.files : [])
    .filter((f) => f && typeof f === 'object')
    .slice(0, 100)
    .map((f) => ({
      name: asStr(f.name),
      path: asStr(f.path),
      sizeBytes: String(f.sizeBytes || '0'),
      contentType: asStr(f.contentType),
      updatedAtMs: asStr(f.updatedAtMs),
    }));
  return {
    botId,
    totalBytes: String(data.totalBytes || '0'),
    nextPageToken: asStr(data.nextPageToken) || null,
    files,
  };
}

export async function listSkills(args, ctx) {
  const auth = ensureAuth(ctx);
  const botId = validateBotId(args && args.botId);
  const data = await rpc(ctx, auth, 'GrokBotService', 'ListGrokBotAgentSkills', { agentId: botId });
  const skills = (Array.isArray(data.skills) ? data.skills : [])
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      id: asStr(s.id),
      name: asStr(s.name),
      description: asStr(s.description),
      source: asStr(s.source),
    }));
  return { botId, count: skills.length, skills };
}
