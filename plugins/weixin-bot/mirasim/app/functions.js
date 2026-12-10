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

export async function listWeixinMessages(args, ctx) {
  const limit = Math.min(Math.max(Number(args?.limit) || 30, 1), 100);
  try {
    const f = await ctx.space.files.read('app-data/weixin-bot/state.json');
    const data = JSON.parse(decodeFileText(f) || '{}');
    const msgs = Array.isArray(data?.messages) ? data.messages.slice(-limit) : [];
    return {
      connected: Boolean(data?.connected),
      count: msgs.length,
      messages: msgs.map((m) => ({
        id: m.id,
        direction: m.direction,
        text: m.text || '',
        createdAt: m.createdAt,
      })),
    };
  } catch {
    return { connected: false, count: 0, messages: [] };
  }
}
