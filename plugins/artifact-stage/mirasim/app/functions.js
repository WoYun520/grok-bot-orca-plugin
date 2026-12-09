function decodeFileText(file) {
  if (typeof file?.text === 'string') return file.text;
  if (typeof file?.base64 === 'string') {
    const bin = atob(file.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }
  return '';
}

export async function listArtifacts(args, ctx) {
  const kindFilter = typeof args?.kind === 'string' ? args.kind.trim().toLowerCase() : 'all';
  const limit = Math.min(Math.max(Number(args?.limit) || 50, 1), 120);

  // Prefer live 0-token local bridge index (includes videos, transcripts, Downloads/视频, etc.)
  try {
    const stFile = await ctx.space.files.read('app-data/artifact-stage/state.json');
    const st = JSON.parse(decodeFileText(stFile) || '{}');
    if (Array.isArray(st.items) && st.items.length > 0) {
      const filtered = st.items
        .filter((it) => kindFilter === 'all' || it.kind === kindFilter)
        .slice(0, limit)
        .map((it) => ({
          id: it.id,
          name: it.name,
          kind: it.kind,
          size: it.size,
          relPath: it.relPath,
          sourceLabel: it.sourceLabel,
          durationSec: it.durationSec ?? null,
        }));
      return { count: filtered.length, counts: st.counts || {}, items: filtered };
    }
  } catch {}

  // Fallback: walk Mirasim workspace files
  const skip = new Set(['node_modules', '.git', '.mirasim', '.orca', 'app-data', 'apps']);
  function classify(p) {
    const low = String(p || '').toLowerCase();
    if (/\.(mp4|mov|webm|m4v)$/.test(low)) return 'video';
    if (/\.(png|jpe?g|webp|gif|svg)$/.test(low)) return 'image';
    if (/\.(html|htm)$/.test(low)) return 'html';
    if (/\.(md|markdown)$/.test(low)) return 'markdown';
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
      if (entry && entry.dir) { await walk(p, depth + 1); continue; }
      const kind = classify(p);
      if (!kind || (kindFilter !== 'all' && kind !== kindFilter)) continue;
      items.push({ id: p, name, kind, size: Number(entry?.size || 0), relPath: p, sourceLabel: '空间产物' });
    }
  }
  await walk('.', 0);
  return { count: items.length, counts: { all: items.length }, items };
}

export async function readArtifact(args, ctx) {
  const path = String(args?.path || '').trim();
  if (!path) return { ok: false, error: 'path is required' };
  const data = await ctx.space.files.read(path);
  const text = typeof data?.text === 'string' ? data.text.slice(0, 60000) : null;
  return { ok: true, path, size: Number(data?.size || 0), isBinary: text === null, text };
}
