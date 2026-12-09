(() => {
  const space = window.space;
  const state = {
    me: null,
    tier: 'safe',
    overview: null,
    totals: null,
    items: [],
    fallbackText: '',
    activeSessionKey: null,
    pollTimer: null,
    busy: false,
  };

  const el = {
    freePill: document.getElementById('freePill'),
    expandBtn: document.getElementById('expandBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    openSessionBtn: document.getElementById('openSessionBtn'),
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

  function extractJsonBlock(text) {
    const raw = String(text || '');
    const fenced = raw.match(/```json\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : raw;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
  }

  function setBusy(busy, label, sessionKey) {
    state.busy = busy;
    if (sessionKey !== undefined) state.activeSessionKey = sessionKey;
    el.liveBar.classList.toggle('hidden', !busy);
    if (label) el.liveText.textContent = label;
    el.scanBtn.disabled = busy;
    el.cleanSafeBtn.disabled = busy;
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
    if (state.fallbackText) {
      el.itemsFeed.innerHTML = '<div class="md-pre">' + esc(state.fallbackText) + '</div>';
      return;
    }
    el.itemsFeed.innerHTML = '<div class="empty">' + (state.overview ? '当前分组暂无大项 ✨' : '点击「🔍 扫描本机空间」，结果会自动回传并按三档分级展示在这里。') + '</div>';
  }

  async function saveStateQuietly() {
    try {
      await space.storage.set('disk_scan_v1', {
        updatedAt: Date.now(),
        overview: state.overview,
        totals: state.totals,
        items: state.items.slice(0, 60),
        fallbackText: state.fallbackText.slice(0, 20000),
      });
    } catch {}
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
      if (!sessionKey) { setBusy(false); return; }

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
          if (status === 'failed' || status === 'error' || status === 'cancelled' || Date.now() - started > 150000) {
            clearInterval(state.pollTimer);
            setBusy(false);
            space.ui?.toast?.('任务结束或超时，可点左侧会话查看');
          }
        } catch {}
      };
      state.pollTimer = setInterval(() => void pollOnce(), 1500);
      setTimeout(() => void pollOnce(), 900);
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('触发失败：' + (err?.message || ''));
    }
  }

  function applyScanAnswer(answer) {
    const parsed = extractJsonBlock(answer);
    if (parsed && (parsed.overview || Array.isArray(parsed.items))) {
      if (parsed.overview) state.overview = parsed.overview;
      if (parsed.totals) state.totals = parsed.totals;
      if (Array.isArray(parsed.items)) state.items = parsed.items;
      state.fallbackText = '';
      render();
      space.ui?.toast?.('本机存储扫描结果已回传到右侧');
    } else {
      state.fallbackText = answer;
      render();
      space.ui?.toast?.('结果已回传到右侧');
    }
  }

  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.openSessionBtn.addEventListener('click', () => { if (state.activeSessionKey) space.ui?.openSession?.(state.activeSessionKey); });
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { state.tier = b.getAttribute('data-tier'); render(); }));

  el.scanBtn.addEventListener('click', () => {
    const prompt =
      '请调用全局 MCP 工具 `disk_scan`（includeLargeFiles: true，纯只读不删任何文件），不要写本地文件，直接在回复中只输出一个 ```json 代码块，原样包含 disk_scan 返回的 `overview`、`totals`、`items`（每项保留 id, tier, name, fullPath, sizeHuman）。';
    void runAndSync(prompt, '本机存储空间扫描', '正在扫描本机存储并回传到右侧…', async (ans) => applyScanAnswer(ans));
  });

  el.cleanSafeBtn.addEventListener('click', () => {
    const prompt =
      '请先调用全局 MCP 工具 `disk_scan` 找出所有 `tier: "safe"` 的纯缓存项，再调用 `disk_clean`（保持 `permanentSafeOnly: false`，全部安全移入废纸篓，绝不清理 review 和 large 项），不要写文件，最后用简洁中文汇报清理了多少项、腾出多少空间，并在 ```json 代码块里返回最新的 `overview`。';
    void runAndSync(prompt, '安全清理本机纯缓存', '正在把纯缓存移入废纸篓并回传结果…', async (ans) => {
      const parsed = extractJsonBlock(ans);
      if (parsed?.overview) state.overview = parsed.overview;
      state.items = state.items.filter((i) => i.tier !== 'safe');
      if (state.totals) state.totals = { ...state.totals, safeHuman: '0 B' };
      state.fallbackText = ans;
      render();
      space.ui?.toast?.('纯缓存已安全移入废纸篓');
    });
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-cleaner') space.ui?.expand?.(); });
    const cached = await space.storage.get('disk_scan_v1').catch(() => null);
    if (cached && typeof cached === 'object') {
      state.overview = cached.overview || null;
      state.totals = cached.totals || null;
      state.items = Array.isArray(cached.items) ? cached.items : [];
      state.fallbackText = typeof cached.fallbackText === 'string' ? cached.fallbackText : '';
    }
    render();
  }

  void init();
})();
