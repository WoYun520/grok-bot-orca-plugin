(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/weixin-bot/state.json';
  const REQ_PATH = 'request.json';

  const state = {
    me: null,
    connected: false,
    messages: [],
    activePeerId: null,
    lastUpdatedAt: 0,
    pendingReqId: null,
    busy: false,
    busySince: 0,
    visible: true,
    pollTimer: null,
    lastSig: '',
  };

  const el = {
    statusBadge: document.getElementById('statusBadge'),
    statusSub: document.getElementById('statusSub'),
    syncBtn: document.getElementById('syncBtn'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    cancelBusyBtn: document.getElementById('cancelBusyBtn'),
    feed: document.getElementById('feed'),
    msgInput: document.getElementById('msgInput'),
    peerHint: document.getElementById('peerHint'),
    sendBtn: document.getElementById('sendBtn'),
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fileToText(file) {
    if (typeof file?.text === 'string') return file.text;
    if (typeof file?.base64 === 'string') {
      const bin = atob(file.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
    return '';
  }

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
  }

  function fmtTime(ts) {
    const d = new Date(Number(ts || Date.now()));
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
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
    el.syncBtn.disabled = busy;
    el.sendBtn.disabled = busy;
    schedulePoll();
  }

  function render() {
    el.statusBadge.textContent = state.connected ? '微信已连接' : '未连接';
    el.statusBadge.className = 'badge' + (state.connected ? ' ok' : '');
    el.statusSub.textContent = state.connected ? '0 Token 直连 · ' + fmtTime(state.lastUpdatedAt) : '请先在 Orca 扫码登录微信 Bot';

    const sig = String(state.connected) + '|' + state.messages.length + '|' + (state.messages[state.messages.length - 1]?.id || '');
    if (sig === state.lastSig) return;
    state.lastSig = sig;

    if (!state.messages.length) {
      el.feed.innerHTML =
        '<div class="empty">' +
        (state.connected ? '微信 Bot 已连上，等待手机微信消息或直接在下方回复。' : '请先在 Orca 打开「Weixin Bot (Unofficial)」扫码登录，再点右上角「同步消息」。') +
        '</div>';
      return;
    }

    el.feed.innerHTML = state.messages
      .map((m) => (
        '<div class="msg ' + (m.direction === 'out' ? 'out' : 'in') + '">' +
        '<div class="msg-meta"><span>' + (m.direction === 'out' ? '我' : '微信') + '</span><span>' + fmtTime(m.createdAt) + '</span></div>' +
        '<div>' + esc(m.text || (m.attachments?.[0] ? '[附件] ' + m.attachments[0].name : '')) + '</div>' +
        (m.direction === 'in' && m.text && hasPerm('items:write')
          ? '<div><button class="btn mini" data-to-item="' + esc(m.id) + '" type="button">转成空间事项</button></div>'
          : '') +
        '</div>'
      ))
      .join('');
    el.feed.scrollTop = el.feed.scrollHeight;
  }

  async function pullState(silent) {
    try {
      const file = await space.files.read(STATE_PATH);
      const data = JSON.parse(fileToText(file) || '{}');
      const ts = Number(data?.updatedAt || 0);
      const matchedReq = Boolean(state.pendingReqId && data?.lastReqId === state.pendingReqId);
      if (!ts || (ts === state.lastUpdatedAt && !matchedReq)) {
        if (state.busy && Date.now() - state.busySince > 45000) setBusy(false);
        return;
      }
      state.lastUpdatedAt = ts;
      state.connected = Boolean(data.connected);
      if (Array.isArray(data.messages)) state.messages = data.messages;
      if (data.activePeerId) state.activePeerId = data.activePeerId;
      if (matchedReq) {
        setBusy(false);
        if (data.lastError) space.ui?.toast?.(data.lastError);
        else if (!silent) space.ui?.toast?.('已同步微信消息');
      }
      render();
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (!state.visible) return;
    state.pollTimer = setTimeout(async () => {
      await pullState(true);
      schedulePoll();
    }, state.busy ? 300 : 3500);
  }

  async function dispatchBridge(payload, label) {
    if (!hasPerm('files:write')) { space.ui?.toast?.('未授予 files:write 权限'); return; }
    const reqId = 'wx-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setBusy(true, label, reqId);
    try {
      await space.files.write(REQ_PATH, JSON.stringify({ ...payload, reqId, at: Date.now() }));
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('发送指令失败：' + (err?.message || ''));
    }
  }

  el.syncBtn.addEventListener('click', () => void dispatchBridge({ action: 'sync' }, '正在同步微信消息…'));
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.cancelBusyBtn.addEventListener('click', () => setBusy(false));
  el.sendBtn.addEventListener('click', () => {
    const text = el.msgInput.value.trim();
    if (!text || state.busy) return;
    el.msgInput.value = '';
    void dispatchBridge({ action: 'send_text', text, peerId: state.activePeerId }, '正在发送到手机微信…');
  });
  el.msgInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); el.sendBtn.click(); }
  });
  el.feed.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-to-item]');
    if (!b || !hasPerm('items:write')) return;
    const m = state.messages.find((x) => x.id === b.getAttribute('data-to-item'));
    if (!m?.text) return;
    try {
      const it = await space.items.create({
        title: '微信任务：' + m.text.slice(0, 48),
        body: m.text,
        labels: ['weixin'],
        idempotencyKey: 'wx-' + m.id,
      });
      space.ui?.toast?.('已创建事项 ' + (it?.key || ''));
    } catch (err) {
      space.ui?.toast?.('创建事项失败：' + (err?.message || ''));
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-weixin') space.ui?.expand?.(); });
    space.ui?.onVisible?.((vis) => {
      state.visible = Boolean(vis);
      if (state.visible) { void pullState(true); schedulePoll(); }
      else clearTimeout(state.pollTimer);
    });
    await pullState(true);
    render();
    schedulePoll();
  }

  void init();
})();
