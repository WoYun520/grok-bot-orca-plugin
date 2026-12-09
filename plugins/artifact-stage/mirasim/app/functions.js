export async function listArtifacts(args, ctx) {
  const rootFolder = typeof args?.folder === 'string' && args.folder.trim() ? args.folder.trim() : '.';
  const kindFilter = typeof args?.kind === 'string' ? args.kind.trim().toLowerCase() : 'all';
  const limit = Math.min(Math.max(Number(args?.limit) || 50, 1), 120);
  const skip = new Set(['node_modules', '.git', '.mirasim', '.orca']);

  function classify(p) {
    const low = String(p || '').toLowerCase();
    if (/\.(png|jpe?g|webp|gif|svg)$/.test(low)) return 'image';
    if (/\.(html|htm)$/.test(low)) return 'html';
    if (/\.(md|markdown)$/.test(low)) return 'markdown';
    if (/\.(json|js|ts|tsx|jsx|css|py|sh|yaml|yml|txt)$/.test(low)) return 'code';
    return null;
  }

  const items = [];
  async function walk(folder, depth) {
    if (depth > 3 || items.length >= limit) return;
    const res = await ctx.space.files.list(folder).catch(() => []);
    const raw = Array.isArray(res) ? res : (Array.isArray(res?.files) ? res.files : []);
    for (const entry of raw) {
      if (items.length >= limit) break;
      const p = typeof entry === 'string' ? entry : String(entry?.path || entry?.name || '');
      const name = p.split('/').pop() || p;
      if (!p || name.startsWith('.') || skip.has(name)) continue;
      if (entry && entry.dir) {
        await walk(p, depth + 1);
        continue;
      }
      const kind = classify(p);
      if (!kind) continue;
      if (kindFilter !== 'all' && kind !== kindFilter) continue;
      items.push({ path: p, name, kind, size: Number(entry?.size || 0) });
    }
  }

  await walk(rootFolder, 0);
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
