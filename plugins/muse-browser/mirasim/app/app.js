(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/muse-browser/state.json';
  const state = {
    me: null,
    tab: 'chats',
    query: '',
    connected: false,
    activeEngine: 'none',
    sessions: [],
    messagesBySession: {},
    selectedSession: null,
    lastFile: null,
    lastReply: '',
    lastUpdatedAt: 0,
    activeSessionKey: null,
    busy: false,
    busySince: 0,
    busyBaselineTs: 0,
    visible: true,
    pollTimer: null,
  };

  const el = {
    statusBadge: document.getElementById('statusBadge'),
    statusSub: document.getElementById('statusSub'),
    syncChatsBtn: document.getElementById('syncChatsBtn'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    openSessionBtn: document.getElementById('openSessionBtn'),
    cancelBusyBtn: document.getElementById('cancelBusyBtn'),
    chatCount: document.getElementById('chatCount'),
    chatsPane: document.getElementById('chatsPane'),
    detailPane: document.getElementById('detailPane'),
    searchInput: document.getElementById('searchInput'),
    chatList: document.getElementById('chatList'),
    detailTitle: document.getElementById('detailTitle'),
    reloadChatBtn: document.getElementById('reloadChatBtn'),
    copyDetailBtn: document.getElementById('copyDetailBtn'),
    toItemBtn: document.getElementById('toItemBtn'),
    detailBody: document.getElementById('detailBody'),
    askInput: document.getElementById('askInput'),
    targetHint: document.getElementById('targetHint'),
    askBtn: document.getElementById('askBtn'),
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
  }

  function fmtTime(val) {
    if (!val) return '';
    const ts = typeof val === 'number' ? val : Date.parse(String(val));
    if (!Number.isFinite(ts) || ts <= 0) return String(val).slice(0, 16);
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function setTab(next) {
    state.tab = next;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === next));
    el.chatsPane.classList.toggle('hidden', next !== 'chats');
    el.detailPane.classList.toggle('hidden', next !== 'detail');
  }

  function setBusy(busy, label, sessionKey) {
    state.busy = busy;
    if (busy) {
      state.busySince = Date.now();
      state.busyBaselineTs = state.lastUpdatedAt;
    }
    if (sessionKey !== undefined) state.activeSessionKey = sessionKey;
    el.liveBar.classList.toggle('hidden', !busy);
    if (label) el.liveText.textContent = label;
    el.syncChatsBtn.disabled = busy;
    el.askBtn.disabled = busy;
    el.reloadChatBtn.disabled = busy;
    schedulePoll();
  }

  function renderHeader() {
    if (state.sessions.length > 0) {
      el.statusBadge.textContent = (state.activeEngine === 'headless' ? '静默已连' : 'Chrome 已连') + ' · ' + state.sessions.length;
      el.statusSub.textContent = state.lastUpdatedAt ? '已同步 · ' + fmtTime(state.lastUpdatedAt) : '自动镜像同步';
    } else {
      el.statusBadge.textContent = 'MCP 已对接';
      el.statusSub.textContent = '点右侧按钮实时同步';
    }
  }

  function renderChats() {
    renderHeader();
    const q = state.query.trim().toLowerCase();
    const filtered = state.sessions.filter(
      (s) => !q || String(s.title || '').toLowerCase().includes(q) || String(s.snippet || '').toLowerCase().includes(q)
    );
    el.chatCount.textContent = String(state.sessions.length);
    if (!filtered.length) {
      el.chatList.innerHTML =
        '<div class="empty">' +
        (state.sessions.length
          ? '没有匹配的对话。'
          : '点右上角「同步 25 个对话」，结果会通过本地 MCP 秒级同步到右侧。') +
        '</div>';
      return;
    }
    el.chatList.innerHTML = filtered
      .map((s) => {
        const active = state.selectedSession?.sessionId === s.sessionId ? ' active' : '';
        return (
          '<button class="chat-card' + active + '" data-sid="' + esc(s.sessionId) + '" type="button">' +
          '<div class="chat-top"><span class="chat-title">' + (s.isPrimary ? '⭐ ' : '') + esc(s.title || '未命名对话') + '</span><span class="chat-time">' + esc(fmtTime(s.updatedAt)) + '</span></div>' +
          (s.snippet ? '<div class="chat-snip">' + esc(s.snippet) + '</div>' : '') +
          '</button>'
        );
      })
      .join('');
  }

  function getActiveMessages() {
    const sid = state.selectedSession?.sessionId;
    if (sid && Array.isArray(state.messagesBySession[sid])) return state.messagesBySession[sid];
    return [];
  }

  function getActivePlainText() {
    const msgs = getActiveMessages();
    if (msgs.length) {
      return msgs.map((m) => (m.role === 'user' ? '【我】' : '【Muse】') + '\n' + (m.content || '')).join('\n\n');
    }
    if (state.lastFile?.text) return state.lastFile.text;
    return state.lastReply || '';
  }

  function renderDetail() {
    const sel = state.selectedSession;
    const msgs = getActiveMessages();
    el.detailTitle.textContent = sel ? sel.title : (state.lastFile ? state.lastFile.name : '尚未选择对话');
    el.targetHint.textContent = '发送目标：' + (sel ? sel.title : 'Main chat（主对话）');
    el.reloadChatBtn.style.display = sel ? 'inline-block' : 'none';
    const plain = getActivePlainText();
    el.copyDetailBtn.style.display = plain ? 'inline-block' : 'none';
    el.toItemBtn.style.display = plain && hasPerm('items:write') ? 'inline-block' : 'none';

    if (msgs.length) {
      el.detailBody.innerHTML = msgs
        .map((m) => (
          '<div class="msg ' + (m.role === 'user' ? 'user' : 'assistant') + '">' +
          '<div class="msg-role">' + (m.role === 'user' ? '我' : 'Muse') + (m.createdAt ? ' · ' + esc(fmtTime(m.createdAt)) : '') + '</div>' +
          esc(m.content || '') +
          '</div>'
        ))
        .join('');
      el.detailBody.scrollTop = el.detailBody.scrollHeight;
      return;
    }
    if (state.lastFile?.text) {
      el.detailBody.innerHTML = '<div class="md-pre">' + esc(state.lastFile.text) + '</div>';
      return;
    }
    if (state.lastReply) {
      el.detailBody.innerHTML = '<div class="md-pre">' + esc(state.lastReply) + '</div>';
      return;
    }
    el.detailBody.innerHTML = '<div class="empty">点击「对话列表」中的任意 Muse 对话，或在下方直接向 Muse 提问，结果会自动回传到这里。</div>';
  }

  async function pullMirroredState(silent) {
    try {
      const file = await space.files.read(STATE_PATH);
      const data = JSON.parse(String(file?.text || '{}'));
      const ts = Number(data?.updatedAt || 0);
      if (!ts || ts === state.lastUpdatedAt) {
        if (state.busy && Date.now() - state.busySince > 90000) {
          setBusy(false);
        }
        return false;
      }
      state.lastUpdatedAt = ts;
      state.connected = Boolean(data.connected);
      if (data.activeEngine) state.activeEngine = data.activeEngine;
      if (Array.isArray(data.sessions)) state.sessions = data.sessions;
      if (data.messagesBySession && typeof data.messagesBySession === 'object') {
        state.messagesBySession = data.messagesBySession;
      }
      if (typeof data.lastReply === 'string') state.lastReply = data.lastReply;
      if (data.lastFile) state.lastFile = data.lastFile;
      if (!state.selectedSession && data.activeSessionId && state.sessions.length) {
        state.selectedSession = state.sessions.find((s) => s.sessionId === data.activeSessionId) || null;
      }

      const wasBusy = state.busy && ts > state.busyBaselineTs;
      if (wasBusy) setBusy(false);
      renderChats();
      renderDetail();
      if (wasBusy && !silent) space.ui?.toast?.('Muse 最新数据已同步到右侧');
      return true;
    } catch {
      return false;
    }
  }

  async function checkActiveTaskFailure() {
    if (!state.busy || !state.activeSessionKey) return;
    // Give the agent a 2.5s grace period to start, then detect failed/incomplete runs (e.g. 429 credit limit)
    if (Date.now() - state.busySince < 2500) return;
    try {
      const t = await space.agents.task(state.activeSessionKey);
      const st = String(t?.status || '').toLowerCase();
      if (st === 'failed' || st === 'error' || st === 'incomplete' || st === 'cancelled') {
        setBusy(false);
        space.ui?.toast?.('左侧会话执行中断（可能是模型额度/429），点「看左侧会话」查看');
      } else if ((st === 'done' || st === 'completed') && Date.now() - state.busySince > 5000) {
        // Task finished without touching state.json (e.g. agent errored or skipped MCP)
        const updated = await pullMirroredState(false);
        if (!updated && state.busy) {
          setBusy(false);
          space.ui?.toast?.('左侧会话已结束但未返回新数据，请点左侧会话查看');
        }
      }
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (!state.visible) return;
    const delay = state.busy ? 1400 : 4000;
    state.pollTimer = setTimeout(async () => {
      const updated = await pullMirroredState(false);
      if (!updated && state.busy) await checkActiveTaskFailure();
      schedulePoll();
    }, delay);
  }

  async function triggerMcpViaAgent(prompt, title, busyLabel) {
    if (!hasPerm('agents:run')) {
      space.ui?.toast?.('当前未授予 agents:run 权限');
      return;
    }
    setBusy(true, busyLabel, null);
    try {
      const res = await space.agents.run(prompt, { title });
      setBusy(true, busyLabel, res?.session || null);
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('启动失败：' + (err?.message || ''));
    }
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.getAttribute('data-tab'))));
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.openSessionBtn.addEventListener('click', () => { if (state.activeSessionKey) space.ui?.openSession?.(state.activeSessionKey); });
  el.cancelBusyBtn.addEventListener('click', () => { setBusy(false); });
  el.searchInput.addEventListener('input', () => { state.query = el.searchInput.value; renderChats(); });

  el.syncChatsBtn.addEventListener('click', () => {
    void triggerMcpViaAgent(
      '只需调用一次全局 MCP 工具 `muse_list_chats`（limit: 30）。工具会自动把数据同步给右侧面板，所以你无需输出完整清单，调用完只回复一句「已同步 N 个对话」即可。',
      '同步 Muse 对话清单',
      '正在同步 Muse 全部对话到右侧…'
    );
  });

  el.chatList.addEventListener('click', (e) => {
    const card = e.target.closest('[data-sid]');
    if (!card) return;
    const sess = state.sessions.find((s) => s.sessionId === card.getAttribute('data-sid'));
    if (!sess) return;
    state.selectedSession = sess;
    renderChats();
    renderDetail();
    setTab('detail');
    if (!getActiveMessages().length && !state.busy) {
      void triggerMcpViaAgent(
        '只需调用一次全局 MCP 工具 `muse_read_chat`（sessionId: "' + sess.sessionId + '", isPrimary: ' + Boolean(sess.isPrimary) + ', limit: 20）。工具会自动同步给右侧面板，你只需回复一句「已同步」即可。',
        '读取 Muse：' + sess.title.slice(0, 18),
        '正在拉取「' + sess.title + '」聊天记录…'
      );
    }
  });

  el.reloadChatBtn.addEventListener('click', () => {
    const sess = state.selectedSession;
    if (!sess || state.busy) return;
    void triggerMcpViaAgent(
      '只需调用一次全局 MCP 工具 `muse_read_chat`（sessionId: "' + sess.sessionId + '", isPrimary: ' + Boolean(sess.isPrimary) + ', limit: 20）。工具会自动同步给右侧面板，你只需回复一句「已刷新」即可。',
      '刷新 Muse：' + sess.title.slice(0, 18),
      '正在刷新「' + sess.title + '」聊天记录…'
    );
  });

  async function sendToMuse() {
    const q = el.askInput.value.trim();
    if (!q || state.busy) return;
    el.askInput.value = '';
    const sel = state.selectedSession;
    const isSandbox = /^sandbox:\/\//i.test(q);
    setTab('detail');
    if (isSandbox) {
      await triggerMcpViaAgent(
        '只需调用一次全局 MCP 工具 `muse_read_file`（sandboxPath: "' + q + '"），工具会自动同步到右侧面板，完成后简短汇报保存路径即可。',
        'Muse 拉取文件',
        '正在从 Muse 拉取文件…'
      );
    } else {
      await triggerMcpViaAgent(
        '请调用全局 MCP 工具 `muse_ask` 发送以下消息' +
          (sel ? '（sessionId: "' + sel.sessionId + '"）' : '（发给 Main chat）') +
          '，工具会自动把完整回复同步到右侧面板，完成后简短回复一句即可：\n\n' + q,
        'Muse 提问',
        'Muse 正在回复，完成后自动回传右侧…'
      );
    }
  }

  el.askBtn.addEventListener('click', () => void sendToMuse());
  el.askInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendToMuse(); }
  });
  el.copyDetailBtn.addEventListener('click', async () => {
    const plain = getActivePlainText();
    if (plain) {
      await navigator.clipboard?.writeText(plain).catch(() => {});
      space.ui?.toast?.('已复制内容');
    }
  });
  el.toItemBtn.addEventListener('click', async () => {
    const plain = getActivePlainText();
    if (!plain || !hasPerm('items:write')) return;
    try {
      const item = await space.items.create({
        title: 'Muse：' + (state.selectedSession?.title || '同步记录'),
        body: plain.slice(0, 4000),
        labels: ['muse'],
        idempotencyKey: 'muse-' + Date.now(),
      });
      space.ui?.toast?.('已创建事项 ' + (item?.key || ''));
    } catch (err) {
      space.ui?.toast?.('创建事项失败：' + (err?.message || ''));
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-muse') space.ui?.expand?.(); });
    space.ui?.onVisible?.((vis) => {
      state.visible = Boolean(vis);
      if (state.visible) {
        void pullMirroredState(true);
        schedulePoll();
      } else {
        clearTimeout(state.pollTimer);
      }
    });
    await pullMirroredState(true);
    renderChats();
    renderDetail();
    schedulePoll();
  }

  void init();
})();
