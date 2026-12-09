(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/muse-browser/state.json';
  const REQ_PATH = 'app-data/muse-browser/request.json';

  const state = {
    me: null,
    tab: 'chats',
    query: '',
    connected: false,
    bridgeReady: false,
    activeEngine: 'none',
    sessions: [],
    messagesBySession: {},
    selectedSession: null,
    lastFile: null,
    lastReply: '',
    lastUpdatedAt: 0,
    pendingReqId: null,
    busy: false,
    busySince: 0,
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

  function setBusy(busy, label, reqId) {
    state.busy = busy;
    if (busy) {
      state.busySince = Date.now();
      state.pendingReqId = reqId || null;
    } else {
      state.pendingReqId = null;
    }
    el.liveBar.classList.toggle('hidden', !busy);
    if (label) el.liveText.textContent = label;
    el.syncChatsBtn.disabled = busy;
    el.askBtn.disabled = busy;
    el.reloadChatBtn.disabled = busy;
    schedulePoll();
  }

  function renderHeader() {
    if (state.sessions.length > 0) {
      el.statusBadge.textContent = (state.activeEngine === 'headless' ? '静默直连' : 'Chrome 直连') + ' · ' + state.sessions.length;
      el.statusSub.textContent = '0 Token · ' + (state.lastUpdatedAt ? fmtTime(state.lastUpdatedAt) : '就绪');
    } else {
      el.statusBadge.textContent = state.bridgeReady ? '直连就绪' : '等待桥接';
      el.statusSub.textContent = '0 Token 本地直连';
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
        (state.sessions.length ? '没有匹配的对话。' : '点右上角「同步对话」，秒级直连拉取你的 Muse 全部对话。') +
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
    el.detailBody.innerHTML = '<div class="empty">点击「对话列表」中的任意 Muse 对话，或在下方直接向 Muse 提问（不消耗任何 Mirasim 额度）。</div>';
  }

  async function pullState(silent) {
    try {
      const file = await space.files.read(STATE_PATH);
      const data = JSON.parse(String(file?.text || '{}'));
      const ts = Number(data?.updatedAt || 0);
      const matchedReq = Boolean(state.pendingReqId && data?.lastReqId === state.pendingReqId);

      if (!ts || (ts === state.lastUpdatedAt && !matchedReq)) {
        if (state.busy && Date.now() - state.busySince > 90000) {
          setBusy(false);
          space.ui?.toast?.('等待超时：请确认本机 mirasim/local-bridge.mjs 正在运行');
        }
        return;
      }

      state.lastUpdatedAt = ts;
      state.bridgeReady = Boolean(data.bridgeReady);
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

      if (matchedReq) {
        setBusy(false);
        if (data.lastError) {
          space.ui?.toast?.('同步出错：' + data.lastError);
        } else if (!silent) {
          space.ui?.toast?.('已秒级同步最新内容');
        }
      }
      renderChats();
      renderDetail();
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (!state.visible) return;
    const delay = state.busy ? 350 : 3500;
    state.pollTimer = setTimeout(async () => {
      await pullState(false);
      schedulePoll();
    }, delay);
  }

  async function dispatchBridge(payload, busyLabel) {
    if (!hasPerm('files:write')) {
      space.ui?.toast?.('当前未授予 files:write 权限');
      return;
    }
    const reqId = 'r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setBusy(true, busyLabel, reqId);
    try {
      await space.files.write(REQ_PATH, JSON.stringify({ ...payload, reqId, at: Date.now() }));
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('写入指令失败：' + (err?.message || ''));
    }
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.getAttribute('data-tab'))));
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.cancelBusyBtn.addEventListener('click', () => setBusy(false));
  el.searchInput.addEventListener('input', () => { state.query = el.searchInput.value; renderChats(); });

  el.syncChatsBtn.addEventListener('click', () => {
    void dispatchBridge({ action: 'sync_chats', forceLive: true }, '正在直连同步 Muse 全部对话…');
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
      void dispatchBridge(
        { action: 'read_chat', sessionId: sess.sessionId, isPrimary: Boolean(sess.isPrimary), forceLive: false },
        '正在直读「' + sess.title + '」聊天记录…'
      );
    }
  });

  el.reloadChatBtn.addEventListener('click', () => {
    const sess = state.selectedSession;
    if (!sess || state.busy) return;
    void dispatchBridge(
      { action: 'read_chat', sessionId: sess.sessionId, isPrimary: Boolean(sess.isPrimary), forceLive: true },
      '正在刷新「' + sess.title + '」最新记录…'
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
      await dispatchBridge({ action: 'read_file', sandboxPath: q }, '正在从 Muse 拉取云端文件…');
    } else {
      await dispatchBridge(
        { action: 'ask', sessionId: sel?.sessionId || null, isPrimary: !sel || Boolean(sel.isPrimary), text: q },
        'Muse 正在思考与回复…'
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
        void pullState(true);
        schedulePoll();
      } else {
        clearTimeout(state.pollTimer);
      }
    });
    await pullState(true);
    renderChats();
    renderDetail();
    schedulePoll();
  }

  void init();
})();
