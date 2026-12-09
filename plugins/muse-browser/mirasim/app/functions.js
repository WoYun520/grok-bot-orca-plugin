export async function listArchives(_args, ctx) {
  try {
    const file = await ctx.space.files.read('app-data/muse-browser/state.json');
    const data = JSON.parse(String(file?.text || '{}'));
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    return {
      count: sessions.length,
      updatedAt: data?.updatedAt || null,
      sessions: sessions.slice(0, 30).map((s) => ({ sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt })),
    };
  } catch {
    return { count: 0, updatedAt: null, sessions: [] };
  }
}

export async function readArchive(args, ctx) {
  try {
    const file = await ctx.space.files.read('app-data/muse-browser/state.json');
    const data = JSON.parse(String(file?.text || '{}'));
    const sid = args?.sessionId || data?.activeSessionId || '';
    const msgs = (sid && data?.messagesBySession && data.messagesBySession[sid]) || [];
    return {
      ok: Boolean(msgs.length || data?.lastReply),
      sessionId: sid || null,
      messages: msgs,
      lastReply: String(data?.lastReply || ''),
    };
  } catch {
    return { ok: false, sessionId: null, messages: [], lastReply: '' };
  }
}
