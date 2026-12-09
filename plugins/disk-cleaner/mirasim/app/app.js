(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/disk-cleaner/state.json';
  const REQ_PATH = 'request.json'; // space.files.write auto-scopes to app-data/disk-cleaner/

  const state = {
    me: null,
    tier: 'safe',
    overview: null,
    totals: null,
    items: [],
    lastClean: null,
    lastUpdatedAt: 0,
    pendingReqId: null,
    busy: false,
    busySince: 0,
    visible: true,
    pollTimer: null,
  };

  const el = {
    freePill: document.getElementById('freePill'),
    emptyTrashBtn: document.getElementById('emptyTrashBtn'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    cancelBusyBtn: document.getElementById('cancelBusyBtn'),
    availBig: document.getElementById('availBig'),
    totalSub: document.getElementById('totalSub'),
    barFill: document.getElementById('barFill'),
    scanBtn: document.getElementById('scanBtn'),
    cleanSafeBtn: document.getElementById('cleanSafeBtn'),
    safeTotal: document.getElementById('safeTotal'),
    reviewTotal: document.getElementById('reviewTotal'),
    largeTotal: document.getElementById('largeTotal'),
    itemsFeed: document.getElementById('itemsFeed'),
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
    el.scanBtn.disabled = busy;
    el.cleanSafeBtn.disabled = busy;
    el.emptyTrashBtn.disabled = busy;
    schedulePoll();
  }

  function render() {
    if (state.overview) {
      const ov = state.overview;
      const pct = Number(ov.usedPct || 0);
      const urgent = pct >= 90;
      el.freePill.textContent = '剩余 ' + (ov.availHuman || '--');
      el.freePill.className = 'badge' + (urgent ? ' urgent' : '');
      el.availBig.textContent = (ov.availHuman || '--') + ' 可用';
      el.availBig.className = 'avail-big' + (urgent ? ' urgent' : '');
      el.totalSub.textContent = '共 ' + (ov.totalHuman || '--') + ' · 已用 ' + pct + '%';
      el.barFill.style.width = Math.min(100, Math.max(2, pct)) + '%';
      el.barFill.className = 'bar-fill' + (urgent ? ' urgent' : '');
    }

    el.safeTotal.textContent = state.totals?.safeHuman || '--';
    el.reviewTotal.textContent = state.totals?.reviewHuman || '--';
    el.largeTotal.textContent = state.totals?.largeHuman || '--';
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tier') === state.tier));

    const list = state.items.filter((it) => it.tier === state.tier);
    if (list.length) {
      el.itemsFeed.innerHTML = list
        .map((it) => (
          '<div class="item-card">' +
          '<div class="item-left"><div class="item-name">' + esc(it.name) + '</div><div class="item-path">' + esc(it.fullPath || it.relPath || '') + '</div></div>' +
          '<div class="row">' +
          '<span class="item-size">' + esc(it.sizeHuman || '') + '</span>' +
          '<button class="btn mini" data-reveal-id="' + esc(it.id) + '" type="button">Finder</button>' +
          '<button class="btn mini" data-trash-id="' + esc(it.id) + '" type="button">移废纸篓</button>' +
          '</div>' +
          '</div>'
        ))
        .join('');
      return;
    }
    el.itemsFeed.innerHTML =
      '<div class="empty">' +
      (state.overview ? '当前分组很干净 ✨' : '点击「🔍 重新扫描空间」，0 Token 秒级直连展示三档空间体检结果。') +
      '</div>';
  }

  async function pullState(silent) {
    try {
      const file = await space.files.read(STATE_PATH);
      const data = JSON.parse(fileToText(file) || '{}');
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
      if (data.overview) state.overview = data.overview;
      if (data.totals) state.totals = data.totals;
      if (Array.isArray(data.items)) state.items = data.items;
      if (data.lastClean) state.lastClean = data.lastClean;

      if (matchedReq) {
        setBusy(false);
        if (data.lastError) space.ui?.toast?.('操作提示：' + data.lastError);
        else if (!silent) space.ui?.toast?.('已完成并刷新最新空间状态');
      }
      render();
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
    const reqId = 'd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setBusy(true, busyLabel, reqId);
    try {
      await space.files.write(REQ_PATH, JSON.stringify({ ...payload, reqId, at: Date.now() }));
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('写入指令失败：' + (err?.message || ''));
    }
  }

  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.cancelBusyBtn.addEventListener('click', () => setBusy(false));
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { state.tier = b.getAttribute('data-tier'); render(); }));

  el.scanBtn.addEventListener('click', () => {
    void dispatchBridge({ action: 'scan' }, '正在直连扫描本机存储…');
  });
  el.cleanSafeBtn.addEventListener('click', () => {
    void dispatchBridge({ action: 'clean_safe', permanentSafeOnly: false }, '正在将「放心清」纯缓存安全移入废纸篓…');
  });
  el.emptyTrashBtn.addEventListener('click', () => {
    void dispatchBridge({ action: 'empty_trash' }, '正在清空 macOS 废纸篓并刷新空间…');
  });
  el.itemsFeed.addEventListener('click', (e) => {
    const rev = e.target.closest('[data-reveal-id]');
    if (rev) {
      void dispatchBridge({ action: 'reveal', id: rev.getAttribute('data-reveal-id') }, '正在 Finder 中定位…');
      return;
    }
    const tr = e.target.closest('[data-trash-id]');
    if (tr) {
      void dispatchBridge({ action: 'clean_ids', ids: [tr.getAttribute('data-trash-id')], permanentSafeOnly: false }, '正在移入废纸篓…');
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-cleaner') space.ui?.expand?.(); });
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
    render();
    schedulePoll();
  }

  void init();
})();
