(() => {
  const space = window.space;
  const state = {
    me: null,
    files: [],
    kind: 'all',
    query: '',
    selectedPath: null,
    activeContent: null,
    htmlMode: 'desktop',
    zoomed: false,
    dispatchOpen: false,
  };

  const el = {
    app: document.getElementById('app'),
    countPill: document.getElementById('countPill'),
    searchInput: document.getElementById('searchInput'),
    expandBtn: document.getElementById('expandBtn'),
    refreshBtn: document.getElementById('refreshBtn'),
    filterRow: document.getElementById('filterRow'),
    feed: document.getElementById('feed'),
    backBtn: document.getElementById('backBtn'),
    stageName: document.getElementById('stageName'),
    stageMeta: document.getElementById('stageMeta'),
    stageToolbar: document.getElementById('stageToolbar'),
    dispatchBox: document.getElementById('dispatchBox'),
    dispatchNote: document.getElementById('dispatchNote'),
    runAgentBtn: document.getElementById('runAgentBtn'),
    createItemBtn: document.getElementById('createItemBtn'),
    stageBody: document.getElementById('stageBody'),
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function classify(path) {
    const p = String(path || '').toLowerCase();
    if (/\.(png|jpe?g|webp|gif|svg)$/.test(p)) return 'image';
    if (/\.(html|htm)$/.test(p)) return 'html';
    if (/\.(md|markdown)$/.test(p)) return 'markdown';
    if (/\.(json|js|ts|tsx|jsx|css|py|sh|yaml|yml|txt)$/.test(p)) return 'code';
    return null;
  }

  function mimeFor(path) {
    const p = String(path || '').toLowerCase();
    if (p.endsWith('.png')) return 'image/png';
    if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg';
    if (p.endsWith('.webp')) return 'image/webp';
    if (p.endsWith('.gif')) return 'image/gif';
    if (p.endsWith('.svg')) return 'image/svg+xml';
    return 'application/octet-stream';
  }

  function kindLabel(k) {
    return k === 'image' ? '图片' : k === 'html' ? '网页' : k === 'markdown' ? '文档' : '代码';
  }

  function fmtSize(n) {
    const b = Number(n || 0);
    if (!b) return '';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function renderMd(raw) {
    const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
    let out = '';
    for (const line of lines) {
      if (line.startsWith('### ')) out += '<h3>' + esc(line.slice(4)) + '</h3>';
      else if (line.startsWith('## ')) out += '<h2>' + esc(line.slice(3)) + '</h2>';
      else if (line.startsWith('# ')) out += '<h1>' + esc(line.slice(2)) + '</h1>';
      else if (line.trim()) out += '<p>' + esc(line) + '</p>';
    }
    return out || '<p>（空文档）</p>';
  }

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
  }

  function renderFeed() {
    const q = state.query.trim().toLowerCase();
    const list = state.files.filter((f) => {
      if (state.kind !== 'all' && f.kind !== state.kind) return false;
      if (!q) return true;
      return f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
    });
    el.countPill.textContent = String(state.files.length);
    el.filterRow.querySelectorAll('.chip').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-kind') === state.kind);
    });
    if (!list.length) {
      el.feed.innerHTML = '<div class="empty"><h3>暂无匹配产物</h3><p>空间目录内暂未发现可预览的图片、网页或文档。</p></div>';
      return;
    }
    el.feed.innerHTML = list
      .map((f) => (
        '<button class="card' + (f.path === state.selectedPath ? ' active' : '') + '" data-path="' + esc(f.path) + '" type="button">' +
        '<div class="card-top"><span class="tag tag-' + esc(f.kind) + '">' + esc(kindLabel(f.kind)) + '</span><span class="card-name">' + esc(f.name) + '</span></div>' +
        '<div class="card-meta">' + esc(f.path) + (f.size ? ' · ' + esc(fmtSize(f.size)) : '') + '</div>' +
        '</button>'
      ))
      .join('');
  }

  function renderToolbar(file) {
    if (!file) { el.stageToolbar.style.display = 'none'; return; }
    el.stageToolbar.style.display = 'flex';
    const btns = [];
    if (file.kind === 'html') {
      btns.push(
        '<button class="btn' + (state.htmlMode === 'desktop' ? ' active' : '') + '" data-html-mode="desktop" type="button">桌面</button>',
        '<button class="btn' + (state.htmlMode === 'mobile' ? ' active' : '') + '" data-html-mode="mobile" type="button">手机</button>',
        '<button class="btn' + (state.htmlMode === 'source' ? ' active' : '') + '" data-html-mode="source" type="button">源码</button>'
      );
    }
    btns.push('<button class="btn" data-copy-path="1" type="button">复制路径</button>');
    if (hasPerm('agents:run') || hasPerm('items:write')) {
      btns.push('<button class="btn primary" data-toggle-dispatch="1" type="button">发给 Mirasim 改 ▾</button>');
    }
    el.stageToolbar.innerHTML = btns.join('');
  }

  function renderHtmlStage(html) {
    if (state.htmlMode === 'source') {
      el.stageBody.innerHTML = '<pre class="source-pre">' + esc(html) + '</pre>';
      return;
    }
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script, iframe, object, embed').forEach((n) => n.remove());
    let css = '';
    parsed.querySelectorAll('style').forEach((s) => { css += '\n' + (s.textContent || ''); s.remove(); });
    css = css.replace(/\b(html|body)\b/gi, '.doc-root');
    const host = document.createElement('div');
    host.style.cssText =
      state.htmlMode === 'mobile'
        ? 'width:390px;max-width:100%;min-height:560px;border:1px solid var(--border);border-radius:14px;background:#fff;overflow:auto;'
        : 'width:100%;min-height:480px;border:1px solid var(--border);border-radius:10px;background:#fff;overflow:auto;';
    const shadow = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = '.doc-root { padding: 14px; color: #0f172a; } .doc-root img { max-width: 100%; height: auto; }\n' + css;
    const root = document.createElement('div');
    root.className = 'doc-root';
    root.innerHTML = parsed.body ? parsed.body.innerHTML : '';
    shadow.appendChild(styleEl);
    shadow.appendChild(root);
    el.stageBody.innerHTML = '';
    el.stageBody.appendChild(host);
  }

  async function openFile(path, openOverlay) {
    const file = state.files.find((f) => f.path === path);
    if (!file) return;
    state.selectedPath = path;
    state.zoomed = false;
    state.dispatchOpen = false;
    el.dispatchBox.classList.add('hidden');
    if (openOverlay) el.app.classList.add('preview-open');
    renderFeed();
    renderToolbar(file);
    el.stageName.textContent = file.name;
    el.stageMeta.textContent = fmtSize(file.size);
    el.stageBody.innerHTML = '<div class="empty"><p>正在读取产物…</p></div>';

    try {
      const data = await space.files.read(path);
      if (state.selectedPath !== path) return;
      state.activeContent = data;
      if (file.kind === 'image') {
        const b64 = data?.base64 || '';
        const img = document.createElement('img');
        img.className = 'preview-img';
        img.src = 'data:' + mimeFor(path) + ';base64,' + b64;
        img.onclick = () => { state.zoomed = !state.zoomed; img.classList.toggle('zoomed', state.zoomed); };
        el.stageBody.innerHTML = '';
        el.stageBody.appendChild(img);
        return;
      }
      const text = typeof data?.text === 'string' ? data.text : '';
      if (file.kind === 'html') { renderHtmlStage(text); return; }
      if (file.kind === 'markdown') { el.stageBody.innerHTML = '<article class="md-view">' + renderMd(text) + '</article>'; return; }
      el.stageBody.innerHTML = '<pre class="source-pre">' + esc(text) + '</pre>';
    } catch (err) {
      el.stageBody.innerHTML = '<div class="empty"><h3>无法预览</h3><p>' + esc(err?.message || '读取失败') + '</p></div>';
    }
  }

  async function scanFiles() {
    el.feed.innerHTML = '<div class="empty"><p>正在扫描空间产物…</p></div>';
    try {
      const collected = [];
      const skip = new Set(['node_modules', '.git', '.mirasim', '.orca']);
      async function walk(folder, depth) {
        if (depth > 3 || collected.length >= 120) return;
        const list = await space.files.list(folder).catch(() => []);
        const raw = Array.isArray(list) ? list : (Array.isArray(list?.files) ? list.files : []);
        for (const entry of raw) {
          if (collected.length >= 120) break;
          const p = typeof entry === 'string' ? entry : String(entry?.path || entry?.name || '');
          const name = p.split('/').pop() || p;
          if (!p || name.startsWith('.') || skip.has(name)) continue;
          if (entry && entry.dir) {
            await walk(p, depth + 1);
            continue;
          }
          const kind = classify(p);
          if (!kind) continue;
          collected.push({ path: p, name, kind, size: Number(entry?.size || 0) });
        }
      }
      await walk('.', 0);
      state.files = collected;
      renderFeed();
      if (window.innerWidth >= 720 && !state.selectedPath && state.files.length) {
        void openFile(state.files[0].path, false);
      }
    } catch (err) {
      el.feed.innerHTML = '<div class="empty"><h3>读取空间文件失败</h3><p>' + esc(err?.message || '请确认已授予 files:read 权限') + '</p></div>';
    }
  }

  el.refreshBtn.addEventListener('click', () => void scanFiles());
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.backBtn.addEventListener('click', () => el.app.classList.remove('preview-open'));
  el.searchInput.addEventListener('input', () => { state.query = el.searchInput.value; renderFeed(); });
  el.filterRow.addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (!b) return;
    state.kind = b.getAttribute('data-kind');
    renderFeed();
  });
  el.feed.addEventListener('click', (e) => {
    const c = e.target.closest('[data-path]');
    if (c) void openFile(c.getAttribute('data-path'), true);
  });
  el.stageToolbar.addEventListener('click', async (e) => {
    const m = e.target.closest('[data-html-mode]');
    if (m && state.activeContent) {
      state.htmlMode = m.getAttribute('data-html-mode');
      const f = state.files.find((x) => x.path === state.selectedPath);
      renderToolbar(f);
      renderHtmlStage(state.activeContent.text || '');
      return;
    }
    if (e.target.closest('[data-copy-path]') && state.selectedPath) {
      await navigator.clipboard?.writeText(state.selectedPath).catch(() => {});
      space.ui?.toast?.('已复制路径');
      return;
    }
    if (e.target.closest('[data-toggle-dispatch]')) {
      state.dispatchOpen = !state.dispatchOpen;
      el.dispatchBox.classList.toggle('hidden', !state.dispatchOpen);
      el.runAgentBtn.style.display = hasPerm('agents:run') ? 'inline-block' : 'none';
      el.createItemBtn.style.display = hasPerm('items:write') ? 'inline-block' : 'none';
    }
  });

  el.runAgentBtn.addEventListener('click', async () => {
    if (!state.selectedPath) return;
    const note = el.dispatchNote.value.trim();
    const prompt = note
      ? '请基于空间文件 `' + state.selectedPath + '` 继续修改：\n\n' + note
      : '请查看并优化空间文件 `' + state.selectedPath + '`';
    try {
      const res = await space.agents.run(prompt, { title: '修改产物：' + state.selectedPath.split('/').pop() });
      el.dispatchNote.value = '';
      el.dispatchBox.classList.add('hidden');
      space.ui?.toast?.('已派发给 Mirasim 智能体');
      if (res?.session) space.ui?.openSession?.(res.session);
    } catch (err) {
      space.ui?.toast?.('派发失败：' + (err?.message || '权限未开启'));
    }
  });

  el.createItemBtn.addEventListener('click', async () => {
    if (!state.selectedPath) return;
    const note = el.dispatchNote.value.trim();
    try {
      const item = await space.items.create({
        title: '产物修改：' + state.selectedPath.split('/').pop(),
        body: '目标文件：`' + state.selectedPath + '`\n\n' + (note || '请评审并优化该产物。'),
        labels: ['artifact'],
        idempotencyKey: 'art-' + Date.now(),
      });
      el.dispatchNote.value = '';
      el.dispatchBox.classList.add('hidden');
      space.ui?.toast?.('已创建事项 ' + (item?.key || ''));
    } catch (err) {
      space.ui?.toast?.('创建事项失败：' + (err?.message || '权限未开启'));
    }
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => {
      if (cmd?.id === 'expand-stage') space.ui?.expand?.();
    });
    await scanFiles();
  }

  void init();
})();
