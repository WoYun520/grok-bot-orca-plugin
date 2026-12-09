(() => {
  const space = window.space;
  const state = { me: null, files: [], activeFile: null, activeText: '' };

  const el = {
    expandBtn: document.getElementById('expandBtn'),
    refreshBtn: document.getElementById('refreshBtn'),
    askInput: document.getElementById('askInput'),
    askBtn: document.getElementById('askBtn'),
    listChatsBtn: document.getElementById('listChatsBtn'),
    statusBtn: document.getElementById('statusBtn'),
    archiveCount: document.getElementById('archiveCount'),
    archiveList: document.getElementById('archiveList'),
    previewBox: document.getElementById('previewBox'),
    previewTitle: document.getElementById('previewTitle'),
    previewPre: document.getElementById('previewPre'),
    copyPreviewBtn: document.getElementById('copyPreviewBtn'),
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
      space.ui?.toast?.('已派发给 Mirasim 调用 Muse MCP');
      if (res?.session) space.ui?.openSession?.(res.session);
    } catch (err) {
      space.ui?.toast?.('派发失败：' + (err?.message || '请稍后重试'));
    }
  }

  async function loadArchives() {
    try {
      const res = await space.files.list('app-data/muse-browser');
      const raw = Array.isArray(res) ? res : (Array.isArray(res?.files) ? res.files : []);
      state.files = raw
        .map((f) => (typeof f === 'string' ? f : String(f?.path || f?.name || '')))
        .filter(Boolean)
        .reverse();
      el.archiveCount.textContent = state.files.length + ' 份';
      el.archiveList.innerHTML = state.files.length
        ? state.files.map((p) => '<button class="arch-item" data-path="' + esc(p) + '" type="button">📄 ' + esc(p.split('/').pop()) + '</button>').join('')
        : '<div class="empty">暂无归档记录，点上方「发给 Muse 并归档」或「同步 Muse 对话清单」开始联动。</div>';
    } catch {
      el.archiveList.innerHTML = '<div class="empty">暂无归档目录（首次发给 Muse 后自动创建）。</div>';
    }
  }

  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.refreshBtn.addEventListener('click', () => void loadArchives());

  el.askBtn.addEventListener('click', async () => {
    const q = el.askInput.value.trim();
    if (!q) { space.ui?.toast?.('请先输入提问内容或 sandbox:// 路径'); return; }
    el.askInput.value = '';
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const isSandbox = /^sandbox:\/\//i.test(q);
    const prompt = isSandbox
      ? '请调用全局 MCP 工具 `muse_read_file` 拉取 `' + q + '` 的内容，整理摘要后保存到空间目录 `app-data/muse-browser/file-' + ts + '.md`。'
      : '请调用全局 MCP 工具 `muse_ask` 向浏览器版 Muse 发送以下内容并等待回复：\n\n' + q + '\n\n拿到回复后，顺手把问答摘要保存到 `app-data/muse-browser/reply-' + ts + '.md`。';
    await runAgent(prompt, isSandbox ? 'Muse 拉取文件' : 'Muse 提问：' + q.slice(0, 18));
  });

  el.listChatsBtn.addEventListener('click', () => {
    const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    void runAgent(
      '请调用全局 MCP 工具 `muse_list_chats` 获取当前 Muse 全部对话清单，整理成简洁中文清单并写入 `app-data/muse-browser/chats-' + ts + '.md`。',
      '同步 Muse 对话清单'
    );
  });

  el.statusBtn.addEventListener('click', () => {
    void runAgent('请调用全局 MCP 工具 `muse_status` 检查本机 Muse 双引擎连接状态，并简要汇报结果。', '检查 Muse 连接');
  });

  el.archiveList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-path]');
    if (!btn) return;
    const p = btn.getAttribute('data-path');
    try {
      const data = await space.files.read(p);
      state.activeFile = p;
      state.activeText = String(data?.text || '');
      el.previewTitle.textContent = p.split('/').pop();
      el.previewPre.textContent = state.activeText || '（空内容）';
      el.previewBox.classList.remove('hidden');
    } catch (err) {
      space.ui?.toast?.('读取失败：' + (err?.message || ''));
    }
  });

  el.copyPreviewBtn.addEventListener('click', async () => {
    if (state.activeText) {
      await navigator.clipboard?.writeText(state.activeText).catch(() => {});
      space.ui?.toast?.('已复制内容');
    }
  });

  el.toItemBtn.addEventListener('click', async () => {
    if (!state.activeFile || !hasPerm('items:write')) return;
    try {
      const item = await space.items.create({
        title: 'Muse 产出：' + state.activeFile.split('/').pop(),
        body: state.activeText.slice(0, 4000),
        labels: ['muse'],
        idempotencyKey: 'muse-' + Date.now(),
      });
      space.ui?.toast?.('已转成事项 ' + (item?.key || ''));
    } catch (err) {
      space.ui?.toast?.('创建事项失败：' + (err?.message || ''));
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-muse') space.ui?.expand?.(); });
    await loadArchives();
  }

  void init();
})();
