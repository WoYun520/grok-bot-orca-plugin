export async function listArchives(_args, ctx) {
  const cached = await ctx.space.storage.get('muse_cache_v1').catch(() => null);
  const sessions = Array.isArray(cached?.sessions) ? cached.sessions : [];
  return {
    count: sessions.length,
    updatedAt: cached?.updatedAt || null,
    sessions: sessions.slice(0, 30).map((s) => ({ sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt })),
  };
}

export async function readArchive(_args, ctx) {
  const cached = await ctx.space.storage.get('muse_cache_v1').catch(() => null);
  return {
    ok: Boolean(cached?.detailText),
    title: cached?.selectedSession?.title || 'Muse 最近同步内容',
    text: String(cached?.detailText || ''),
  };
}
