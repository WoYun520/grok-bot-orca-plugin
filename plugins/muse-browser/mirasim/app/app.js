(() => {
  const space = window.space;
  const STATE_PATH = 'app-data/muse-browser/state.json';
  const REQ_PATH = 'request.json'; // space.files.write auto-scopes to app-data/muse-browser/

  const state = {
    me: null,
    tab: 'chats',
    query: '',
    connected: false,
    bridgeReady: false,
    activeEngine: 'none',
    sessions: [],
    messagesBySession: {},
    mediaReady: {},
    selectedSession: null,
    lastFile: null,
    lastReply: '',
    lastUpdatedAt: 0,
    pendingReqId: null,
    pendingAction: null,
    pendingMediaKey: null,
    busy: false,
    busySince: 0,
    visible: true,
    pollTimer: null,
    lastDetailSig: '',
  };

  const mediaItemLookup = new Map(); // mediaKey -> { sessionId, isPrimary, msgId, item }
  const posterUrlCache = new Map(); // posterPath -> dataUrl
  const posterLoading = new Set();
  const activeBlobUrls = new Map(); // mediaKey -> blobUrl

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
    fileModal: document.getElementById('fileModal'),
    fileModalTitle: document.getElementById('fileModalTitle'),
    fileModalCopy: document.getElementById('fileModalCopy'),
    fileModalClose: document.getElementById('fileModalClose'),
    fileModalBody: document.getElementById('fileModalBody'),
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

  function fmtSize(n) {
    const b = Number(n || 0);
    if (!b) return '';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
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

  async function assembleMediaBlobUrl(hash, totalChunks, mimeType) {
    const parts = [];
    for (let i = 0; i < totalChunks; i++) {
      const f = await space.files.read('app-data/muse-browser/media/' + hash + '.c' + i + '.bin');
      const bytes = fileToBytes(f);
      if (!bytes || !bytes.length) throw new Error('媒体分片读取不完整');
      parts.push(bytes);
    }
    const blob = new Blob(parts, { type: mimeType || 'video/mp4' });
    return URL.createObjectURL(blob);
  }

  function setTab(next) {
    state.tab = next;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === next));
    el.chatsPane.classList.toggle('hidden', next !== 'chats');
    el.detailPane.classList.toggle('hidden', next !== 'detail');
  }

  function setBusy(busy, label, reqId, action, mediaKey) {
    state.busy = busy;
    if (busy) {
      state.busySince = Date.now();
      state.pendingReqId = reqId || null;
      state.pendingAction = action || null;
      state.pendingMediaKey = mediaKey || null;
    } else {
      state.pendingReqId = null;
      state.pendingAction = null;
      state.pendingMediaKey = null;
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

  function renderMessageText(raw) {
    const text = String(raw || '');
    if (!text) return '';
    // Turn markdown [label](sandbox://workspace/...) into clickable pills
    const re = /\[([^\]]+)\]\((sandbox:\/\/[^\s)]+)\)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      const label = m[1];
      const spath = m[2];
      const icon = /\.(mp4|mov|webm)$/i.test(spath) ? '🎬' : /\.(png|jpe?g|webp|gif)$/i.test(spath) ? '🖼' : '📄';
      out += '<button class="sandbox-pill" type="button" data-sandbox-path="' + esc(spath) + '" data-sandbox-label="' + esc(label) + '">' + icon + ' ' + esc(label) + '</button>';
      last = m.index + m[0].length;
    }
    if (last < text.length) out += esc(text.slice(last));
    return out;
  }

  function renderMediaCardHtml(item) {
    const mk = item.mediaKey;
    const isVideo = item.kind !== 'image';
    const ready = state.mediaReady[mk];
    const posterUrl = ready?.posterPath ? posterUrlCache.get(ready.posterPath) : null;
    const blobUrl = activeBlobUrls.get(mk);

    let stageInner = '';
    if (blobUrl) {
      stageInner = isVideo
        ? '<video controls playsinline src="' + esc(blobUrl) + '"></video>'
        : '<img class="full" src="' + esc(blobUrl) + '" alt="' + esc(item.label || '') + '" />';
    } else {
      stageInner =
        (posterUrl ? '<img class="poster" src="' + esc(posterUrl) + '" alt="" />' : '') +
        '<div class="play-overlay">' +
        '<div class="play-circle">' + (isVideo ? '▶' : '🔍') + '</div>' +
        '<span class="play-label">' + (isVideo ? '点击在面板播放' : '点击查看高清原图') + '</span>' +
        '</div>';
    }

    const sub = (isVideo ? '视频' : '图片') + (item.size ? ' · ' + fmtSize(item.size) : '');
    return (
      '<div class="media-card" data-media-card="' + esc(mk) + '">' +
      '<div class="media-stage" data-play-media="' + esc(mk) + '">' + stageInner + '</div>' +
      '<div class="media-foot">' +
      '<div class="media-meta"><div class="media-title">' + esc(item.label || (isVideo ? 'Muse 视频' : 'Muse 图片')) + '</div><div class="media-sub">' + esc(sub) + '</div></div>' +
      '<div class="row">' +
      '<button class="btn mini" data-open-media="' + esc(mk) + '" type="button">系统打开</button>' +
      '<button class="btn mini" data-save-media="' + esc(mk) + '" type="button">存本地</button>' +
      '</div></div></div>'
    );
  }

  async function hydratePosters() {
    const cards = el.detailBody.querySelectorAll('[data-media-card]');
    for (const card of cards) {
      const mk = card.getAttribute('data-media-card');
      if (!mk || activeBlobUrls.has(mk)) continue;
      const ready = state.mediaReady[mk];
      const posterPath = ready?.posterPath;
      if (!posterPath) continue;
      if (posterUrlCache.has(posterPath)) {
        const stage = card.querySelector('.media-stage');
        if (stage && !stage.querySelector('img.poster') && !stage.querySelector('video')) {
          const img = document.createElement('img');
          img.className = 'poster';
          img.src = posterUrlCache.get(posterPath);
          stage.insertBefore(img, stage.firstChild);
        }
        continue;
      }
      if (posterLoading.has(posterPath)) continue;
      posterLoading.add(posterPath);
      try {
        const f = await space.files.read(posterPath);
        if (f?.base64) {
          const dataUrl = 'data:image/jpeg;base64,' + f.base64;
          posterUrlCache.set(posterPath, dataUrl);
          const stage = card.querySelector('.media-stage');
          if (stage && !stage.querySelector('img.poster') && !stage.querySelector('video')) {
            const img = document.createElement('img');
            img.className = 'poster';
            img.src = dataUrl;
            stage.insertBefore(img, stage.firstChild);
          }
        }
      } catch {} finally {
        posterLoading.delete(posterPath);
      }
    }
  }

  async function mountPreparedMedia(mediaKey) {
    const ready = state.mediaReady[mediaKey];
    const info = mediaItemLookup.get(mediaKey);
    if (!ready || !ready.hash || !ready.totalChunks) return;
    try {
      const url = await assembleMediaBlobUrl(ready.hash, ready.totalChunks, ready.mimeType);
      const old = activeBlobUrls.get(mediaKey);
      if (old) URL.revokeObjectURL(old);
      activeBlobUrls.set(mediaKey, url);

      const card = el.detailBody.querySelector('[data-media-card="' + CSS.escape(mediaKey) + '"]');
      const stage = card ? card.querySelector('.media-stage') : null;
      if (!stage) return;
      const isVideo = (info?.item?.kind || ready.kind) !== 'image';
      stage.innerHTML = isVideo
        ? '<video controls autoplay playsinline src="' + esc(url) + '"></video>'
        : '<img class="full" src="' + esc(url) + '" alt="" />';
    } catch (err) {
      space.ui?.toast?.('加载播放流失败：' + (err?.message || ''));
    }
  }

  async function openFilePreviewModal(fileObj) {
    if (!fileObj) return;
    el.fileModalTitle.textContent = fileObj.name || '文件预览';
    el.fileModalCopy.style.display = fileObj.text ? 'inline-block' : 'none';
    el.fileModalBody.innerHTML = '<div class="empty">正在渲染预览…</div>';
    el.fileModal.classList.remove('hidden');

    if (fileObj.kind === 'text' && typeof fileObj.text === 'string') {
      el.fileModalBody.innerHTML = '<div class="md-pre">' + esc(fileObj.text) + '</div>';
      return;
    }
    if (fileObj.kind === 'image' && fileObj.previewPath) {
      try {
        const f = await space.files.read(fileObj.previewPath);
        if (f?.base64) {
          el.fileModalBody.innerHTML =
            '<img src="data:image/jpeg;base64,' + esc(f.base64) + '" alt="" />' +
            '<div class="sub" style="margin-top:8px;">原图已保存到：' + esc(fileObj.savedPath || '') + '</div>';
          return;
        }
      } catch {}
    }
    if (fileObj.kind === 'video' && fileObj.hash && fileObj.totalChunks) {
      try {
        const url = await assembleMediaBlobUrl(fileObj.hash, fileObj.totalChunks, fileObj.mimeType || 'video/mp4');
        el.fileModalBody.innerHTML =
          '<video controls autoplay playsinline src="' + esc(url) + '"></video>' +
          '<div class="sub" style="margin-top:8px;">原视频已保存到：' + esc(fileObj.savedPath || '') + '</div>';
        return;
      } catch {}
    }
    el.fileModalBody.innerHTML = '<div class="empty">文件已同步到本地：<br/>' + esc(fileObj.savedPath || '') + '</div>';
  }

  function renderDetail(force) {
    const sel = state.selectedSession;
    const msgs = getActiveMessages();
    el.detailTitle.textContent = sel ? sel.title : '尚未选择对话';
    el.targetHint.textContent = '发送目标：' + (sel ? sel.title : 'Main chat（主对话）');
    el.reloadChatBtn.style.display = sel ? 'inline-block' : 'none';
    const plain = getActivePlainText();
    el.copyDetailBtn.style.display = plain ? 'inline-block' : 'none';
    el.toItemBtn.style.display = plain && hasPerm('items:write') ? 'inline-block' : 'none';

    // Register lookup for all media items in current session
    for (const m of msgs) {
      if (!Array.isArray(m.media)) continue;
      for (const item of m.media) {
        if (item?.mediaKey) {
          mediaItemLookup.set(item.mediaKey, {
            sessionId: sel?.sessionId || '',
            isPrimary: Boolean(sel?.isPrimary),
            msgId: m.id,
            item,
          });
        }
      }
    }

    const sig = (sel?.sessionId || '') + '::' + msgs.length + '::' + (msgs.length ? msgs[msgs.length - 1].id + ':' + (msgs[msgs.length - 1].content || '').length : '') + '::' + (state.lastReply || '').length;
    if (!force && sig === state.lastDetailSig && msgs.length > 0) {
      void hydratePosters();
      return;
    }
    state.lastDetailSig = sig;

    if (msgs.length) {
      el.detailBody.innerHTML = msgs
        .map((m) => {
          const mediaHtml = Array.isArray(m.media) && m.media.length
            ? '<div class="media-list">' + m.media.map(renderMediaCardHtml).join('') + '</div>'
            : '';
          const textHtml = renderMessageText(m.content || '');
          if (!textHtml && !mediaHtml) return '';
          return (
            '<div class="msg ' + (m.role === 'user' ? 'user' : 'assistant') + '">' +
            '<div class="msg-role">' + (m.role === 'user' ? '我' : 'Muse') + (m.createdAt ? ' · ' + esc(fmtTime(m.createdAt)) : '') + '</div>' +
            (textHtml ? '<div>' + textHtml + '</div>' : '') +
            mediaHtml +
            '</div>'
          );
        })
        .join('');
      el.detailBody.scrollTop = el.detailBody.scrollHeight;
      void hydratePosters();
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
      const data = JSON.parse(fileToText(file) || '{}');
      const ts = Number(data?.updatedAt || 0);
      const matchedReq = Boolean(state.pendingReqId && data?.lastReqId === state.pendingReqId);

      if (!ts || (ts === state.lastUpdatedAt && !matchedReq)) {
        if (state.busy && Date.now() - state.busySince > 90000) {
          setBusy(false);
          space.ui?.toast?.('等待超时：请确认本机本地桥接服务正在运行');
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
      if (data.mediaReady && typeof data.mediaReady === 'object') {
        state.mediaReady = data.mediaReady;
      }
      if (typeof data.lastReply === 'string') state.lastReply = data.lastReply;
      if (data.lastFile) state.lastFile = data.lastFile;
      if (!state.selectedSession && data.activeSessionId && state.sessions.length) {
        state.selectedSession = state.sessions.find((s) => s.sessionId === data.activeSessionId) || null;
      }

      const completedAction = state.pendingAction;
      const completedMediaKey = state.pendingMediaKey;
      if (matchedReq) {
        setBusy(false);
        if (data.lastError) {
          space.ui?.toast?.('同步出错：' + data.lastError);
        } else if (data.lastNotice) {
          space.ui?.toast?.(data.lastNotice);
        } else if (!silent && completedAction !== 'prepare_media') {
          space.ui?.toast?.('已同步最新内容');
        }
      }

      renderChats();
      renderDetail(false);

      if (matchedReq && !data.lastError) {
        if (completedAction === 'prepare_media' && completedMediaKey) {
          void mountPreparedMedia(completedMediaKey);
        } else if (completedAction === 'read_file' && data.lastFile) {
          void openFilePreviewModal(data.lastFile);
        }
      }
    } catch {}
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (!state.visible) return;
    const delay = state.busy ? 300 : 3500;
    state.pollTimer = setTimeout(async () => {
      await pullState(false);
      schedulePoll();
    }, delay);
  }

  async function dispatchBridge(payload, busyLabel, mediaKey) {
    if (!hasPerm('files:write')) {
      space.ui?.toast?.('当前未授予 files:write 权限');
      return;
    }
    const reqId = 'r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setBusy(true, busyLabel, reqId, payload.action, mediaKey || null);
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
  el.fileModalClose.addEventListener('click', () => el.fileModal.classList.add('hidden'));
  el.fileModal.addEventListener('click', (e) => { if (e.target === el.fileModal) el.fileModal.classList.add('hidden'); });
  el.fileModalCopy.addEventListener('click', async () => {
    if (state.lastFile?.text) {
      await navigator.clipboard?.writeText(state.lastFile.text).catch(() => {});
      space.ui?.toast?.('已复制全文');
    }
  });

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
    renderDetail(true);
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

  el.detailBody.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-open-media]');
    if (openBtn) {
      const mk = openBtn.getAttribute('data-open-media');
      const info = mediaItemLookup.get(mk);
      if (!info || state.busy) return;
      const it = info.item;
      void dispatchBridge(
        { action: 'open_media', sessionId: info.sessionId, isPrimary: info.isPrimary, msgId: info.msgId, mediaKey: mk, kind: it.kind, label: it.label, mimeType: it.mimeType, blobUrl: it.blobUrl, sandboxPath: it.path },
        '正在系统播放器打开「' + (it.label || '视频') + '」…'
      );
      return;
    }

    const saveBtn = e.target.closest('[data-save-media]');
    if (saveBtn) {
      const mk = saveBtn.getAttribute('data-save-media');
      const info = mediaItemLookup.get(mk);
      if (!info || state.busy) return;
      const it = info.item;
      void dispatchBridge(
        { action: 'save_media', sessionId: info.sessionId, isPrimary: info.isPrimary, msgId: info.msgId, mediaKey: mk, kind: it.kind, label: it.label, mimeType: it.mimeType, blobUrl: it.blobUrl, sandboxPath: it.path },
        '正在保存「' + (it.label || '文件') + '」到本地…'
      );
      return;
    }

    const playStage = e.target.closest('[data-play-media]');
    if (playStage) {
      const mk = playStage.getAttribute('data-play-media');
      if (!mk || activeBlobUrls.has(mk)) return;
      const ready = state.mediaReady[mk];
      if (ready && ready.hash && ready.totalChunks) {
        void mountPreparedMedia(mk);
        return;
      }
      const info = mediaItemLookup.get(mk);
      if (!info || state.busy) return;
      const it = info.item;
      void dispatchBridge(
        { action: 'prepare_media', sessionId: info.sessionId, isPrimary: info.isPrimary, msgId: info.msgId, mediaKey: mk, kind: it.kind, label: it.label, mimeType: it.mimeType, blobUrl: it.blobUrl, sandboxPath: it.path },
        '正在拉取「' + (it.label || '视频') + '」并在面板播放…',
        mk
      );
      return;
    }

    const pill = e.target.closest('[data-sandbox-path]');
    if (pill) {
      const spath = pill.getAttribute('data-sandbox-path');
      const slabel = pill.getAttribute('data-sandbox-label') || '云端文件';
      if (!spath || state.busy) return;
      void dispatchBridge({ action: 'read_file', sandboxPath: spath }, '正在拉取「' + slabel + '」…');
    }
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
    renderDetail(true);
    schedulePoll();
  }

  void init();
})();
