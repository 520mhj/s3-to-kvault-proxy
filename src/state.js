// Internal adapter: image mappings and upload sessions are isolated in separate objects.
const CHUNK = 96 * 1024;
const SESSION_TTL = 60 * 60 * 1000;

export function bridgeState(namespace) {
  const call = async (key, method, body, absent = false) => {
    const [kind, id] = key.split('/');
    const stub = namespace.get(namespace.idFromName(`${kind}/${id}`));
    const response = await stub.fetch(`https://state.internal/${key}`, {
      method, body, headers: absent ? { 'If-None-Match': '*' } : undefined,
    });
    if (response.status === 404 || response.status === 412) return null;
    if (!response.ok) throw new Error('bridge_state_failed');
    return response;
  };
  return {
    get: key => call(key, 'GET'),
    head: async key => {
      const response = await call(key, 'HEAD');
      return response && { size: Number(response.headers.get('Content-Length')) };
    },
    put: (key, value, options) => call(key, 'PUT', value, options?.onlyIf?.get('If-None-Match') === '*'),
    delete: async keys => { for (const key of Array.isArray(keys) ? keys : [keys]) await call(key, 'DELETE'); },
  };
}

export class BridgeState {
  constructor(ctx) { this.storage = ctx.storage; }

  async fetch(request) {
    const key = new URL(request.url).pathname.slice(1);
    const storage = this.storage;
    const part = /^uploads\/[^/]+\/part\//.test(key);
    const meta = `meta/${key}`;
    const dataKey = n => `data/${key}/${n}`;
    if (request.method === 'PUT') {
      const data = new Uint8Array(await request.arrayBuffer());
      if (!data.length || data.length > 16 * 1024 * 1024) return new Response(null, { status: 413 });
      const chunks = Math.ceil(data.length / CHUNK);
      const written = await storage.transaction(async txn => {
        if (request.headers.get('If-None-Match') === '*' && await txn.get(meta)) return false;
        if (part && await txn.get(meta)) return true; // content-addressed, never replaced
        for (let start = 0, i = 0; start < data.length; start += CHUNK, i++) {
          await txn.put(dataKey(i), data.slice(start, start + CHUNK));
        }
        await txn.put(meta, { size: data.length, chunks });
        return true;
      });
      if (written && key.startsWith('uploads/') && key.endsWith('/session')) {
        await storage.setAlarm(Date.now() + SESSION_TTL + 60000);
      }
      return new Response(null, { status: written ? 204 : 412 });
    }
    if (request.method === 'DELETE') {
      await storage.transaction(async txn => {
        const info = await txn.get(meta);
        if (info) {
          for (let i = 0; i < info.chunks; i++) await txn.delete(dataKey(i));
          await txn.delete(meta);
        }
      });
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    const result = await storage.transaction(async txn => {
      const info = await txn.get(meta);
      if (!info) return null;
      if (request.method === 'HEAD') return { size: info.size, body: null };
      const body = new Uint8Array(info.size);
      for (let i = 0; i < info.chunks; i++) body.set(await txn.get(dataKey(i)), i * CHUNK);
      return { size: info.size, body };
    });
    return result ? new Response(result.body, { headers: { 'Content-Length': String(result.size) } }) : new Response(null, { status: 404 });
  }

  async alarm() { await this.storage.deleteAll(); }
}
