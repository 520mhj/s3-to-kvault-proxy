import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import legacyS3 from './legacy-s3.js';
import { bridgeState } from './state.js';
export { BridgeState } from './state.js';

const MiB = 1024 * 1024;
const MAX_FILE = 16 * MiB;
const MAX_PARTS = 16;
const SESSION_SECONDS = 3600;
const route = /^\/buckets\/([^/]+)\/objects\/([^/]*)\/uploads(?:\/([a-f0-9-]{36})(?:\/(\d{1,5}))?)?$/;
const mimeByExt = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };
const enc = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Reqid': crypto.randomUUID(), ...headers } });
class Failure extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
const fail = (status, code) => { throw new Failure(status, code); };
const hash = (algorithm, value, digest = 'hex') => createHash(algorithm).update(value).digest(digest);
const safeEqual = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const keyPath = key => `images/${hash('sha256', key)}`;
const time = () => Math.floor(Date.now() / 1000);

function fromBase64(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) throw new Error('bad base64');
  const bare = s.replace(/=+$/, '');
  const bytes = Buffer.from(bare, 'base64url');
  if (bytes.toString('base64url') !== bare) throw new Error('bad base64');
  return bytes;
}

function keyCheck(key) {
  if (typeof key !== 'string' || enc.encode(key).length > 1024 || /[\\\x00-\x1f\x7f]/.test(key) || key.split('/').some(s => !s || s === '.' || s === '..')) {
    fail(400, 'invalid_object_key');
  }
  return key;
}

const BRIDGE_ACCESS_KEY = 'kvault-bridge';
function bridgeSecret(token) {
  return createHmac('sha256', token).update('s3-to-kvault-proxy/kodo-signing/v1').digest('hex');
}

function verify(env, token, key) {
  if (!env.BRIDGE_STATE || !env.KVAULT_TOKEN || !env.KVAULT_API_ENDPOINT) fail(503, 'bridge_configuration_missing');
  const pieces = typeof token === 'string' && token.length < 8192 ? token.split(':') : [];
  if (pieces.length !== 3 || pieces[0] !== BRIDGE_ACCESS_KEY) fail(401, 'invalid_upload_token');
  let policy;
  try {
    const signature = createHmac('sha1', bridgeSecret(env.KVAULT_TOKEN)).update(pieces[2]).digest();
    if (!safeEqual(signature, fromBase64(pieces[1]))) fail(401, 'invalid_upload_token');
    policy = JSON.parse(decoder.decode(fromBase64(pieces[2])));
    if (!Number.isSafeInteger(policy.deadline) || policy.deadline <= time()) fail(401, 'expired_upload_token');
  } catch (e) { if (e instanceof Failure) throw e; fail(401, 'invalid_upload_token'); }
  const scope = typeof policy.scope === 'string' ? policy.scope : '';
  const separator = scope.indexOf(':');
  const bucket = separator < 0 ? scope : scope.slice(0, separator);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(bucket) || (separator >= 0 && scope.slice(separator + 1) !== key)) fail(403, 'scope_mismatch');
  // Fail closed for upload policies the bridge does not implement.
  if (Object.keys(policy).some(k => !['scope', 'deadline', 'insertOnly', 'fsizeLimit', 'fsizeMin'].includes(k)) ||
      (policy.insertOnly != null && ![0, 1].includes(policy.insertOnly)) ||
      ['fsizeLimit', 'fsizeMin'].some(k => policy[k] != null && (!Number.isSafeInteger(policy[k]) || policy[k] < 0))) fail(400, 'unsupported_upload_policy');
  return { ...policy, bucket };
}

async function readBody(request, limit) {
  const length = request.headers.get('Content-Length');
  if (length !== null && Number(length) > limit) fail(413, 'request_too_large');
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel().catch(() => {}); fail(413, 'request_too_large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

function qetag(bytes) {
  const blocks = [];
  for (let i = 0; i < bytes.length; i += 4 * MiB) blocks.push(createHash('sha1').update(bytes.subarray(i, i + 4 * MiB)).digest());
  const digest = blocks.length > 1 ? createHash('sha1').update(Buffer.concat(blocks)).digest() : blocks[0] ?? createHash('sha1').digest();
  return Buffer.concat([Buffer.from([blocks.length > 1 ? 0x96 : 0x16]), digest]).toString('base64url');
}

function normalizeMime(type, key) {
  const candidate = typeof type === 'string' ? type.split(';')[0].trim().toLowerCase() : '';
  const ext = key.split('.').pop().toLowerCase();
  return Object.values(mimeByExt).includes(candidate) ? candidate : (Object.hasOwn(mimeByExt, ext) ? mimeByExt[ext] : null);
}

function targetUrl(env, value) {
  const url = new URL(value);
  const base = new URL(env.KVAULT_API_ENDPOINT);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      url.protocol !== 'https:' || url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith('/file/')) throw new Error('unexpected K-Vault URL');
  return url.href;
}

async function storedJson(env, key) {
  const obj = await env.BRIDGE_STATE.get(key);
  return obj ? obj.json() : null;
}

async function persist(env, key, bytes, type, policy) {
  if (!bytes.length) fail(400, 'empty_file');
  if (bytes.length > Math.min(MAX_FILE, policy.fsizeLimit ?? MAX_FILE)) fail(413, 'file_too_large');
  if (bytes.length < (policy.fsizeMin ?? 0)) fail(400, 'file_too_small');
  const mime = normalizeMime(type, key);
  if (!mime) fail(415, 'unsupported_image_type');
  const id = hash('sha256', bytes);
  const old = await storedJson(env, keyPath(key));
  if (old?.digest === id) return old;
  if (old && policy.insertOnly === 1) fail(409, 'object_exists');
  const endpoint = new URL(env.KVAULT_API_ENDPOINT);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') fail(503, 'invalid_kvault_endpoint');
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: mime }), key.split('/').at(-1));
  let res;
  try {
    res = await fetch(new URL('/api/v1/upload', endpoint), {
      method: 'POST', body: form, redirect: 'manual', signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${env.KVAULT_TOKEN}`, Accept: 'application/json', 'Idempotency-Key': hash('sha256', `${policy.bucket}\0${key}\0${id}`) },
    });
  } catch { fail(502, 'kvault_connection_failed'); }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const code = body?.error?.code;
    fail(res.status >= 400 && res.status < 500 ? res.status : 502, typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? `kvault_${code}` : `kvault_http_${res.status}`);
  }
  if (body?.success !== true || typeof body.links?.download !== 'string') fail(502, 'kvault_invalid_response');
  let url;
  try { url = targetUrl(env, body.links.download); } catch { fail(502, 'kvault_invalid_download_url'); }
  const record = { key, hash: qetag(bytes), digest: id, url };
  // Do not report success until the blog URL is backed by a committed mapping.
  let written;
  try { written = await env.BRIDGE_STATE.put(keyPath(key), JSON.stringify(record), policy.insertOnly === 1 ? { onlyIf: new Headers({ 'If-None-Match': '*' }) } : {}); }
  catch { fail(503, 'mapping_write_failed'); }
  if (!written) fail(409, 'object_exists');
  return record;
}

function accepted(record) {
  return json({ key: record.key, hash: record.hash }, 200, { Location: record.url });
}

function crc32(bytes) {
  let crc = -1;
  for (const value of bytes) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

async function uploadForm(request, env) {
  const type = request.headers.get('Content-Type');
  if (!type || !/^multipart\/form-data\s*;/i.test(type)) fail(415, 'multipart_form_required');
  const bytes = await readBody(request, MAX_FILE + 64 * 1024);
  let form;
  try { form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData(); } catch { fail(400, 'invalid_form'); }
  const file = form.get('file');
  for (const name of ['file', 'key', 'token', 'crc32']) if (form.getAll(name).length > 1) fail(400, 'duplicate_form_field');
  if (!file || typeof file.arrayBuffer !== 'function') fail(400, 'file_required');
  const key = keyCheck(form.get('key'));
  const policy = verify(env, form.get('token'), key);
  const data = new Uint8Array(await file.arrayBuffer());
  const crc = form.get('crc32');
  if (crc !== null && (typeof crc !== 'string' || !/^\d{1,10}$/.test(crc) || Number(crc) !== crc32(data))) fail(400, 'crc32_mismatch');
  return accepted(await persist(env, key, data, file.type, policy));
}

async function multipart(request, env, match) {
  const [, bucketSegment, objectSegment, id, part] = match;
  let bucket, key;
  try { bucket = decodeURIComponent(bucketSegment); key = decoder.decode(fromBase64(decodeURIComponent(objectSegment))); }
  catch { fail(400, 'invalid_multipart_path'); }
  keyCheck(key);
  const token = request.headers.get('Authorization')?.match(/^UpToken\s+(\S+)$/i)?.[1];
  const policy = verify(env, token, key);
  if (bucket !== policy.bucket) fail(403, 'bucket_mismatch');
  const state = env.BRIDGE_STATE;
  if (!id) {
    if (request.method !== 'POST') fail(405, 'method_not_allowed');
    const uploadId = crypto.randomUUID();
    const expireAt = Math.min(policy.deadline, time() + SESSION_SECONDS);
    await state.put(`uploads/${uploadId}/session`, JSON.stringify({ bucket, key, expireAt }));
    return json({ uploadId, expireAt });
  }
  const prefix = `uploads/${id}/`;
  const session = await storedJson(env, `${prefix}session`);
  if (!session || session.expireAt <= time() || session.key !== key || session.bucket !== bucket) fail(404, 'upload_not_found');
  if (request.method === 'POST' && !part) {
    const previous = await storedJson(env, `${prefix}done`);
    if (previous) return accepted(previous);
  } else if (await state.head(`${prefix}done`)) fail(409, 'upload_already_completed');
  if (request.method === 'PUT' && part) {
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PARTS) fail(400, 'invalid_part_number');
    const data = await readBody(request, MAX_FILE);
    if (!data.length) fail(400, 'empty_part');
    const md5 = hash('md5', data);
    const etag = hash('sha256', data);
    // Content-addressed keys keep a concurrent retry from replacing a referenced part.
    await state.put(`${prefix}part/${n}/${etag}`, data, { customMetadata: { etag } });
    return json({ etag, md5 });
  }
  if (request.method !== 'POST' || part) fail(405, 'method_not_allowed');
  let complete;
  try { complete = JSON.parse(decoder.decode(await readBody(request, 16384))); }
  catch (e) { if (e instanceof Failure) throw e; fail(400, 'invalid_parts_json'); }
  const parts = complete?.parts;
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS || parts.some((p, i) =>
    !p || !Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > MAX_PARTS ||
    (i > 0 && parts[i-1].partNumber >= p.partNumber) || typeof p.etag !== 'string' || !/^[a-f0-9]{64}$/.test(p.etag))) fail(400, 'invalid_parts');
  const lock = `${prefix}lock`;
  const claimed = await state.put(lock, '1', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
  if (!claimed) fail(409, 'upload_completion_in_progress');
  try {
    const previous = await storedJson(env, `${prefix}done`);
    if (previous) return accepted(previous);
    const chunks = [], staged = [];
    let size = 0;
    for (const { partNumber, etag } of parts) {
      const partKey = `${prefix}part/${partNumber}/${etag}`;
      const obj = await state.head(partKey);
      if (!obj) fail(400, 'part_not_found');
      if (staged.length + 1 < parts.length && obj.size < MiB) fail(400, 'non_final_part_too_small');
      size += obj.size;
      if (size > MAX_FILE) fail(413, 'file_too_large');
      staged.push(partKey);
    }
    for (const partKey of staged) {
      const obj = await state.get(partKey);
      if (!obj) fail(400, 'part_not_found');
      chunks.push(new Uint8Array(await obj.arrayBuffer()));
    }
    const record = await persist(env, key, Buffer.concat(chunks, size), complete.mimeType, policy);
    await state.put(`${prefix}done`, JSON.stringify(record));
    await state.delete(staged).catch(() => {});
    return accepted(record);
  } finally { await state.delete(lock).catch(() => {}); }
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/_bridge/health') return json({ service: 'kodo-to-kvault', configured: Boolean(env.BRIDGE_STATE && env.KVAULT_TOKEN && env.KVAULT_API_ENDPOINT) });
      if (env.BRIDGE_STATE?.idFromName) env = { ...env, BRIDGE_STATE: bridgeState(env.BRIDGE_STATE) };
      const isWrite = ['POST', 'PUT', 'DELETE'].includes(request.method);
      const mp = url.pathname.match(route);
      if (mp && isWrite) return await multipart(request, env, mp);
      if (env.ENABLE_LEGACY_S3 === 'true' && request.headers.get('Authorization')?.startsWith('Bearer ') && env.LEGACY_S3_TOKEN &&
          safeEqual(Buffer.from(request.headers.get('Authorization').slice(7)), Buffer.from(env.LEGACY_S3_TOKEN))) return await legacyS3.fetch(request, env);
      if (request.method === 'POST' && url.pathname === '/') return await uploadForm(request, env);
      if (['GET', 'HEAD'].includes(request.method)) {
        if (url.pathname === '/') return new Response(null, { status: 200 });
        if (!env.BRIDGE_STATE) fail(503, 'bridge_configuration_missing');
        let key;
        try { key = decodeURIComponent(url.pathname.slice(1)); } catch { fail(400, 'invalid_object_key'); }
        keyCheck(key);
        const record = await storedJson(env, keyPath(key));
        if (!record) fail(404, 'object_not_found');
        return new Response(null, { status: 302, headers: { Location: targetUrl(env, record.url), 'Cache-Control': 'no-store' } });
      }
      fail(405, 'method_not_allowed');
    } catch (e) {
      return e instanceof Failure ? json({ error: e.message }, e.status) : json({ error: 'bridge_storage_or_internal_error' }, 503);
    }
  },
};
