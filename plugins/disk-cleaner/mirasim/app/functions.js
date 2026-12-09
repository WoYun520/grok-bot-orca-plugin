export async function listReports(_args, ctx) {
  const cached = await ctx.space.storage.get('disk_scan_v1').catch(() => null);
  return {
    hasScan: Boolean(cached?.overview),
    updatedAt: cached?.updatedAt || null,
    overview: cached?.overview || null,
    totals: cached?.totals || null,
    itemCount: Array.isArray(cached?.items) ? cached.items.length : 0,
  };
}

export async function readReport(_args, ctx) {
  const cached = await ctx.space.storage.get('disk_scan_v1').catch(() => null);
  return {
    ok: Boolean(cached),
    overview: cached?.overview || null,
    items: Array.isArray(cached?.items) ? cached.items.slice(0, 30) : [],
    text: String(cached?.fallbackText || ''),
  };
}
