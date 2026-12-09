(() => {
  const space = window.space;
  const state = { me: null, files: [], activeFile: null, activeText: '' };

  const el = {
    expandBtn: document.getElementById('expandBtn'),
    refreshBtn: document.getElementById('refreshBtn'),
    scanBtn: document.getElementById('scanBtn'),
    cleanSafeBtn: document.getElementById('cleanSafeBtn'),
    largeBtn: document.getElementById('largeBtn'),
    reportCount: document.getElementById('reportCount'),
    reportList: document.getElementById('reportList'),
    previewBox: document.getElementById('previewBox'),
    previewTitle: document.getElementById('previewTitle'),
    previewPre: document.getElementById('previewPre'),
    toItemBtn: document.getElementById('toItemBtn'),
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
  }

  async function runAgent(prompt, title) {
    if (!hasPerm('agents:run')) {
      space.ui?.toast?.('当前未授予 agents:run 权限');
      return;
    }
    try {
      const res = await space.agents.run(prompt, { title });
      space.ui?.toast?.('已派发给 Mirasim 调用 disk-cleaner MCP');
      if (res?.session) space.ui?.openSession?.(res.session);
    } catch (err) {
      space.ui?.toast?.('派发失败：' + (err?.message || ''));
    }
  }

  async function loadReports() {
    try {
      const res = await space.files.list('app-data/disk-cleaner');
      const raw = Array.isArray(res) ? res : (Array.isArray(res?.files) ? res.files : []);
      state.files = raw
        .map((f) => (typeof f === 'string' ? f : String(f?.path || f?.name || '')))
        .filter(Boolean)
        .reverse();
      el.reportCount.textContent = state.files.length + ' 份';
      el.reportList.innerHTML = state.files.length
        ? state.files.map((p) => '<button class="rep-item" data-path="' + esc(p) + '" type="button">📊 ' + esc(p.split('/').pop()) + '</button>').join('')
        : '<div class="empty">还没有体检报告，点上方「只读扫描本机空间」生成第一份报告。</div>';
    } catch {
      el.reportList.innerHTML = '<div class="empty">还没有体检报告，点上方按钮即可生成。</div>';
    }
  }

  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.refreshBtn.addEventListener('click', () => void loadReports());

  el.scanBtn.addEventListener('click', () => {
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    void runAgent(
      '请调用全局 MCP 工具 `disk_overview` 和 `disk_scan`（只读，不要删除任何文件），按「放心清 / 建议确认 / 大文件」三档整理一份简洁中文存储体检报告，并保存到 `app-data/disk-cleaner/scan-' + ts + '.md`。',
      '本机存储空间体检'
    );
  });

  el.cleanSafeBtn.addEventListener('click', () => {
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    void runAgent(
      '请先调用全局 MCP 工具 `disk_scan` 找出所有 `tier: "safe"` 的纯缓存项，列出明细后调用 `disk_clean`（保持 `permanentSafeOnly: false`，全部移入废纸篓，绝不清理 review 和 large 项），把清理结果保存到 `app-data/disk-cleaner/clean-' + ts + '.md`。',
      '安全清理本机纯缓存'
    );
  });

  el.largeBtn.addEventListener('click', () => {
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    void runAgent(
      '请调用全局 MCP 工具 `disk_scan`（`includeLargeFiles: true`，纯只读不删除），把大于 50MB 的大文件 Top 25 按体积从大到小整理成清单，保存到 `app-data/disk-cleaner/large-' + ts + '.md`。',
      '排查本机大文件'
    );
  });

  el.reportList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-path]');
    if (!btn) return;
    const p = btn.getAttribute('data-path');
    try {
      const data = await space.files.read(p);
      state.activeFile = p;
      state.activeText = String(data?.text || '');
      el.previewTitle.textContent = p.split('/').pop();
      el.previewPre.textContent = state.activeText || '（空报告）';
      el.previewBox.classList.remove('hidden');
    } catch (err) {
      space.ui?.toast?.('读取失败：' + (err?.message || ''));
    }
  });

  el.toItemBtn.addEventListener('click', async () => {
    if (!state.activeFile || !hasPerm('items:write')) return;
    try {
      const item = await space.items.create({
        title: '磁盘清理待办：' + state.activeFile.split('/').pop(),
        body: state.activeText.slice(0, 4000),
        labels: ['storage'],
        idempotencyKey: 'disk-' + Date.now(),
      });
      space.ui?.toast?.('已转成事项 ' + (item?.key || ''));
    } catch (err) {
      space.ui?.toast?.('创建事项失败：' + (err?.message || ''));
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-cleaner') space.ui?.expand?.(); });
    await loadReports();
  }

  void init();
})();
