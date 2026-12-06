import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import worker from './src/index.js';

const bridge = 'https://bridge.example';
const derived = createHmac('sha256', 'vault-secret').update('s3-to-kvault-proxy/kodo-signing/v1').digest('hex');
const download = 'https://vault.example/file/image-id';
const key = 'blog/测试.png';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1kAAAAASUVORK5CYII=', 'base64');
const sha = b => createHash('sha1').update(b).digest();
const expectedHash = b => Buffer.concat([Buffer.from([0x16]), sha(b)]).toString('base64url');
const basePath = `/buckets/blog/objects/${encodeURIComponent(Buffer.from(key).toString('base64url') + '=')}/uploads`;
const mpPath = `/buckets/blog/objects/${Buffer.from(key).toString('base64url')}/uploads`;

class MemoryBucket {
  map = new Map();
  failMapping = false;
  async put(k, v, opt) {
    if (this.failMapping && k.startsWith('images/')) throw new Error('disk error');
    if (opt?.onlyIf?.get('If-None-Match') === '*' && this.map.has(k)) return null;
    this.map.set(k, Buffer.from(v)); return {};
  }
  async head(k) { const v = this.map.get(k); return v && { size: v.length }; }
  async get(k) { const v = this.map.get(k); return v && { json: async () => JSON.parse(v), arrayBuffer: async () => Uint8Array.from(v).buffer }; }
  async delete(k) { for (const x of Array.isArray(k) ? k : [k]) this.map.delete(x); }
}
function env() { return { KVAULT_API_ENDPOINT: 'https://vault.example', KVAULT_TOKEN: 'vault-secret', BRIDGE_STATE: new MemoryBucket() }; }
function token(policy = {}, secret = derived, padded = false) {
  const encode = b => padded ? b.toString('base64').replaceAll('+', '-').replaceAll('/', '_') : b.toString('base64url');
  const message = encode(Buffer.from(JSON.stringify({ scope: `blog:${key}`, deadline: Math.floor(Date.now() / 1000) + 3600, ...policy })));
  return `kvault-bridge:${encode(createHmac('sha1', secret).update(message).digest())}:${message}`;
}
function call(e, url, init) { return worker.fetch(new Request(bridge + url, init), e); }
function form(e, tok = token(), ext = {}) {
  const f = new FormData(); f.set('token', tok); f.set('key', key); f.set('file', new Blob([image], { type: 'image/png' }), 'photo.png');
  for (const [k, v] of Object.entries(ext)) f.set(k, v);
  return call(e, '/', { method: 'POST', body: f });
}
function mp(e, p, method, body, tok = token()) { return call(e, p, { method, body, headers: { Authorization: `UpToken ${tok}` } }); }
function success(t, check = () => {}) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, 'https://vault.example/api/v1/upload');
    assert.equal(init.headers.Authorization, 'Bearer vault-secret');
    assert.equal(init.body.has('token'), false);
    assert.equal(init.body.has('storage'), false);
    assert.equal(init.body.get('file').type, 'image/png');
    assert.equal(init.body.get('file').name, '测试.png');
    await check(init.body.get('file'));
    return Response.json({ success: true, links: { download } });
  });
}

test('Kodo form forwards only the image, returns SDK headers, makes blog URL readable', async t => {
  const e = env(); const fetch = success(t, async file => assert.deepEqual(Buffer.from(await file.arrayBuffer()), image));
  assert.equal((await call(e, '/blog/%E6%B5%8B%E8%AF%95.png')).status, 404);
  const r = await form(e, token({}, derived, true));
  assert.equal(r.status, 200); assert.ok(r.headers.get('x-reqid'));
  assert.deepEqual(await r.json(), { key, hash: expectedHash(image) });
  const redir = await call({ ...e }, '/blog/%E6%B5%8B%E8%AF%95.png', { method: 'HEAD' });
  assert.equal(redir.status, 302); assert.equal(redir.headers.get('location'), download);
  await form(e); assert.equal(fetch.mock.callCount(), 1);
});

test('invalid signature, wrong key, expired token, bad checksum and unsupported policy never reach K-Vault', async t => {
  const e = env(); const fetch = success(t);
  assert.equal((await form(e, token({}, 'wrong-secret'))).status, 401);
  assert.equal((await form(e, token({ scope: 'blog:wrong.png' }))).status, 403);
  assert.equal((await form(e, token({ deadline: 1 }))).status, 401);
  assert.equal((await form(e, token(), { crc32: '0' })).status, 400);
  assert.equal((await form(e, token({ callbackUrl: 'https://evil.example' }))).status, 400);
  assert.equal((await mp(e, mpPath.replace('/blog/', '/foreign/'), 'POST')).status, 403);
  assert.equal((await call(e, '/foo.png', { method: 'PUT', body: image })).status, 405);
  assert.equal(fetch.mock.callCount(), 0); assert.equal(e.BRIDGE_STATE.map.size, 0);
});

test('Java SDK V2 shape: init, stages bytes, validates parts, combines in order, and replays completion', async t => {
  const e = env(); const first = Buffer.alloc(4 * 1024 * 1024, 42);
  const combined = Buffer.concat([first, image]);
  const fetch = success(t, async file => assert.deepEqual(Buffer.from(await file.arrayBuffer()), combined));
  const start = await mp(e, mpPath, 'POST');
  assert.equal(start.status, 200); assert.ok(start.headers.get('x-reqid'));
  const { uploadId, expireAt } = await start.json();
  assert.ok(uploadId); assert.ok(expireAt > Date.now() / 1000);
  const p = `${mpPath}/${uploadId}`;
  const two = await mp(e, `${p}/2`, 'PUT', image); assert.equal(two.status, 200);
  const { etag: etag2, md5 } = await two.json(); assert.equal(md5, createHash('md5').update(image).digest('hex'));
  const one = await mp(e, `${p}/1`, 'PUT', first); assert.equal(one.status, 200);
  const { etag: etag1 } = await one.json();
  const data = { parts: [{ partNumber: 1, etag: etag1 }, { partNumber: 2, etag: etag2 }], mimeType: 'image/png' };
  const wrong = await mp(e, p, 'POST', JSON.stringify({ parts: [{ partNumber: 1, etag: etag2 }] }));
  assert.equal(wrong.status, 400); assert.equal(fetch.mock.callCount(), 0);
  const complete = await mp(e, p, 'POST', JSON.stringify(data));
  assert.equal(complete.status, 200);
  const h = Buffer.concat([Buffer.from([0x96]), sha(Buffer.concat([sha(first), sha(image)]))]).toString('base64url');
  assert.deepEqual(await complete.json(), { key, hash: h });
  assert.equal([...e.BRIDGE_STATE.map.keys()].filter(k => k.includes('/part/')).length, 0);
  assert.equal((await mp(e, p, 'POST', JSON.stringify(data))).status, 200);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal((await call(e, '/blog/%E6%B5%8B%E8%AF%95.png')).headers.get('location'), download);
});

test('gateway failure and mapping failure do not report successful upload or publish a broken link', async t => {
  const e = env(); const mock = t.mock.method(globalThis, 'fetch', async () => new Response('not JSON', { status: 502 }));
  const first = await form(e); assert.equal(first.status, 502); assert.deepEqual(await first.json(), { error: 'kvault_http_502' });
  mock.mock.mockImplementation(async () => Response.json({ success: true, links: { download: 'https://evil.example/file/id' } }));
  assert.equal((await form(e)).status, 502);
  mock.mock.mockImplementation(async () => Response.json({ success: true, links: { download } }));
  e.BRIDGE_STATE.failMapping = true;
  assert.equal((await form(e)).status, 503);
  assert.equal((await call(e, '/blog/%E6%B5%8B%E8%AF%95.png')).status, 404);
  e.BRIDGE_STATE.failMapping = false;
  assert.equal((await form(e)).status, 200);
  assert.equal(mock.mock.calls[2].arguments[1].headers['Idempotency-Key'], mock.mock.calls[3].arguments[1].headers['Idempotency-Key']);
});

test('health reports missing config without exposing secrets', async () => {
  assert.deepEqual(await (await call({}, '/_bridge/health')).json(), { service: 'kodo-to-kvault', configured: false });
  assert.deepEqual(await (await call(env(), '/_bridge/health')).json(), { service: 'kodo-to-kvault', configured: true });
  assert.equal((await call(env(), basePath, { method: 'POST', headers: { Authorization: 'UpToken invalid' } })).status, 401);
});
