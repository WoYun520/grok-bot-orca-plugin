(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/disk-cleaner/state.json';
  const state = {
    me: null,
    tier: 'safe',
    overview: null,
    totals: null,
    items: [],
    lastClean: null,
    lastUpdatedAt: 0,
    activeSessionKey: null,
    busy: false,
    busySince: 0,
    busyBaselineTs: 0,
    visible: true,
    pollTimer: null,
  };

  const el = {
    freePill: document.getElementById('freePill'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    openSessionBtn: document.getElementById('openSessionBtn'),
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

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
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
    el.scanBtn.disabled = busy;
    el.cleanSafeBtn.disabled = busy;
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
          '<span class="item-size">' + esc(it.sizeHuman || '') + '</span>' +
          '</div>'
        ))
        .join('');
      return;
    }
    el.itemsFeed.innerHTML =
      '<div class="empty">' +
      (state.overview
        ? '当前分组暂无大项 ✨'
        : '点击「🔍 扫描本机空间」，体检结果会通过本地 MCP 秒级同步并展示在这里。') +
      '</div>';
  }

  async function pullMirroredState(silent) {
    try {
      const file = await space.files.read(STATE_PATH);
      const data = JSON.parse(String(file?.text || '{}'));
      const ts = Number(data?.updatedAt || 0);
      if (!ts || ts === state.lastUpdatedAt) {
        if (state.busy && Date.now() - state.busySince > 90000) setBusy(false);
        return false;
      }
      state.lastUpdatedAt = ts;
      if (data.overview) state.overview = data.overview;
      if (data.totals) state.totals = data.totals;
      if (Array.isArray(data.items)) state.items = data.items;
      if (data.lastClean) state.lastClean = data.lastClean;

      const wasBusy = state.busy && ts > state.busyBaselineTs;
      if (wasBusy) setBusy(false);
      render();
      if (wasBusy && !silent) space.ui?.toast?.('存储扫描结果已同步到右侧');
      return true;
    } catch {
      return false;
    }
  }

  async function checkActiveTaskFailure() {
    if (!state.busy || !state.activeSessionKey) return;
    if (Date.now() - state.busySince < 2500) return;
    try {
      const t = await space.agents.task(state.activeSessionKey);
      const st = String(t?.status || '').toLowerCase();
      if (st === 'failed' || st === 'error' || st === 'incomplete' || st === 'cancelled') {
        setBusy(false);
        space.ui?.toast?.('左侧会话执行中断（可能是模型额度/429），点「看左侧会话」查看');
      } else if ((st === 'done' || st === 'completed') && Date.now() - state.busySince > 5000) {
        const updated = await pullMirroredState(false);
        if (!updated && state.busy) {
          setBusy(false);
          space.ui?.toast?.('左侧会话已结束但未更新数据，请查看左侧会话');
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
      space.ui?.toast?.('触发失败：' + (err?.message || ''));
    }
  }

  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.openSessionBtn.addEventListener('click', () => { if (state.activeSessionKey) space.ui?.openSession?.(state.activeSessionKey); });
  el.cancelBusyBtn.addEventListener('click', () => { setBusy(false); });
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { state.tier = b.getAttribute('data-tier'); render(); }));

  el.scanBtn.addEventListener('click', () => {
    void triggerMcpViaAgent(
      '只需调用一次全局 MCP 工具 `disk_scan`（includeLargeFiles: true，纯只读不删除任何文件）。工具会自动把完整结果同步给右侧面板，完成后简短汇报总剩余空间与三档汇总即可。',
      '本机存储空间扫描',
      '正在扫描本机存储并同步到右侧…'
    );
  });

  el.cleanSafeBtn.addEventListener('click', () => {
    void triggerMcpViaAgent(
      '请先调用全局 MCP 工具 `disk_scan` 找出所有 `tier: "safe"` 的纯缓存项，再调用 `disk_clean`（保持 `permanentSafeOnly: false`，全部移入废纸篓，绝不碰 review 和 large 项）。工具会自动把最新状态同步给右侧面板，完成后简短汇报清理结果即可。',
      '安全清理本机纯缓存',
      '正在将纯缓存移入废纸篓并刷新右侧…'
    );
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-cleaner') space.ui?.expand?.(); });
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
    render();
    schedulePoll();
  }

  void init();
})();
