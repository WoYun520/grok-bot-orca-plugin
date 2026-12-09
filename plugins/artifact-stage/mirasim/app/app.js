(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/artifact-stage/state.json';
  const REQ_PATH = 'request.json'; // space.files.write auto-scopes to app-data/artifact-stage/

  const state = {
    me: null,
    items: [],
    counts: { all: 0, video: 0, image: 0, html: 0, markdown: 0 },
    thumbsReady: {},
    previewsReady: {},
    kind: 'all',
    query: '',
    selectedId: null,
    htmlMode: 'desktop',
    zoomed: false,
    activeText: '',
    activeHtml: '',
    lastUpdatedAt: 0,
    pendingReqId: null,
    pendingAction: null,
    pendingItemId: null,
    busy: false,
    busySince: 0,
    visible: true,
    pollTimer: null,
    lastFeedSig: '',
  };

  const thumbUrlCache = new Map(); // id -> dataUrl
  const thumbLoading = new Set();
  const previewCache = new Map(); // id -> { kind, blobUrl?, text?, html?, optimized?, size? }
  let thumbObserver = null;

  const el = {
    app: document.getElementById('app'),
    countPill: document.getElementById('countPill'),
    searchInput: document.getElementById('searchInput'),
    expandBtn: document.getElementById('expandBtn'),
    refreshBtn: document.getElementById('refreshBtn'),
    liveBar: document.getElementById('liveBar'),
    liveText: document.getElementById('liveText'),
    cancelBusyBtn: document.getElementById('cancelBusyBtn'),
    filterRow: document.getElementById('filterRow'),
    feed: document.getElementById('feed'),
    backBtn: document.getElementById('backBtn'),
    stageName: document.getElementById('stageName'),
    stageMeta: document.getElementById('stageMeta'),
    stageToolbar: document.getElementById('stageToolbar'),
    stageBody: document.getElementById('stageBody'),
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function hasPerm(perm) {
    return Boolean(state.me?.canWrite && Array.isArray(state.me?.permissions) && state.me.permissions.includes(perm));
  }

  function fmtSize(n) {
    const b = Number(n || 0);
    if (!b) return '';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fmtDur(sec) {
    const s = Number(sec);
    if (!Number.isFinite(s) || s <= 0) return '';
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return m + ':' + String(r).padStart(2, '0');
  }

  function kindLabel(k) {
    if (k === 'video') return '视频';
    if (k === 'image') return '图片';
    if (k === 'html') return '网页';
    if (k === 'markdown') return '文档';
    return '文件';
  }

  function b64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function fileToText(file) {
    if (typeof file?.text === 'string') return file.text;
    if (typeof file?.base64 === 'string') return new TextDecoder('utf-8').decode(b64ToBytes(file.base64));
    return '';
  }

  function fileToBytes(file) {
    if (typeof file?.base64 === 'string') return b64ToBytes(file.base64);
    if (typeof file?.text === 'string') return new TextEncoder().encode(file.text);
    return null;
  }

  function renderMd(raw) {
    const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
    let out = '';
    let inCode = false;
    let codeBuf = [];
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        if (inCode) {
          out += '<pre>' + esc(codeBuf.join('\n')) + '</pre>';
          codeBuf = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) { codeBuf.push(line); continue; }
      if (line.startsWith('### ')) out += '<h3>' + esc(line.slice(4)) + '</h3>';
      else if (line.startsWith('## ')) out += '<h2>' + esc(line.slice(3)) + '</h2>';
      else if (line.startsWith('# ')) out += '<h1>' + esc(line.slice(2)) + '</h1>';
      else if (line.trim()) out += '<p>' + esc(line) + '</p>';
    }
    if (inCode && codeBuf.length) out += '<pre>' + esc(codeBuf.join('\n')) + '</pre>';
    return out || '<p>（空文档）</p>';
  }

  function setBusy(busy, label, reqId, action, itemId) {
    state.busy = busy;
    if (busy) {
      state.busySince = Date.now();
      state.pendingReqId = reqId || null;
      state.pendingAction = action || null;
      state.pendingItemId = itemId || null;
    } else {
      state.pendingReqId = null;
      state.pendingAction = null;
      state.pendingItemId = null;
    }
    el.liveBar.classList.toggle('hidden', !busy);
    if (label) el.liveText.textContent = label;
    schedulePoll();
  }

  function updateCounts() {
    el.countPill.textContent = String(state.items.length);
    const c = state.counts || {};
    const setText = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = String(v || 0); };
    setText('cnt-all', c.all ?? state.items.length);
    setText('cnt-video', c.video ?? state.items.filter((i) => i.kind === 'video').length);
    setText('cnt-image', c.image ?? state.items.filter((i) => i.kind === 'image').length);
    setText('cnt-html', c.html ?? state.items.filter((i) => i.kind === 'html').length);
    setText('cnt-markdown', c.markdown ?? state.items.filter((i) => i.kind === 'markdown').length);
  }

  async function loadThumbForCard(cardEl) {
    const id = cardEl.getAttribute('data-id');
    if (!id) return;
    const box = cardEl.querySelector('.thumb-box');
    if (!box || box.querySelector('img')) return;
    if (thumbUrlCache.has(id)) {
      const img = document.createElement('img');
      img.src = thumbUrlCache.get(id);
      box.insertBefore(img, box.firstChild);
      return;
    }
    const relPath = state.thumbsReady[id];
    if (!relPath || thumbLoading.has(id)) return;
    thumbLoading.add(id);
    try {
      const f = await space.files.read(relPath);
      const isSvg = relPath.endsWith('.svg');
      let dataUrl = null;
      if (isSvg) {
        const txt = fileToText(f);
        if (txt) dataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(txt);
      } else if (f?.base64) {
        dataUrl = 'data:image/jpeg;base64,' + f.base64;
      }
      if (dataUrl) {
        thumbUrlCache.set(id, dataUrl);
        if (!box.querySelector('img')) {
          const img = document.createElement('img');
          img.src = dataUrl;
          box.insertBefore(img, box.firstChild);
        }
      }
    } catch {} finally {
      thumbLoading.delete(id);
    }
  }

  function observeVisibleThumbs() {
    if (thumbObserver) thumbObserver.disconnect();
    const cards = el.feed.querySelectorAll('.card[data-has-thumb="1"]');
    if (!cards.length) return;
    if (typeof IntersectionObserver !== 'function') {
      cards.forEach((c) => void loadThumbForCard(c));
      return;
    }
    thumbObserver = new IntersectionObserver((entries) => {
      for (const ent of entries) {
        if (ent.isIntersecting) {
          void loadThumbForCard(ent.target);
          thumbObserver.unobserve(ent.target);
        }
      }
    }, { root: el.feed, rootMargin: '120px' });
    cards.forEach((c) => thumbObserver.observe(c));
  }

  function renderFeed(force) {
    updateCounts();
    const q = state.query.trim().toLowerCase();
    const list = state.items.filter((it) => {
      if (state.kind !== 'all' && it.kind !== state.kind) return false;
      if (!q) return true;
      return (
        String(it.name || '').toLowerCase().includes(q) ||
        String(it.relPath || '').toLowerCase().includes(q) ||
        String(it.sourceLabel || '').toLowerCase().includes(q)
      );
    });
    el.filterRow.querySelectorAll('.chip').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-kind') === state.kind);
    });

    const sig = state.kind + '|' + q + '|' + state.selectedId + '|' + list.length + '|' + (list[0]?.id || '') + '|' + Object.keys(state.thumbsReady).length;
    if (!force && sig === state.lastFeedSig) {
      observeVisibleThumbs();
      return;
    }
    state.lastFeedSig = sig;

    if (!list.length) {
      el.feed.innerHTML =
        '<div class="empty"><h3>暂无匹配产物</h3><p>' +
        (state.items.length ? '试试切换分类或清空搜索词。' : '点右上角「↻」扫描近期 AI 对话、视频导出与工作区产物。') +
        '</p></div>';
      return;
    }

    el.feed.innerHTML = list
      .map((it) => {
        const isMedia = it.kind === 'video' || it.kind === 'image';
        const thumbUrl = thumbUrlCache.get(it.id);
        const dur = it.kind === 'video' ? fmtDur(it.durationSec) : '';
        const thumbInner = isMedia
          ? (thumbUrl ? '<img src="' + esc(thumbUrl) + '" alt="" />' : (it.kind === 'video' ? '🎬' : '🖼')) +
            (it.kind === 'video' ? '<span class="play-mini">▶</span>' : '') +
            (dur ? '<span class="dur-badge">' + esc(dur) + '</span>' : '')
          : (it.kind === 'html' ? '🌐' : it.kind === 'markdown' ? '📄' : '📎');
        const tagClass = ['video', 'image', 'html', 'markdown'].includes(it.kind) ? 'tag-' + it.kind : 'tag-other';
        return (
          '<button class="card' + (it.id === state.selectedId ? ' active' : '') + '" data-id="' + esc(it.id) + '" data-has-thumb="' + (isMedia ? '1' : '0') + '" type="button">' +
          '<div class="thumb-box' + (isMedia ? '' : ' doc') + '">' + thumbInner + '</div>' +
          '<div class="card-info">' +
          '<div class="card-top"><span class="tag ' + tagClass + '">' + esc(kindLabel(it.kind)) + '</span><span class="card-name">' + esc(it.name) + '</span></div>' +
          '<div class="card-meta">' + esc(it.sourceLabel || '') + ' · ' + esc(fmtSize(it.size)) + (it.relPath ? ' · ' + esc(it.relPath) : '') + '</div>' +
          (it.excerpt ? '<div class="card-excerpt">' + esc(it.excerpt) + '</div>' : '') +
          '</div></button>'
        );
      })
      .join('');
    observeVisibleThumbs();
  }

  function renderToolbar(item) {
    if (!item) { el.stageToolbar.style.display = 'none'; return; }
    el.stageToolbar.style.display = 'flex';
    const btns = [];
    if (item.kind === 'html') {
      btns.push(
        '<button class="btn' + (state.htmlMode === 'desktop' ? ' active' : '') + '" data-html-mode="desktop" type="button">桌面</button>',
        '<button class="btn' + (state.htmlMode === 'mobile' ? ' active' : '') + '" data-html-mode="mobile" type="button">手机</button>',
        '<button class="btn' + (state.htmlMode === 'source' ? ' active' : '') + '" data-html-mode="source" type="button">源码</button>'
      );
    }
    btns.push(
      '<button class="btn primary" data-open-sys="1" type="button">系统打开</button>',
      '<button class="btn" data-reveal-finder="1" type="button">Finder 定位</button>',
      '<button class="btn" data-copy-path="1" type="button">复制路径</button>'
    );
    if (item.kind === 'markdown' && state.activeText) {
      btns.push('<button class="btn" data-copy-text="1" type="button">复制全文</button>');
    }
    if (hasPerm('items:write')) {
      btns.push('<button class="btn" data-create-item="1" type="button">转成事项</button>');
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

  function mountCachedPreview(item, cached) {
    state.activeText = cached.text || '';
    state.activeHtml = cached.html || '';
    renderToolbar(item);

    if (cached.tooLarge || cached.externalOnly) {
      el.stageBody.innerHTML =
        '<div class="empty"><h3>建议用系统应用查看</h3><p>' +
        (cached.tooLarge ? '该文件体积较大（' + esc(fmtSize(item.size)) + '），直接用系统播放器/预览查看更流畅。' : '该类型文件适合用系统默认应用打开。') +
        '</p><div style="margin-top:12px;"><button class="btn primary" data-open-sys="1" type="button">立即系统打开</button></div></div>';
      return;
    }

    if (cached.kind === 'video' && cached.blobUrl) {
      el.stageBody.innerHTML = '';
      const v = document.createElement('video');
      v.className = 'preview-video';
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      v.src = cached.blobUrl;
      el.stageBody.appendChild(v);
      if (cached.optimized) {
        const note = document.createElement('div');
        note.className = 'stage-note';
        note.textContent = '已自动转为 H.264 720p 流畅快览 · 点上方「系统打开」看原始画质';
        el.stageBody.appendChild(note);
      }
      return;
    }

    if (cached.kind === 'image' && cached.blobUrl) {
      el.stageBody.innerHTML = '';
      const img = document.createElement('img');
      img.className = 'preview-img';
      img.src = cached.blobUrl;
      img.onclick = () => { state.zoomed = !state.zoomed; img.classList.toggle('zoomed', state.zoomed); };
      el.stageBody.appendChild(img);
      if (cached.optimized) {
        const note = document.createElement('div');
        note.className = 'stage-note';
        note.textContent = '1800px 高清快览 · 点击图片缩放，或点「系统打开」查看原图';
        el.stageBody.appendChild(note);
      }
      return;
    }

    if (cached.kind === 'html') {
      renderHtmlStage(cached.html || '');
      return;
    }

    if (cached.kind === 'markdown') {
      el.stageBody.innerHTML = '<article class="md-view">' + renderMd(cached.text || '') + '</article>';
      return;
    }
  }

  async function hydratePreparedPreview(id) {
    const item = state.items.find((i) => i.id === id);
    const meta = state.previewsReady[id];
    if (!item || !meta) return;

    if (meta.tooLarge || meta.externalOnly) {
      const entry = { kind: meta.kind, tooLarge: Boolean(meta.tooLarge), externalOnly: Boolean(meta.externalOnly) };
      previewCache.set(id, entry);
      if (state.selectedId === id) mountCachedPreview(item, entry);
      return;
    }

    try {
      if (meta.kind === 'video' && meta.totalChunks) {
        const parts = [];
        for (let i = 0; i < meta.totalChunks; i++) {
          if (state.selectedId !== id) return;
          const f = await space.files.read('app-data/artifact-stage/media/' + id + '.c' + i + '.bin');
          const bytes = fileToBytes(f);
          if (!bytes || !bytes.length) throw new Error('视频分片读取不完整');
          parts.push(bytes);
        }
        const blob = new Blob(parts, { type: meta.mimeType || 'video/mp4' });
        const blobUrl = URL.createObjectURL(blob);
        const entry = { kind: 'video', blobUrl, optimized: Boolean(meta.optimized) };
        setPreviewCache(id, entry);
        if (state.selectedId === id) mountCachedPreview(item, entry);
        return;
      }

      if (meta.kind === 'image' && meta.filePath) {
        const f = await space.files.read(meta.filePath);
        const bytes = fileToBytes(f);
        if (!bytes || !bytes.length) throw new Error('图片读取失败');
        const blob = new Blob([bytes], { type: meta.mimeType || 'image/jpeg' });
        const blobUrl = URL.createObjectURL(blob);
        const entry = { kind: 'image', blobUrl, optimized: Boolean(meta.optimized) };
        setPreviewCache(id, entry);
        if (state.selectedId === id) mountCachedPreview(item, entry);
        return;
      }

      if (meta.kind === 'html' && meta.filePath) {
        const f = await space.files.read(meta.filePath);
        const entry = { kind: 'html', html: fileToText(f) };
        setPreviewCache(id, entry);
        if (state.selectedId === id) mountCachedPreview(item, entry);
        return;
      }

      if (meta.kind === 'markdown' && meta.filePath) {
        const f = await space.files.read(meta.filePath);
        const entry = { kind: 'markdown', text: fileToText(f) };
        setPreviewCache(id, entry);
        if (state.selectedId === id) mountCachedPreview(item, entry);
        return;
      }
    } catch (err) {
      if (state.selectedId === id) {
        el.stageBody.innerHTML = '<div class="empty"><h3>预览读取失败</h3><p>' + esc(err?.message || '') + '</p></div>';
      }
    }
  }

  function setPreviewCache(id, entry) {
    if (previewCache.size >= 10 && !previewCache.has(id)) {
      const oldestKey = previewCache.keys().next().value;
      const old = previewCache.get(oldestKey);
      if (old?.blobUrl) URL.revokeObjectURL(old.blobUrl);
      previewCache.delete(oldestKey);
    }
    previewCache.set(id, entry);
  }

  async function selectItem(id, openOverlay) {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    state.selectedId = id;
    state.zoomed = false;
    state.activeText = '';
    state.activeHtml = '';
    if (openOverlay) el.app.classList.add('preview-open');
    renderFeed(true);
    el.stageName.textContent = item.name;
    el.stageMeta.textContent = (item.sourceLabel ? item.sourceLabel + ' · ' : '') + fmtSize(item.size);
    renderToolbar(item);

    if (previewCache.has(id)) {
      mountCachedPreview(item, previewCache.get(id));
      return;
    }

    if (state.previewsReady[id]) {
      el.stageBody.innerHTML = '<div class="empty"><p>正在加载预览流…</p></div>';
      void hydratePreparedPreview(id);
      return;
    }

    el.stageBody.innerHTML = '<div class="empty"><p>' + (item.kind === 'video' ? '正在准备视频流畅播放流…' : '正在加载预览…') + '</p></div>';
    await dispatchBridge(
      { action: 'preview', id: item.id, kind: item.kind, fullPath: item.fullPath },
      (item.kind === 'video' ? '正在拉取视频「' : '正在读取「') + item.name + '」…',
      item.id
    );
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
          space.ui?.toast?.('等待超时：请确认本地桥接服务正在运行');
        }
        return;
      }

      state.lastUpdatedAt = ts;
      if (Array.isArray(data.items)) state.items = data.items;
      if (data.counts && typeof data.counts === 'object') state.counts = data.counts;
      if (data.thumbsReady && typeof data.thumbsReady === 'object') state.thumbsReady = data.thumbsReady;
      if (data.previewsReady && typeof data.previewsReady === 'object') state.previewsReady = data.previewsReady;

      const completedAction = state.pendingAction;
      const completedItemId = state.pendingItemId;
      if (matchedReq) {
        setBusy(false);
        if (data.lastError) {
          space.ui?.toast?.('操作失败：' + data.lastError);
        } else if (data.lastNotice) {
          space.ui?.toast?.(data.lastNotice);
        } else if (!silent && completedAction === 'scan') {
          space.ui?.toast?.('已刷新 ' + state.items.length + ' 项产物');
        }
      }

      renderFeed(false);
      if (matchedReq && !data.lastError && completedAction === 'preview' && completedItemId) {
        void hydratePreparedPreview(completedItemId);
      }
      if (window.innerWidth >= 720 && !state.selectedId && state.items.length && !state.busy) {
        void selectItem(state.items[0].id, false);
      }
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (!state.visible) return;
    const delay = state.busy ? 300 : 4500;
    state.pollTimer = setTimeout(async () => {
      await pullState(false);
      schedulePoll();
    }, delay);
  }

  async function dispatchBridge(payload, busyLabel, itemId) {
    if (!hasPerm('files:write')) {
      space.ui?.toast?.('当前未授予 files:write 权限');
      return;
    }
    const reqId = 'a-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setBusy(true, busyLabel, reqId, payload.action, itemId || null);
    try {
      await space.files.write(REQ_PATH, JSON.stringify({ ...payload, reqId, at: Date.now() }));
    } catch (err) {
      setBusy(false);
      space.ui?.toast?.('写入指令失败：' + (err?.message || ''));
    }
  }

  function handleToolbarAction(target) {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item) return;

    const modeBtn = target.closest('[data-html-mode]');
    if (modeBtn) {
      state.htmlMode = modeBtn.getAttribute('data-html-mode') || 'desktop';
      renderToolbar(item);
      if (state.activeHtml) renderHtmlStage(state.activeHtml);
      return;
    }
    if (target.closest('[data-open-sys]')) {
      void dispatchBridge({ action: 'open_system', id: item.id, fullPath: item.fullPath }, '正在用系统应用打开…');
      return;
    }
    if (target.closest('[data-reveal-finder]')) {
      void dispatchBridge({ action: 'reveal_finder', id: item.id, fullPath: item.fullPath }, '正在 Finder 中定位…');
      return;
    }
    if (target.closest('[data-copy-path]')) {
      void navigator.clipboard?.writeText(item.fullPath || item.relPath || '').catch(() => {});
      space.ui?.toast?.('已复制文件路径');
      return;
    }
    if (target.closest('[data-copy-text]')) {
      if (state.activeText) {
        void navigator.clipboard?.writeText(state.activeText).catch(() => {});
        space.ui?.toast?.('已复制全文');
      }
      return;
    }
    if (target.closest('[data-create-item]')) {
      if (!hasPerm('items:write')) return;
      void space.items
        .create({
          title: '处理产物：' + item.name,
          body: '产物路径：`' + (item.fullPath || item.relPath) + '`\n来源：' + (item.sourceLabel || '本机产物'),
          labels: ['artifact'],
          idempotencyKey: 'artifact-' + item.id + '-' + Date.now(),
        })
        .then((res) => space.ui?.toast?.('已创建事项 ' + (res?.key || '')))
        .catch((err) => space.ui?.toast?.('创建事项失败：' + (err?.message || '')));
    }
  }

  el.searchInput.addEventListener('input', () => { state.query = el.searchInput.value; renderFeed(true); });
  el.expandBtn.addEventListener('click', () => space.ui?.expand?.());
  el.cancelBusyBtn.addEventListener('click', () => setBusy(false));
  el.refreshBtn.addEventListener('click', () => {
    void dispatchBridge({ action: 'scan' }, '正在重新扫描全部视频、图片与对话产物…');
  });
  el.backBtn.addEventListener('click', () => el.app.classList.remove('preview-open'));
  el.filterRow.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    state.kind = b.getAttribute('data-kind') || 'all';
    renderFeed(true);
  });
  el.feed.addEventListener('click', (e) => {
    const c = e.target.closest('.card');
    if (!c) return;
    void selectItem(c.getAttribute('data-id'), true);
  });
  el.stageToolbar.addEventListener('click', (e) => handleToolbarAction(e.target));
  el.stageBody.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-sys]')) handleToolbarAction(e.target);
  });

  async function init() {
    state.me = await space.me().catch(() => null);
    space.ui?.onCommand?.((cmd) => { if (cmd?.id === 'expand-stage') space.ui?.expand?.(); });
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
    renderFeed(true);
    if (!state.items.length && hasPerm('files:write')) {
      void dispatchBridge({ action: 'scan' }, '正在扫描本机与对话产物…');
    }
    schedulePoll();
  }

  void init();
})();
