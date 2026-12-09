(() => {
  'use strict';

  const space = window.space;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  const state = {
    me: null,
    demoMode: !space,
    configured: false,
    connected: false,
    accountLabel: '',
    mode: 'chat', // 'chat' | 'multi'
    bots: [],
    filteredBots: [],
    activeBotId: '',
    searchQuery: '',
    historyByBot: new Map(), // botId -> { turns, oldestSeq, hasMore, isRunning, isComposing, loaded }
    multiSelected: [],
    multiResults: new Map(), // botId -> { status, reply, isRunning, error }
    quickPrompts: {}, // botId | '_global' -> [{ id, label, prompt }]
    attachedItems: [], // [{ key, title, body, status }]
    cachedSpaceItems: null,
    inspectorKind: '', // '' | 'files' | 'skills'
    pollTimer: null,
    lastSentAt: 0,
    lastSentBotId: '',
    multiSentAt: 0,
    isVisible: true,
    rosterLoaded: false,
  };

  const can = (permission) =>
    !!state.me && state.me.canWrite && Array.isArray(state.me.permissions) && state.me.permissions.indexOf(permission) >= 0;
  const hasPerm = (permission) =>
    !!state.me && Array.isArray(state.me.permissions) && state.me.permissions.indexOf(permission) >= 0;

  function why(e) {
    if (!e) return '出错了，请稍后再试';
    if (!e.code) return e.message || '出错了，请稍后再试';
    if (e.code === 'not_granted') {
      return '应用未获得权限' + (e.permission ? '（' + e.permission + '）' : '') + '，需要管理员批准后才能使用。';
    }
    if (e.code === 'viewer_read_only') return '观察成员只能查看，不能执行写入操作。';
    if (e.code === 'needs_gesture') return '请直接点击按钮发起操作。';
    if (e.code === 'function_timeout') return '云端响应超时，请稍后刷新查看。';
    if (e.code === 'net_not_allowed') return '外网域名未在清单中放行，需要管理员批准。';
    return (e.message || e.code) + '（' + e.code + '）';
  }

  function avatarColorIndex(str) {
    let h = 0;
    const s = String(str || 'g');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (Math.abs(h) % 6) + 1;
  }

  function avatarChar(name) {
    const t = String(name || 'G').trim();
    return t ? t.slice(0, 1).toUpperCase() : 'G';
  }

  function formatTime(ms) {
    if (!ms) return '';
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return '';
    const two = (n) => (n < 10 ? '0' : '') + n;
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return two(d.getHours()) + ':' + two(d.getMinutes());
    return two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
  }

  function formatBytes(raw) {
    const n = Number(raw || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function toast(text) {
    if (space && space.ui && typeof space.ui.toast === 'function') {
      space.ui.toast(text);
    } else {
      setSendHint(text, false);
    }
  }

  function setSendHint(text, isError) {
    const h = $('sendStatusHint');
    h.textContent = text || '';
    h.className = isError ? 'input-hint error' : 'input-hint';
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => fallbackCopy(text)
      );
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  // 安全 Markdown 渲染器（纯 DOM 构建，零 innerHTML）
  function renderInline(parent, text) {
    const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith('`') && tok.endsWith('`')) {
        parent.append(el('code', '', tok.slice(1, -1)));
      } else if (tok.startsWith('**') && tok.endsWith('**')) {
        parent.append(el('strong', '', tok.slice(2, -2)));
      } else if (tok.startsWith('[')) {
        const lm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(tok);
        if (lm) {
          const a = el('a', '', lm[1]);
          a.href = lm[2];
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          if (space && space.ui && typeof space.ui.openExternal === 'function') {
            a.onclick = (ev) => {
              ev.preventDefault();
              space.ui.openExternal(lm[2]);
            };
          }
          parent.append(a);
        } else {
          parent.append(document.createTextNode(tok));
        }
      }
      last = m.index + tok.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function renderMarkdown(text) {
    const root = el('div', 'md');
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        i++;
        const pre = el('pre');
        pre.append(el('code', '', codeLines.join('\n')));
        root.append(pre);
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        const h = el('h3');
        renderInline(h, line.replace(/^#{1,4}\s+/, ''));
        root.append(h);
        i++;
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = el('ul');
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = el('li');
          renderInline(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.append(li);
          i++;
        }
        root.append(ul);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = el('ol');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = el('li');
          renderInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.append(li);
          i++;
        }
        root.append(ol);
        continue;
      }
      if (!line.trim()) {
        i++;
        continue;
      }
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].trim().startsWith('```') &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      const p = el('p');
      paraLines.forEach((pl, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        renderInline(p, pl);
      });
      root.append(p);
    }
    return root;
  }

  function showSetupBanner(reason) {
    const b = $('banner');
    b.hidden = false;
    b.className = 'banner';
    b.replaceChildren();
    b.append(el('div', 'banner-title', reason || '尚未配置云端 Grok Bot 密钥（GROK_BOT_ACCESS_TOKEN）'));
    b.append(
      el(
        'div',
        '',
        '在「管理应用 › 密钥」填入 GROK_BOT_ACCESS_TOKEN，或在仓库目录运行浏览器一键登录（自动写入密钥与 MCP 凭证，不经过聊天与代码文件）：'
      )
    );
    const cmd = 'node mirasim/login.mjs';
    b.append(el('code', 'banner-code', cmd));
    const orcaHint = el('div', '', '若本机已登录过 Orca 插件，也可直接复用已有凭证：node mirasim/login.mjs --import-existing');
    b.append(orcaHint);
    const actions = el('div', 'banner-actions');
    const copyBtn = el('button', 'btn btn-sm', '复制终端命令');
    copyBtn.onclick = () => {
      copyText(cmd).then((ok) => toast(ok ? '已复制命令，请粘贴到本机终端运行' : '复制失败，请手动选中复制'));
    };
    const retryBtn = el('button', 'btn btn-primary btn-sm', '重新检测连接');
    retryBtn.onclick = () => bootstrapData();
    actions.append(copyBtn, retryBtn);
    b.append(actions);
  }

  function showBannerError(text, retryFn) {
    const b = $('banner');
    b.hidden = false;
    b.className = 'banner is-error';
    b.replaceChildren(el('div', '', text));
    if (retryFn) {
      const actions = el('div', 'banner-actions');
      const btn = el('button', 'btn btn-sm', '重试');
      btn.onclick = retryFn;
      actions.append(btn);
      b.append(actions);
    }
  }

  function hideBanner() {
    $('banner').hidden = true;
    $('banner').replaceChildren();
  }

  function setConnState(ok, text) {
    $('connDot').className = 'conn-dot ' + (ok ? 'ok' : 'err');
    $('connText').textContent = text;
  }

  function getActiveBot() {
    return state.bots.find((b) => b.id === state.activeBotId) || null;
  }

  function updateHeader() {
    const bot = getActiveBot();
    if (!bot) {
      $('activeAvatar').textContent = 'G';
      $('activeAvatar').dataset.color = '1';
      $('activeBotName').textContent = state.bots.length ? '选择云端 Bot' : 'Grok Bot';
      $('activeBotSub').textContent = state.connected ? state.bots.length + ' 个云端 Bot' : state.accountLabel || '未连接';
      $('botDesc').textContent = '选择一个云端 Bot 查看完整云端历史并对话';
      $('liveStatusPill').hidden = true;
      return;
    }
    $('activeAvatar').textContent = avatarChar(bot.name);
    $('activeAvatar').dataset.color = String(avatarColorIndex(bot.id));
    $('activeBotName').textContent = bot.name;
    const hist = state.historyByBot.get(bot.id);
    const running = !!(bot.isRunning || (hist && (hist.isRunning || hist.isComposing)));
    $('activeBotSub').textContent = running ? '云端思考中…' : bot.title || bot.id;
    $('botDesc').textContent = bot.description || bot.title || '云端直连 · 同步全端历史';
    $('liveStatusPill').hidden = !running;
  }

  function renderRoster() {
    const list = $('rosterList');
    const q = state.searchQuery.trim().toLowerCase();
    state.filteredBots = q
      ? state.bots.filter(
          (b) =>
            b.name.toLowerCase().includes(q) ||
            (b.title && b.title.toLowerCase().includes(q)) ||
            (b.description && b.description.toLowerCase().includes(q)) ||
            b.id.toLowerCase().includes(q)
        )
      : state.bots;

    $('rosterCount').textContent = String(state.filteredBots.length);
    list.replaceChildren();

    if (!state.rosterLoaded) {
      list.append(el('div', 'skeleton'), el('div', 'skeleton'));
      return;
    }
    if (!state.filteredBots.length) {
      list.append(el('div', 'empty', q ? '没有匹配的云端 Bot' : '还没有可用的云端 Bot'));
      return;
    }

    for (const bot of state.filteredBots) {
      const btn = el('button', 'bot-item' + (bot.id === state.activeBotId ? ' active' : ''));
      btn.type = 'button';

      const av = el('span', 'avatar-dot', avatarChar(bot.name));
      av.dataset.color = String(avatarColorIndex(bot.id));

      const main = el('div', 'bot-item-main');
      const top = el('div', 'bot-item-top');
      top.append(el('span', 'bot-item-name', bot.name));
      if (bot.isRunning) top.append(el('span', 'run-dot'));
      if (bot.unreadCount > 0) top.append(el('span', 'unread-badge', String(Math.min(99, bot.unreadCount))));

      main.append(top, el('div', 'bot-item-preview', bot.lastMessagePreview || bot.description || bot.title || '点击查看云端对话'));
      btn.append(av, main);
      btn.onclick = () => {
        selectBot(bot.id);
        toggleRoster(false);
      };
      list.append(btn);
    }

    if (space && space.ui && typeof space.ui.setBadge === 'function') {
      const totalUnread = state.bots.reduce((sum, b) => sum + (b.unreadCount || 0), 0);
      space.ui.setBadge(Math.min(99, totalUnread));
    }
  }

  function toggleRoster(force) {
    const pane = $('rosterPane');
    const next = typeof force === 'boolean' ? force : !pane.classList.contains('open');
    pane.classList.toggle('open', next);
    $('botTrigger').setAttribute('aria-expanded', next ? 'true' : 'false');
  }

  function selectBot(botId) {
    if (!botId) return;
    state.activeBotId = botId;
    state.inspectorKind = '';
    $('inspector').hidden = true;
    $('inspectFilesBtn').classList.remove('active');
    $('inspectSkillsBtn').classList.remove('active');
    if (space && space.storage) {
      space.storage.set('lastBotId', botId, { scope: 'user' }).catch(() => {});
    }
    updateHeader();
    renderRoster();
    renderQuickPrompts();
    loadBotHistory(botId, { force: false });
  }

  function makeSafeIdem(prefix, raw) {
    const cleaned = String(raw || '')
      .replace(/[^A-Za-z0-9._:-]/g, '')
      .slice(0, 56);
    return (prefix + '-' + (cleaned || Date.now())).slice(0, 80);
  }

  function renderMessages(botId) {
    const box = $('messagesInner');
    const loadWrap = $('loadMoreWrap');
    const bot = getActiveBot();
    if (!bot || bot.id !== botId) return;

    const hist = state.historyByBot.get(botId);
    if (!hist || !hist.loaded) {
      loadWrap.hidden = true;
      box.replaceChildren(el('div', 'skeleton'), el('div', 'skeleton'));
      return;
    }

    loadWrap.hidden = !hist.hasMore;
    box.replaceChildren();

    if (!hist.turns.length) {
      box.append(el('div', 'empty', '还没有云端聊天记录，发一条消息试试'));
      return;
    }

    for (const turn of hist.turns) {
      const turnEl = el('div', 'turn');
      if (turn.text) {
        const u = el('div', 'msg-user');
        u.append(document.createTextNode(turn.text));
        if (turn.createdAt) u.append(el('div', 'msg-meta', formatTime(turn.createdAt)));
        turnEl.append(u);
      }

      for (const reply of turn.replies || []) {
        const b = el('div', 'msg-bot');
        const head = el('div', 'msg-bot-head');
        head.append(el('span', 'msg-bot-author', bot.name), el('span', '', formatTime(reply.createdAt || turn.createdAt)));
        b.append(head, renderMarkdown(reply.text));

        const actions = el('div', 'msg-actions');
        const note = el('div', 'action-note');
        note.hidden = true;

        const copyBtn = el('button', 'chip-btn', '复制');
        copyBtn.onclick = () => {
          copyText(reply.text).then((ok) => {
            note.hidden = false;
            note.className = ok ? 'action-note' : 'action-note error';
            note.textContent = ok ? '已复制到剪贴板' : '复制失败';
          });
        };
        actions.append(copyBtn);

        if (can('files:write')) {
          const mdBtn = el('button', 'chip-btn', '存为 MD');
          mdBtn.onclick = () => {
            mdBtn.disabled = true;
            note.hidden = false;
            note.className = 'action-note';
            note.textContent = '正在保存…';
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const safeBot = bot.name.replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]/g, '_').slice(0, 24) || bot.id;
            const path = safeBot + '-' + stamp + '.md';
            const content =
              '# ' +
              bot.name +
              ' 云端回复\n\n- 时间：' +
              new Date(reply.createdAt || Date.now()).toLocaleString() +
              (turn.text ? '\n- 提问：' + turn.text.replace(/\n+/g, ' ') : '') +
              '\n\n---\n\n' +
              reply.text +
              '\n';
            space.files.write(path, content).then(
              (res) => {
                note.textContent = '已保存到 app-data/grok-bot/' + (res && res.path ? res.path : path);
                toast('已存为 MD');
              },
              (e) => {
                note.className = 'action-note error';
                note.textContent = why(e);
              }
            ).then(() => {
              mdBtn.disabled = false;
            });
          };
          actions.append(mdBtn);
        }

        if (can('items:write')) {
          const itemBtn = el('button', 'chip-btn', '转成事项');
          itemBtn.onclick = () => {
            itemBtn.disabled = true;
            note.hidden = false;
            note.className = 'action-note';
            note.textContent = '正在建事项…';
            const titleBase = (turn.text || reply.text).replace(/\s+/g, ' ').trim().slice(0, 72);
            const title = 'Grok Bot（' + bot.name + '）：' + (titleBase || '云端回复跟进');
            const body =
              (turn.text ? '### 提问\n\n' + turn.text + '\n\n' : '') + '### ' + bot.name + ' 回复\n\n' + reply.text;
            space.items
              .create({
                title: title.slice(0, 180),
                body: body.slice(0, 7800),
                labels: ['grok-bot'],
                idempotencyKey: makeSafeIdem('gb-item', reply.id),
              })
              .then(
                (made) => {
                  note.textContent = '已创建事项 ' + (made && made.key ? made.key : '');
                  toast('已创建事项' + (made && made.key ? ' ' + made.key : ''));
                },
                (e) => {
                  note.className = 'action-note error';
                  note.textContent = why(e);
                }
              )
              .then(() => {
                itemBtn.disabled = false;
              });
          };
          actions.append(itemBtn);
        }

        if (can('agents:run')) {
          const dispatchBtn = el('button', 'chip-btn', '派发给 Mirasim');
          const dbox = el('div', 'dispatch-box');
          dbox.hidden = true;
          const dInput = document.createElement('textarea');
          dInput.value =
            '请基于云端 Grok Bot「' +
            bot.name +
            '」的以下建议在当前工作区推进执行：\n\n' +
            reply.text.slice(0, 12000);
          const dRow = el('div', 'inline-row');
          const goBtn = el('button', 'btn btn-primary btn-sm', '启动 Mirasim 会话');
          const cancelBtn = el('button', 'btn btn-sm', '收起');
          cancelBtn.onclick = () => {
            dbox.hidden = true;
          };
          goBtn.onclick = () => {
            const p = dInput.value.trim();
            if (!p) return;
            goBtn.disabled = true;
            note.hidden = false;
            note.className = 'action-note';
            note.textContent = '正在启动 Mirasim 会话…';
            space.agents
              .run(p, { title: 'Grok Bot 派发：' + bot.name })
              .then(
                (res) => {
                  dbox.hidden = true;
                  note.replaceChildren(document.createTextNode('已派发到会话 '));
                  if (res && res.session && space.ui && typeof space.ui.openSession === 'function') {
                    const openBtn = el('button', 'chip-btn', '打开会话');
                    openBtn.onclick = () => space.ui.openSession(res.session);
                    note.append(openBtn);
                  }
                  toast('已派发给 Mirasim 会话');
                },
                (e) => {
                  note.className = 'action-note error';
                  note.textContent = why(e);
                }
              )
              .then(() => {
                goBtn.disabled = false;
              });
          };
          dRow.append(goBtn, cancelBtn);
          dbox.append(el('div', 'inline-head', '编辑派发指令后直接开启新会话'), dInput, dRow);
          dispatchBtn.onclick = () => {
            dbox.hidden = !dbox.hidden;
          };
          actions.append(dispatchBtn);
          b.append(actions, dbox, note);
        } else {
          b.append(actions, note);
        }

        turnEl.append(b);
      }

      box.append(turnEl);
    }
  }

  function scrollMessagesBottom() {
    const m = $('messages');
    m.scrollTop = m.scrollHeight;
  }

  function countReplies(turns) {
    let total = 0;
    for (const t of Array.isArray(turns) ? turns : []) {
      if (t && Array.isArray(t.replies)) total += t.replies.length;
    }
    return total;
  }

  function loadBotHistory(botId, opts) {
    const options = opts || {};
    const bot = state.bots.find((b) => b.id === botId);
    if (!bot) return Promise.resolve();

    if (state.demoMode) {
      renderMessages(botId);
      scrollMessagesBottom();
      return Promise.resolve();
    }

    const prev = state.historyByBot.get(botId);
    if (!prev || !prev.loaded) {
      state.historyByBot.set(botId, { turns: [], oldestSeq: null, hasMore: false, isRunning: bot.isRunning, isComposing: false, loaded: false });
      renderMessages(botId);
    }

    const args = { botId, sessionId: bot.sessionId || '', limit: 60 };
    if (options.beforeSeq) args.beforeSeq = options.beforeSeq;

    return space.fn('getHistory', args).then(
      (res) => {
        const existing = state.historyByBot.get(botId);
        const incoming = Array.isArray(res.turns) ? res.turns : [];
        let turns = incoming;
        let oldestSeq = res.oldestSeq || null;
        let hasMore = !!res.hasMore;
        let lastUpdatedSeq = res.lastUpdatedSeq || '';
        let nextRunning = !!res.isRunning;
        let nextComposing = !!res.isComposing;

        const prevReplyCount = countReplies(existing ? existing.turns : []);

        if (options.beforeSeq && existing && existing.turns.length) {
          // Prepend older page while keeping latest tail status & lastUpdatedSeq intact
          const seen = new Set(incoming.map((t) => t.id));
          turns = incoming.concat(existing.turns.filter((t) => !seen.has(t.id)));
          oldestSeq = res.oldestSeq || existing.oldestSeq || null;
          lastUpdatedSeq = existing.lastUpdatedSeq || lastUpdatedSeq;
          nextRunning = !!existing.isRunning;
          nextComposing = !!existing.isComposing;
        } else if (!options.beforeSeq && existing && existing.turns.length && incoming.length) {
          // Preserve older pages already loaded via "加载更早记录" when polling the latest tail
          const oldestIncomingTs = incoming.reduce((min, t) => Math.min(min, Number(t.createdAt) || Infinity), Infinity);
          const incomingIds = new Set(incoming.map((t) => t.id));
          const olderLoaded = existing.turns.filter(
            (t) => !incomingIds.has(t.id) && (Number(t.createdAt) || 0) < oldestIncomingTs
          );
          if (olderLoaded.length) {
            turns = olderLoaded.concat(incoming);
            oldestSeq = existing.oldestSeq || oldestSeq;
            hasMore = !!existing.hasMore;
          }
        }

        const nextReplyCount = countReplies(turns);
        const gotNewReply = !options.beforeSeq && nextReplyCount > prevReplyCount;
        // Clear stale thinking indicator when a fresh reply just arrived for the active send
        if (gotNewReply && !res.isComposing) {
          nextRunning = false;
          nextComposing = false;
        }

        const hadTurns = existing ? existing.turns.length : 0;
        const prevUpdated = existing ? existing.lastUpdatedSeq : '';
        state.historyByBot.set(botId, {
          turns,
          oldestSeq,
          lastUpdatedSeq,
          hasMore,
          isRunning: nextRunning,
          isComposing: nextComposing,
          loaded: true,
        });
        bot.isRunning = nextRunning;
        if (state.activeBotId === botId) {
          if (gotNewReply && state.lastSentBotId === botId) {
            setSendHint('', false);
            state.lastSentBotId = '';
          }
          const msgBox = $('messages');
          const prevScrollHeight = msgBox ? msgBox.scrollHeight : 0;
          updateHeader();
          renderRoster();
          renderMessages(botId);
          if (options.beforeSeq && msgBox) {
            msgBox.scrollTop = Math.max(0, msgBox.scrollHeight - prevScrollHeight);
          } else if (!options.beforeSeq && (!hadTurns || prevUpdated !== lastUpdatedSeq || gotNewReply)) {
            scrollMessagesBottom();
          }
        }
        schedulePoll();
      },
      (e) => {
        if (state.activeBotId === botId && !options.silent) {
          const box = $('messagesInner');
          const err = el('div', 'err-box', why(e) + ' ');
          const retry = el('button', 'btn btn-sm', '重试');
          retry.onclick = () => loadBotHistory(botId, { force: true });
          err.append(retry);
          box.replaceChildren(err);
        }
      }
    );
  }

  function openInspector(kind) {
    const bot = getActiveBot();
    if (!bot) return;
    if (state.inspectorKind === kind && !$('inspector').hidden) {
      state.inspectorKind = '';
      $('inspector').hidden = true;
      $('inspectFilesBtn').classList.remove('active');
      $('inspectSkillsBtn').classList.remove('active');
      return;
    }
    state.inspectorKind = kind;
    $('inspector').hidden = false;
    $('inspectFilesBtn').classList.toggle('active', kind === 'files');
    $('inspectSkillsBtn').classList.toggle('active', kind === 'skills');
    $('inspectorTitle').textContent = kind === 'files' ? bot.name + ' · 云端沙盒文件' : bot.name + ' · 云端技能';
    const body = $('inspectorBody');
    body.replaceChildren(el('div', 'skeleton'));

    if (state.demoMode) {
      body.replaceChildren(el('div', 'empty', '预览模式：在 Mirasim 内可读取该 Bot 的真实云端文件与技能'));
      return;
    }

    const fnName = kind === 'files' ? 'listFiles' : 'listSkills';
    space.fn(fnName, { botId: bot.id }).then(
      (res) => {
        body.replaceChildren();
        const rows = kind === 'files' ? res.files || [] : res.skills || [];
        if (!rows.length) {
          body.append(el('div', 'empty', kind === 'files' ? '云端沙盒暂无文件' : '该 Bot 暂无云端技能'));
          return;
        }
        for (const item of rows) {
          const row = el('div', 'insp-row');
          const left = el('div');
          left.append(el('div', 'insp-name', item.name || item.path));
          if (kind === 'files' && item.path && item.path !== item.name) {
            left.append(el('div', 'insp-desc', item.path));
          } else if (kind === 'skills' && item.description) {
            left.append(el('div', 'insp-desc', item.description));
          }
          const right = el('span', 'insp-meta', kind === 'files' ? formatBytes(item.sizeBytes) : item.source || 'skill');
          row.append(left, right);
          body.append(row);
        }
      },
      (e) => {
        const p = el('div', 'err-box', why(e) + ' ');
        const btn = el('button', 'btn btn-sm', '重试');
        btn.onclick = () => {
          state.inspectorKind = '';
          openInspector(kind);
        };
        p.append(btn);
        body.replaceChildren(p);
      }
    );
  }

  // 多发模式
  function renderMultiView() {
    const picker = $('multiPicker');
    picker.replaceChildren();
    for (const bot of state.bots) {
      const selected = state.multiSelected.indexOf(bot.id) >= 0;
      const pill = el('button', 'pick-pill' + (selected ? ' selected' : ''), bot.name);
      pill.type = 'button';
      pill.onclick = () => {
        const idx = state.multiSelected.indexOf(bot.id);
        if (idx >= 0) {
          state.multiSelected.splice(idx, 1);
        } else if (state.multiSelected.length >= 6) {
          toast('最多同时勾选 6 个 Bot');
          return;
        } else {
          state.multiSelected.push(bot.id);
        }
        renderMultiView();
      };
      picker.append(pill);
    }

    $('multiSummary').textContent = state.multiSelected.length
      ? '已选 ' + state.multiSelected.length + ' / 6 个 Bot，下方输入后一次并行群发'
      : '勾选 2–6 个 Bot 并行提问，同屏对比回复';

    const grid = $('multiGrid');
    grid.replaceChildren();
    if (!state.multiSelected.length) {
      grid.append(el('div', 'empty', '先在上方勾选 2–6 个云端 Bot'));
      return;
    }

    for (const botId of state.multiSelected) {
      const bot = state.bots.find((b) => b.id === botId);
      if (!bot) continue;
      const rec = state.multiResults.get(botId) || {};
      const card = el('div', 'multi-card');
      const head = el('div', 'multi-card-head');
      const titleWrap = el('span', '', bot.name);
      const statusText = rec.error
        ? '失败'
        : rec.isRunning
          ? '思考中…'
          : rec.status === 'sent'
            ? '已发送'
            : rec.reply
              ? '已回复'
              : '待发送';
      const right = el('span', 'insp-meta', statusText);
      head.append(titleWrap, right);

      const body = el('div', 'multi-card-body');
      if (rec.error) {
        body.append(el('div', 'err-box', rec.error));
      } else if (rec.reply) {
        body.append(renderMarkdown(rec.reply));
      } else {
        body.append(el('div', 'empty', rec.status === 'sent' ? '已发送，点击「刷新对比回复」拉取最新回答' : '等待群发'));
      }

      const foot = el('div', 'msg-actions');
      const openBtn = el('button', 'chip-btn', '切到单聊');
      openBtn.onclick = () => {
        setMode('chat');
        selectBot(botId);
      };
      foot.append(openBtn);
      if (rec.reply) {
        const cpBtn = el('button', 'chip-btn', '复制');
        cpBtn.onclick = () => copyText(rec.reply).then((ok) => toast(ok ? '已复制 ' + bot.name + ' 的回复' : '复制失败'));
        foot.append(cpBtn);
      }

      card.append(head, body, foot);
      grid.append(card);
    }
  }

  function refreshMultiReplies() {
    if (!state.multiSelected.length || state.demoMode) return;
    const sinceMs = state.multiSentAt ? state.multiSentAt - 15000 : 0;
    Promise.all(
      state.multiSelected.map((botId) => {
        const bot = state.bots.find((b) => b.id === botId);
        return space.fn('getHistory', { botId, sessionId: (bot && bot.sessionId) || '', limit: 12 }).then(
          (res) => {
            const turns = Array.isArray(res.turns) ? res.turns : [];
            let latestReply = '';
            for (let i = turns.length - 1; i >= 0; i--) {
              const t = turns[i];
              const rs = t.replies || [];
              if (!rs.length) continue;
              const newestReplyTs = rs.reduce((m, r) => Math.max(m, Number(r.createdAt || t.createdAt) || 0), 0);
              if (sinceMs && newestReplyTs && newestReplyTs < sinceMs) continue;
              latestReply = rs.map((r) => r.text).join('\n\n');
              break;
            }
            const stillRunning = latestReply ? false : !!(res.isRunning || res.isComposing);
            state.multiResults.set(botId, {
              status: latestReply ? 'done' : 'sent',
              reply: latestReply,
              isRunning: stillRunning,
              error: null,
            });
          },
          (e) => {
            state.multiResults.set(botId, { status: 'error', reply: '', isRunning: false, error: why(e) });
          }
        );
      })
    ).then(() => {
      const allDone = state.multiSelected.every((id) => {
        const r = state.multiResults.get(id);
        return r && (r.status === 'done' || r.status === 'error');
      });
      if (allDone && state.mode === 'multi') setSendHint('', false);
      renderMultiView();
    });
  }

  function setMode(mode) {
    state.mode = mode === 'multi' ? 'multi' : 'chat';
    $('modeChatBtn').classList.toggle('active', state.mode === 'chat');
    $('modeChatBtn').setAttribute('aria-selected', state.mode === 'chat' ? 'true' : 'false');
    $('modeMultiBtn').classList.toggle('active', state.mode === 'multi');
    $('modeMultiBtn').setAttribute('aria-selected', state.mode === 'multi' ? 'true' : 'false');
    $('chatView').hidden = state.mode !== 'chat';
    $('multiView').hidden = state.mode !== 'multi';
    $('promptInput').placeholder =
      state.mode === 'multi'
        ? '输入问题并行群发给勾选的多个云端 Bot…（⌘/Ctrl + Enter 发送）'
        : '给云端 Grok Bot 发消息…（⌘/Ctrl + Enter 发送）';
    if (state.mode === 'multi') {
      if (!state.multiSelected.length && state.bots.length) {
        state.multiSelected = state.bots.slice(0, Math.min(3, state.bots.length)).map((b) => b.id);
      }
      renderMultiView();
    }
  }

  // 快捷指令胶囊（每个 Bot 独立保存）
  function quickBucketKey() {
    return state.mode === 'multi' ? '_multi' : state.activeBotId || '_global';
  }

  function renderQuickPrompts() {
    const pills = $('quickPills');
    pills.replaceChildren();
    const list = state.quickPrompts[quickBucketKey()] || [];
    for (const item of list) {
      const wrap = el('span', 'quick-pill');
      const apply = el('button', 'quick-pill-apply', item.label);
      apply.type = 'button';
      apply.onclick = () => {
        const input = $('promptInput');
        input.value = input.value.trim() ? input.value.trim() + '\n' + item.prompt : item.prompt;
        input.focus();
      };
      const del = el('button', 'quick-pill-del', '×');
      del.type = 'button';
      del.title = '删除快捷指令';
      del.onclick = () => {
        const k = quickBucketKey();
        state.quickPrompts[k] = (state.quickPrompts[k] || []).filter((x) => x.id !== item.id);
        persistQuickPrompts();
        renderQuickPrompts();
      };
      wrap.append(apply, del);
      pills.append(wrap);
    }
  }

  function persistQuickPrompts() {
    if (!space || !space.storage) return;
    space.storage.set('quickPrompts', state.quickPrompts, { scope: 'user' }).catch(() => {});
  }

  // 📎 带空间事项资料
  function renderAttachedChips() {
    const box = $('attachedChips');
    box.replaceChildren();
    box.hidden = !state.attachedItems.length;
    for (const item of state.attachedItems) {
      const chip = el('span', 'attach-chip');
      chip.append(document.createTextNode(item.key + ' ' + item.title.slice(0, 24)));
      const rm = el('button', 'quick-pill-del', '×');
      rm.type = 'button';
      rm.onclick = () => {
        state.attachedItems = state.attachedItems.filter((x) => x.key !== item.key);
        renderAttachedChips();
      };
      chip.append(rm);
      box.append(chip);
    }
  }

  function renderContextItems(items) {
    const list = $('contextList');
    const q = $('contextSearchInput').value.trim().toLowerCase();
    const filtered = q
      ? items.filter((it) => it.title.toLowerCase().includes(q) || String(it.key || '').toLowerCase().includes(q))
      : items;
    list.replaceChildren();
    if (!filtered.length) {
      list.append(el('div', 'empty', '没有可附加的空间事项'));
      return;
    }
    for (const it of filtered) {
      const btn = el('button', 'ctx-item');
      btn.type = 'button';
      btn.append(el('span', 'ctx-item-key', it.key || ''), el('span', 'ctx-item-title', it.title || '无标题'));
      btn.onclick = () => {
        if (!state.attachedItems.some((x) => x.key === it.key)) {
          state.attachedItems.push({ key: it.key, title: it.title, status: it.status, body: it.body || '' });
          renderAttachedChips();
        }
        $('contextPanel').hidden = true;
      };
      list.append(btn);
    }
  }

  function openContextPanel() {
    const panel = $('contextPanel');
    panel.hidden = !panel.hidden;
    if (panel.hidden) return;
    if (state.cachedSpaceItems) {
      renderContextItems(state.cachedSpaceItems);
      return;
    }
    const list = $('contextList');
    list.replaceChildren(el('div', 'skeleton'));
    if (state.demoMode) {
      state.cachedSpaceItems = [
        { key: 'T-12', title: '评估云端 Grok Bot 多 Agent 协同流程', status: 'doing', body: '需要对比 3 个云端 Bot 的方案质量' },
        { key: 'T-18', title: '梳理本周版本发布清单', status: 'todo', body: '整理发布前检查项与回滚策略' },
      ];
      renderContextItems(state.cachedSpaceItems);
      return;
    }
    space.items.search({ limit: 30 }).then(
      (items) => {
        state.cachedSpaceItems = Array.isArray(items) ? items : [];
        renderContextItems(state.cachedSpaceItems);
      },
      (e) => {
        list.replaceChildren(el('div', 'err-box', why(e)));
      }
    );
  }

  function composeFinalPrompt(rawText) {
    if (!state.attachedItems.length) return rawText;
    const ctxBlock = state.attachedItems
      .map(
        (it) =>
          '[' +
          it.key +
          '] ' +
          it.title +
          (it.status ? '（' + it.status + '）' : '') +
          (it.body ? '\n' + it.body.slice(0, 1200) : '')
      )
      .join('\n\n---\n\n');
    return '【附带空间事项资料】\n' + ctxBlock + '\n\n【我的问题】\n' + rawText;
  }

  function handleSend() {
    const input = $('promptInput');
    const raw = input.value.trim();
    if (!raw) return;
    if (state.demoMode) {
      toast('请在 Mirasim 内打开此应用后发送真实消息');
      return;
    }
    if (!state.connected) {
      setSendHint('请先配置 GROK_BOT_ACCESS_TOKEN 密钥', true);
      return;
    }

    const finalPrompt = composeFinalPrompt(raw);
    const sendBtn = $('sendBtn');

    if (state.mode === 'multi') {
      if (!state.multiSelected.length) {
        setSendHint('请先勾选至少 1 个 Bot', true);
        return;
      }
      sendBtn.disabled = true;
      setSendHint('正在并行群发到 ' + state.multiSelected.length + ' 个 Bot…', false);
      space.fn('broadcast', { botIds: state.multiSelected, text: finalPrompt }).then(
        (res) => {
          input.value = '';
          state.attachedItems = [];
          renderAttachedChips();
          state.lastSentAt = Date.now();
          state.multiSentAt = state.lastSentAt;
          for (const r of res.results || []) {
            state.multiResults.set(r.botId, {
              status: r.ok ? 'sent' : 'error',
              reply: '',
              isRunning: r.ok,
              error: r.ok ? null : r.error,
            });
          }
          renderMultiView();
          setSendHint('已群发到 ' + res.sentCount + ' 个 Bot，正在等待回复…', false);
          setTimeout(refreshMultiReplies, 4500);
          schedulePoll();
        },
        (e) => {
          setSendHint(why(e), true);
        }
      ).then(() => {
        sendBtn.disabled = false;
      });
      return;
    }

    const bot = getActiveBot();
    if (!bot) {
      setSendHint('请先选择一个云端 Bot', true);
      return;
    }
    sendBtn.disabled = true;
    setSendHint('发送中…', false);
    space.fn('sendMessage', { botId: bot.id, sessionId: bot.sessionId || '', text: finalPrompt }).then(
      () => {
        input.value = '';
        state.attachedItems = [];
        renderAttachedChips();
        state.lastSentAt = Date.now();
        state.lastSentBotId = bot.id;
        bot.isRunning = true;
        const curHist = state.historyByBot.get(bot.id);
        if (curHist) {
          curHist.isRunning = true;
          curHist.isComposing = false;
        }
        updateHeader();
        setSendHint('已送达云端，等待回复…', false);
        setTimeout(() => {
          if (state.activeBotId === bot.id) loadBotHistory(bot.id, { silent: true });
        }, 1800);
        schedulePoll();
      },
      (e) => {
        setSendHint(why(e), true);
      }
    ).then(() => {
      sendBtn.disabled = false;
    });
  }

  // 智能自适应轮询（页面不可见时自动停止）
  function schedulePoll() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.demoMode || !state.connected || !state.isVisible) return;
    const bot = getActiveBot();
    const hist = bot ? state.historyByBot.get(bot.id) : null;
    const recentlySent = Date.now() - state.lastSentAt < 65000;
    const activeRunning = !!(bot && (bot.isRunning || (hist && (hist.isRunning || hist.isComposing))));
    const delay = activeRunning || recentlySent ? 3500 : 15000;

    state.pollTimer = setTimeout(() => {
      if (!state.isVisible || !state.connected) return;
      if (state.mode === 'multi' && state.multiSelected.length && recentlySent) {
        refreshMultiReplies();
      } else if (state.activeBotId) {
        loadBotHistory(state.activeBotId, { silent: true });
      }
      if (state.bots.length) {
        space
          .fn('getStatuses', { botIds: state.bots.map((b) => b.id) })
          .then((res) => {
            const map = new Map((res.statuses || []).map((s) => [s.botId, s]));
            for (const b of state.bots) {
              const s = map.get(b.id);
              if (!s) continue;
              const liveRun = !!(s.isRunning || s.isComposing);
              b.isRunning = liveRun;
              b.unreadCount = s.unreadCount || 0;
              if (s.lastMessagePreview) b.lastMessagePreview = s.lastMessagePreview;
              // Keep cached history running state in sync so header/pill never stay stuck on "思考中"
              const h = state.historyByBot.get(b.id);
              if (h) {
                h.isRunning = !!s.isRunning;
                h.isComposing = !!s.isComposing;
              }
            }
            updateHeader();
            renderRoster();
          })
          .catch(() => {});
      }
      schedulePoll();
    }, delay);
  }

  function refreshAll() {
    const btn = $('refreshBtn');
    btn.classList.add('spinning');
    const stopSpin = () => btn.classList.remove('spinning');
    bootstrapData().then(stopSpin, stopSpin);
  }

  function bootstrapData() {
    if (state.demoMode) {
      loadDemoData();
      return Promise.resolve();
    }

    return space.fn('status', {}).then(
      (st) => {
        state.configured = !!st.configured;
        state.connected = !!st.connected;
        state.accountLabel = st.email || st.userId || '';
        if (!st.configured) {
          state.rosterLoaded = true;
          setConnState(false, '待配置密钥');
          showSetupBanner('尚未配置云端 Grok Bot 密钥（GROK_BOT_ACCESS_TOKEN）');
          updateHeader();
          renderRoster();
          return;
        }
        if (!st.connected) {
          state.rosterLoaded = true;
          setConnState(false, '连接异常');
          showSetupBanner(st.error || '云端认证失败，请更新 GROK_BOT_ACCESS_TOKEN 密钥');
          updateHeader();
          renderRoster();
          return;
        }
        hideBanner();
        setConnState(true, st.email ? '已连接 · ' + st.email : '已直连云端 Grok Bot');
        return space.fn('listBots', { limit: 150 }).then(
          (roster) => {
            state.bots = Array.isArray(roster.bots) ? roster.bots : [];
            state.rosterLoaded = true;
            if (!state.activeBotId || !state.bots.some((b) => b.id === state.activeBotId)) {
              state.activeBotId = state.bots[0] ? state.bots[0].id : '';
            }
            updateHeader();
            renderRoster();
            renderQuickPrompts();
            if (state.mode === 'multi') renderMultiView();
            else if (state.activeBotId) loadBotHistory(state.activeBotId, { force: true });
            schedulePoll();
          },
          (e) => {
            state.rosterLoaded = true;
            setConnState(false, 'Bot 列表拉取失败');
            showBannerError(why(e), () => bootstrapData());
            renderRoster();
          }
        );
      },
      (e) => {
        state.rosterLoaded = true;
        setConnState(false, '连接失败');
        showBannerError(why(e), () => bootstrapData());
        renderRoster();
      }
    );
  }

  function loadDemoData() {
    state.connected = true;
    state.configured = true;
    state.rosterLoaded = true;
    state.me = { name: '预览模式', canWrite: true, permissions: ['items:read', 'items:write', 'files:write', 'agents:run'] };
    $('attachItemBtn').hidden = false;
    setConnState(true, '本地布局预览（示例数据）');
    const b = $('banner');
    b.hidden = false;
    b.className = 'banner';
    b.replaceChildren(el('div', '', '当前为独立浏览器布局预览（示例数据）。在 Mirasim 右侧栏「应用」打开后即可直连你的全部云端 Grok Bot。'));

    state.bots = [
      {
        id: 'bot-architect',
        name: '架构评审官',
        title: '系统架构与代码审查专家',
        description: '擅长拆解复杂系统边界、性能瓶颈与安全评审',
        isRunning: false,
        unreadCount: 2,
        lastMessagePreview: '建议先把事件轮询与状态拉取拆成两条独立路径…',
      },
      {
        id: 'bot-product',
        name: '产品策略助手',
        title: '需求拆解与竞品分析',
        description: '梳理用户旅程、优先级排序与 PRD 结构',
        isRunning: true,
        unreadCount: 0,
        lastMessagePreview: '正在整理第二阶段功能对比表…',
      },
      {
        id: 'bot-growth',
        name: '内容增长顾问',
        title: '选题策划与标题打磨',
        description: '适配 X / 公众号 / 小红书多平台表达',
        isRunning: false,
        unreadCount: 0,
        lastMessagePreview: '给了 3 组不同切入角度的开头钩子',
      },
    ];
    state.activeBotId = 'bot-architect';
    const now = Date.now();
    state.historyByBot.set('bot-architect', {
      loaded: true,
      hasMore: true,
      oldestSeq: '100',
      isRunning: false,
      turns: [
        {
          id: 't1',
          text: '把 Orca 上的 Grok Bot 插件迁到 Mirasim 空间应用时，轮询策略怎么设计最省配额？',
          createdAt: now - 120000,
          replies: [
            {
              id: 'r1',
              createdAt: now - 95000,
              text:
                '### 建议采用两档自适应轮询\n\n1. **活跃态（3.5 秒）**：刚发送消息后 60 秒内，或目标 Bot 处于 `isRunning` 状态时保持高频拉取。\n2. **空闲态（15 秒）**：无运行中任务时自动降频，并在 `space.ui.onVisible(false)` 时**彻底暂停定时器**。\n\n```js\nconst delay = activeRunning || recentlySent ? 3500 : 15000;\n```\n\n这样既能及时看到云端回复，又不会触发空间应用限流。',
            },
          ],
        },
      ],
    });
    state.quickPrompts['bot-architect'] = [
      { id: 'q1', label: '做架构评审', prompt: '请从可靠性、安全性与可维护性三个维度评审以下方案：' },
      { id: 'q2', label: '给最小改造方案', prompt: '请给出改动面最小、最先能落地的 3 步实施计划：' },
    ];
    updateHeader();
    renderRoster();
    renderQuickPrompts();
    renderMessages(state.activeBotId);
  }

  // 事件绑定
  $('botTrigger').onclick = () => toggleRoster();
  $('modeChatBtn').onclick = () => setMode('chat');
  $('modeMultiBtn').onclick = () => setMode('multi');
  $('refreshBtn').onclick = () => refreshAll();
  $('expandBtn').onclick = () => {
    if (space && space.ui && typeof space.ui.expand === 'function') space.ui.expand();
    else toast('在 Mirasim 中点击可展开为整块双栏窗格');
  };
  $('botSearch').oninput = (ev) => {
    state.searchQuery = ev.target.value;
    renderRoster();
  };
  $('inspectFilesBtn').onclick = () => openInspector('files');
  $('inspectSkillsBtn').onclick = () => openInspector('skills');
  $('inspectorCloseBtn').onclick = () => {
    state.inspectorKind = '';
    $('inspector').hidden = true;
    $('inspectFilesBtn').classList.remove('active');
    $('inspectSkillsBtn').classList.remove('active');
  };
  $('loadMoreBtn').onclick = () => {
    const bot = getActiveBot();
    const hist = bot ? state.historyByBot.get(bot.id) : null;
    if (bot && hist && hist.oldestSeq) loadBotHistory(bot.id, { beforeSeq: hist.oldestSeq });
  };
  $('multiRefreshBtn').onclick = () => refreshMultiReplies();
  $('multiClearBtn').onclick = () => {
    state.multiSelected = [];
    renderMultiView();
  };
  $('addQuickBtn').onclick = () => {
    $('quickAddPanel').hidden = !$('quickAddPanel').hidden;
    if (!$('quickAddPanel').hidden) $('quickLabelInput').focus();
  };
  $('quickCancelBtn').onclick = () => {
    $('quickAddPanel').hidden = true;
  };
  $('quickSaveBtn').onclick = () => {
    const label = $('quickLabelInput').value.trim();
    const prompt = $('quickPromptInput').value.trim();
    if (!label || !prompt) return;
    const k = quickBucketKey();
    if (!Array.isArray(state.quickPrompts[k])) state.quickPrompts[k] = [];
    state.quickPrompts[k].push({ id: 'q-' + Date.now(), label, prompt });
    persistQuickPrompts();
    $('quickLabelInput').value = '';
    $('quickPromptInput').value = '';
    $('quickAddPanel').hidden = true;
    renderQuickPrompts();
  };
  $('attachItemBtn').onclick = () => openContextPanel();
  $('contextCloseBtn').onclick = () => {
    $('contextPanel').hidden = true;
  };
  $('contextSearchInput').oninput = () => {
    if (state.cachedSpaceItems) renderContextItems(state.cachedSpaceItems);
  };
  $('sendBtn').onclick = () => handleSend();
  $('promptInput').onkeydown = (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      handleSend();
    }
  };

  // 初始化
  if (!space) {
    loadDemoData();
    return;
  }

  if (space.ui && typeof space.ui.onVisible === 'function') {
    state.isVisible = typeof space.ui.visible === 'function' ? !!space.ui.visible() : true;
    space.ui.onVisible((vis) => {
      state.isVisible = !!vis;
      if (vis) schedulePoll();
      else if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
      }
    });
  }

  if (space.ui && typeof space.ui.onCommand === 'function') {
    space.ui.onCommand((cmdId) => {
      if (cmdId === 'multi-send') setMode('multi');
      else if (cmdId === 'expand-workbench') {
        if (typeof space.ui.expand === 'function') space.ui.expand();
      } else {
        setMode('chat');
      }
    });
  }

  Promise.all([
    space.me(),
    space.storage.get('lastBotId', { scope: 'user' }).catch(() => null),
    space.storage.get('quickPrompts', { scope: 'user' }).catch(() => null),
  ]).then(
    ([who, lastBotId, savedQuick]) => {
      state.me = who;
      if (typeof lastBotId === 'string' && lastBotId) state.activeBotId = lastBotId;
      if (savedQuick && typeof savedQuick === 'object') state.quickPrompts = savedQuick;
      $('attachItemBtn').hidden = !hasPerm('items:read');
      if (!who.canWrite) {
        $('sendBtn').disabled = true;
        $('promptInput').disabled = true;
        setSendHint('观察成员只读模式', false);
      }
      renderQuickPrompts();
      bootstrapData();
    },
    (e) => {
      showBannerError(why(e));
    }
  );
})();
