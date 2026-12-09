export async function listArtifacts(args, ctx) {
  const folder = typeof args?.folder === 'string' && args.folder.trim() ? args.folder.trim() : '.';
  const kindFilter = typeof args?.kind === 'string' ? args.kind.trim().toLowerCase() : 'all';
  const limit = Math.min(Math.max(Number(args?.limit) || 50, 1), 120);
  const res = await ctx.space.files.list(folder);
  const raw = Array.isArray(res) ? res : (Array.isArray(res?.files) ? res.files : []);

  function classify(p) {
    const low = String(p || '').toLowerCase();
    if (/\.(png|jpe?g|webp|gif|svg)$/.test(low)) return 'image';
    if (/\.(html|htm)$/.test(low)) return 'html';
    if (/\.(md|markdown)$/.test(low)) return 'markdown';
    if (/\.(json|js|ts|tsx|jsx|css|py|sh|yaml|yml|txt)$/.test(low)) return 'code';
    return null;
  }

  const items = [];
  for (const entry of raw) {
    const p = typeof entry === 'string' ? entry : String(entry?.path || entry?.name || '');
    const kind = classify(p);
    if (!kind || p.includes('node_modules/') || p.startsWith('.')) continue;
    if (kindFilter !== 'all' && kind !== kindFilter) continue;
    items.push({ path: p, name: p.split('/').pop() || p, kind, size: Number(entry?.size || 0) });
    if (items.length >= limit) break;
  }
  return { count: items.length, items };
}

export async function readArtifact(args, ctx) {
  const path = String(args?.path || '').trim();
  if (!path) return { ok: false, error: 'path is required' };
  const data = await ctx.space.files.read(path);
  const text = typeof data?.text === 'string' ? data.text.slice(0, 60000) : null;
  return {
    ok: true,
    path,
    size: Number(data?.size || 0),
    isBinary: text === null,
    text,
  };
}
