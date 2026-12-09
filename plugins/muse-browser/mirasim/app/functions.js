export async function listArchives(args, ctx) {
  const limit = Math.min(Math.max(Number(args?.limit) || 30, 1), 100);
  try {
    const res = await ctx.space.files.list('app-data/muse-browser');
    const raw = Array.isArray(res) ? res : (Array.isArray(res?.files) ? res.files : []);
    const files = raw
      .map((f) => (typeof f === 'string' ? f : String(f?.path || f?.name || '')))
      .filter(Boolean)
      .reverse()
      .slice(0, limit);
    return { count: files.length, files };
  } catch {
    return { count: 0, files: [] };
  }
}

export async function readArchive(args, ctx) {
  const path = String(args?.path || '').trim();
  if (!path) return { ok: false, error: 'path is required' };
  const data = await ctx.space.files.read(path);
  return { ok: true, path, text: String(data?.text || '').slice(0, 60000) };
}
