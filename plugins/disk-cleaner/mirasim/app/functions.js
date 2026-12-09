export async function listReports(_args, ctx) {
  try {
    const file = await ctx.space.files.read('app-data/disk-cleaner/state.json');
    const data = JSON.parse(String(file?.text || '{}'));
    return {
      hasScan: Boolean(data?.overview),
      updatedAt: data?.updatedAt || null,
      overview: data?.overview || null,
      totals: data?.totals || null,
      itemCount: Array.isArray(data?.items) ? data.items.length : 0,
    };
  } catch {
    return { hasScan: false, updatedAt: null, overview: null, totals: null, itemCount: 0 };
  }
}

export async function readReport(_args, ctx) {
  try {
    const file = await ctx.space.files.read('app-data/disk-cleaner/state.json');
    const data = JSON.parse(String(file?.text || '{}'));
    return {
      ok: Boolean(data?.overview),
      overview: data?.overview || null,
      items: Array.isArray(data?.items) ? data.items.slice(0, 40) : [],
      lastClean: data?.lastClean || null,
    };
  } catch {
    return { ok: false, overview: null, items: [], lastClean: null };
  }
}
