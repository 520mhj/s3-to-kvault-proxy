import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Response } from 'miniflare';

test('workerd accepts V2 upload, and Durable Object mapping survives restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kvault-do-test-'));
  const key = 'blog/test.png';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1kAAAAASUVORK5CYII=', 'base64');
  const policy = Buffer.from(JSON.stringify({ scope: `blog:${key}`, deadline: Math.floor(Date.now() / 1000) + 1000 })).toString('base64url');
  const auth = `UpToken kvault-bridge:${createHmac('sha1', createHmac('sha256', 'test-vault-token').update('s3-to-kvault-proxy/kodo-signing/v1').digest('hex')).update(policy).digest('base64url')}:${policy}`;
  const path = 'https://bridge.example/buckets/blog/objects/' + Buffer.from(key).toString('base64url') + '/uploads';
  let uploads = 0;
  const opts = {
    modules: true, modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    scriptPath: fileURLToPath(new URL('./src/index.js', import.meta.url)),
    compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { BRIDGE_STATE: { className: 'BridgeState', useSQLite: true } }, durableObjectsPersist: dir,
    bindings: { KVAULT_TOKEN: 'test-vault-token', KVAULT_API_ENDPOINT: 'https://vault.example' },
    outboundService: async req => {
      assert.equal(req.method, 'POST'); assert.equal(req.url, 'https://vault.example/api/v1/upload');
      assert.equal(req.headers.get('Authorization'), 'Bearer test-vault-token');
      assert.deepEqual(Buffer.from(await (await req.formData()).get('file').arrayBuffer()), bytes);
      uploads++;
      return new Response(JSON.stringify({ success: true, links: { download: 'https://vault.example/file/test' } }), { headers: { 'Content-Type': 'application/json' } });
    },
  };
  let mf;
  try {
    mf = new Miniflare(opts);
    const call = (url, method, body) => mf.dispatchFetch(url, { method, headers: { Authorization: auth }, body });
    const start = await call(path, 'POST');
    assert.equal(start.status, 200, await start.clone().text()); assert.ok(start.headers.get('x-reqid'));
    const { uploadId } = await start.json();
    const part = await call(`${path}/${uploadId}/1`, 'PUT', bytes);
    assert.equal(part.status, 200, await part.clone().text());
    const { etag } = await part.json();
    const done = await call(`${path}/${uploadId}`, 'POST', JSON.stringify({ parts: [{ partNumber: 1, etag }], mimeType: 'image/png' }));
    assert.equal(done.status, 200, await done.clone().text()); assert.equal((await done.json()).key, key); assert.equal(uploads, 1);
    await mf.dispose(); mf = new Miniflare(opts);
    const next = await mf.dispatchFetch('https://bridge.example/' + key, { redirect: 'manual' });
    assert.equal(next.status, 302, await next.clone().text()); assert.equal(next.headers.get('location'), 'https://vault.example/file/test');
  } finally { if (mf) await mf.dispose(); await rm(dir, { recursive: true, force: true }); }
});
