(() => {
  const space = window.space;
  const state = {
    me: null,
    tab: 'chats',
    query: '',
    sessions: [],
    selectedSession: null, // { sessionId, title, isPrimary }
    detailText: '',
    detailMessages: [],
    activeSessionKey: null,
    pollTimer: null,
    busy: false,
  };

  const el = {
    statusBadge: document.getElementById('statusBadge'),
    statusSub: document.getElementById('statusSub'),
    syncChatsBtn: document.getElementById('syncChatsBtn'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    openSessionBtn: document.getElementById('openSessionBtn'),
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

  function extractJsonBlock(text) {
    const raw = String(text || '');
    const fenced = raw.match(/```json\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : raw;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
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
    if (sessionKey !== undefined) state.activeSessionKey = sessionKey;
    el.liveBar.classList.toggle('hidden', !busy);
    if (label) el.liveText.textContent = label;
    el.syncChatsBtn.disabled = busy;
    el.askBtn.disabled = busy;
    el.reloadChatBtn.disabled = busy;
  }

  function renderChats() {
    const q = state.query.trim().toLowerCase();
    const filtered = state.sessions.filter((s) => !q || String(s.title || '').toLowerCase().includes(q) || String(s.snippet || '').toLowerCase().includes(q));
    el.chatCount.textContent = String(state.sessions.length);
    if (!filtered.length) {
      el.chatList.innerHTML =
        '<div class="empty">' +
        (state.sessions.length
          ? '没有匹配的对话。'
          : '点右上角「同步 25 个对话」，结果会自动同步并展示在这里。') +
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

  function renderDetail() {
    const sel = state.selectedSession;
    el.detailTitle.textContent = sel ? sel.title : (state.detailText ? 'Muse 同步结果' : '尚未选择对话');
    el.targetHint.textContent = '发送目标：' + (sel ? sel.title : 'Main chat（主对话）');
    el.reloadChatBtn.style.display = sel ? 'inline-block' : 'none';
    const hasContent = Boolean(state.detailMessages.length || state.detailText);
    el.copyDetailBtn.style.display = hasContent ? 'inline-block' : 'none';
    el.toItemBtn.style.display = hasContent && hasPerm('items:write') ? 'inline-block' : 'none';

    if (state.detailMessages.length) {
      el.detailBody.innerHTML = state.detailMessages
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
    if (state.detailText) {
      el.detailBody.innerHTML = '<div class="md-pre">' + esc(state.detailText) + '</div>';
      return;
    }
    el.detailBody.innerHTML = '<div class="empty">点击「对话列表」中的任意 Muse 对话，或在下方直接向 Muse 提问，结果会自动回传到这里。</div>';
  }

  async function saveStateQuietly() {
    try {
      await space.storage.set('muse_cache_v1', {
        updatedAt: Date.now(),
        sessions: state.sessions.slice(0, 60),
        selectedSession: state.selectedSession,
        detailText: state.detailText.slice(0, 30000),
        detailMessages: state.detailMessages.slice(-20),
      });
    } catch {
      // Ignore if async completion lost click gesture; will persist on next click
    }
  }

  async function runAndSync(prompt, title, busyLabel, onAnswer) {
    if (!hasPerm('agents:run')) {
      space.ui?.toast?.('当前未授予 agents:run 权限');
      return;
    }
    clearInterval(state.pollTimer);
    setBusy(true, busyLabel, null);
    try {
      const runRes = await space.agents.run(prompt, { title });
      const sessionKey = runRes?.session;
      setBusy(true, busyLabel, sessionKey);
      if (!sessionKey) {
        setBusy(false);
        space.ui?.toast?.('未能启动同步任务');
        return;
      }

      const started = Date.now();
      const pollOnce = async () => {
        try {
          const t = await space.agents.task(sessionKey);
          const status = String(t?.status || '').toLowerCase();
          const answer = typeof t?.answer === 'string' ? t.answer : '';
          if (answer && (status === 'done' || status === 'completed' || status === 'idle' || status === 'finished' || !status)) {
            clearInterval(state.pollTimer);
            setBusy(false);
            await onAnswer(answer);
            await saveStateQuietly();
            return;
          }
          if (status === 'failed' || status === 'error' || status === 'cancelled') {
            clearInterval(state.pollTimer);
            setBusy(false);
            space.ui?.toast?.('同步失败，可点左侧会话查看详情');
            return;
          }
          if (Date.now() - started > 150000) {
            clearInterval(state.pollTimer);
            setBusy(false);
            space.ui?.toast?.('同步超时，可点左侧会话查看');
          }
        } catch {
          // keep polling briefly
        }
      };

      state.pollTimer = setInterval(() => void pollOnce(), 1500);
      setTimeout(() => void pollOnce(), 900);
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('触发同步失败：' + (err?.message || ''));
    }
  }

  async function syncChatList() {
    const prompt =
      '请调用全局 MCP 工具 `muse_list_chats`（limit: 30），不要写任何文件，直接在你的回复中只输出一个 ```json 代码块，格式为：\n' +
      '{"sessions":[{"sessionId":"...","title":"...","isPrimary":false,"snippet":"...","updatedAt":0}]}\n' +
      '代码块外最多附一句简短中文状态说明。';
    await runAndSync(prompt, '同步 Muse 对话清单', '正在同步 Muse 全部对话到右侧…', async (answer) => {
      const parsed = extractJsonBlock(answer);
      if (parsed && Array.isArray(parsed.sessions)) {
        state.sessions = parsed.sessions;
        el.statusBadge.textContent = '已同步 ' + state.sessions.length + ' 条';
        el.statusSub.textContent = '点任意对话即可在右侧阅读';
        renderChats();
        setTab('chats');
        space.ui?.toast?.('已同步 ' + state.sessions.length + ' 个 Muse 对话到右侧');
      } else {
        state.detailMessages = [];
        state.detailText = answer;
        renderDetail();
        setTab('detail');
        space.ui?.toast?.('结果已回传到右侧');
      }
    });
  }

  async function openMuseChat(sess) {
    state.selectedSession = sess;
    renderChats();
    renderDetail();
    setTab('detail');
    const prompt =
      '请调用全局 MCP 工具 `muse_read_chat`（sessionId: "' + sess.sessionId + '", isPrimary: ' + Boolean(sess.isPrimary) + ', limit: 15），不要写文件，直接在回复中输出一个 ```json 代码块：\n' +
      '{"messages":[{"role":"user","content":"...","createdAt":"..."}]}\n' +
      '保留完整正文内容。';
    await runAndSync(prompt, '读取 Muse：' + sess.title.slice(0, 18), '正在拉取「' + sess.title + '」聊天记录…', async (answer) => {
      const parsed = extractJsonBlock(answer);
      if (parsed && Array.isArray(parsed.messages)) {
        state.detailMessages = parsed.messages;
        state.detailText = parsed.messages.map((m) => (m.role === 'user' ? '【我】' : '【Muse】') + '\n' + m.content).join('\n\n');
      } else {
        state.detailMessages = [];
        state.detailText = answer;
      }
      renderDetail();
      space.ui?.toast?.('聊天记录已同步到右侧');
    });
  }

  async function sendToMuse() {
    const q = el.askInput.value.trim();
    if (!q || state.busy) return;
    el.askInput.value = '';
    const sel = state.selectedSession;
    const isSandbox = /^sandbox:\/\//i.test(q);
    const prompt = isSandbox
      ? '请调用全局 MCP 工具 `muse_read_file`（sandboxPath: "' + q + '"），不要写多余说明，直接返回该文件的文本内容或本地保存路径与摘要。'
      : '请调用全局 MCP 工具 `muse_ask` 发送以下消息' +
        (sel ? '到 sessionId="' + sel.sessionId + '"' : '到 Main chat') +
        '并等待 Muse 回复，不要写文件，直接把 Muse 的完整回复原样输出给我：\n\n' + q;

    setTab('detail');
    if (!isSandbox) {
      state.detailMessages = [...state.detailMessages, { role: 'user', content: q, createdAt: new Date().toISOString() }];
      renderDetail();
    }
    await runAndSync(prompt, isSandbox ? 'Muse 拉取文件' : 'Muse 提问', isSandbox ? '正在从 Muse 拉取文件…' : 'Muse 正在回复，完成后自动回传…', async (answer) => {
      if (!isSandbox && state.detailMessages.length) {
        state.detailMessages = [...state.detailMessages, { role: 'assistant', content: answer, createdAt: new Date().toISOString() }];
        state.detailText = state.detailMessages.map((m) => (m.role === 'user' ? '【我】' : '【Muse】') + '\n' + m.content).join('\n\n');
      } else {
        state.detailMessages = [];
        state.detailText = answer;
      }
      renderDetail();
      space.ui?.toast?.('Muse 回复已回传到右侧');
    });
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.getAttribute('data-tab'))));
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.syncChatsBtn.addEventListener('click', () => void syncChatList());
  el.openSessionBtn.addEventListener('click', () => { if (state.activeSessionKey) space.ui?.openSession?.(state.activeSessionKey); });
  el.searchInput.addEventListener('input', () => { state.query = el.searchInput.value; renderChats(); });
  el.chatList.addEventListener('click', (e) => {
    const card = e.target.closest('[data-sid]');
    if (!card || state.busy) return;
    const sess = state.sessions.find((s) => s.sessionId === card.getAttribute('data-sid'));
    if (sess) void openMuseChat(sess);
  });
  el.reloadChatBtn.addEventListener('click', () => { if (state.selectedSession) void openMuseChat(state.selectedSession); });
  el.askBtn.addEventListener('click', () => void sendToMuse());
  el.askInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendToMuse(); }
  });
  el.copyDetailBtn.addEventListener('click', async () => {
    if (state.detailText) {
      await navigator.clipboard?.writeText(state.detailText).catch(() => {});
      space.ui?.toast?.('已复制内容');
    }
  });
  el.toItemBtn.addEventListener('click', async () => {
    if (!state.detailText || !hasPerm('items:write')) return;
    try {
      const item = await space.items.create({
        title: 'Muse：' + (state.selectedSession?.title || '同步记录'),
        body: state.detailText.slice(0, 4000),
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
    const cached = await space.storage.get('muse_cache_v1').catch(() => null);
    if (cached && typeof cached === 'object') {
      if (Array.isArray(cached.sessions)) state.sessions = cached.sessions;
      if (cached.selectedSession) state.selectedSession = cached.selectedSession;
      if (typeof cached.detailText === 'string') state.detailText = cached.detailText;
      if (Array.isArray(cached.detailMessages)) state.detailMessages = cached.detailMessages;
    }
    renderChats();
    renderDetail();
  }

  void init();
})();
