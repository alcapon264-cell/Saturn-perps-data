import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImgProxy, parseTarget, hostAllowed } from '../src/img-proxy.js';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const mk = (map) => async (url) => {
  const r = map[url];
  if (!r) return { status: 404, ok: false, headers: new Map(), body: [] };
  const h = new Map(Object.entries(r.headers || { 'content-type': 'image/png' }));
  return { status: r.status || 200, ok: (r.status || 200) < 300, headers: { get: k => h.get(k.toLowerCase()) ?? null }, body: (async function* () { yield r.body || png; })() };
};

test('allow-list: only https image hosts, no IPs, ports or credentials', () => {
  assert.ok(parseTarget('https://ipfs.io/ipfs/Qmabc'));
  assert.ok(parseTarget('https://dd.dexscreener.com/ds-data/tokens/solana/x.png'));
  assert.equal(parseTarget('http://ipfs.io/x'), null);
  assert.equal(parseTarget('https://evil.com/x.png'), null);
  assert.equal(parseTarget('https://ipfs.io.evil.com/x.png'), null);
  assert.equal(parseTarget('https://127.0.0.1/x.png'), null);
  assert.equal(parseTarget('https://169.254.169.254/latest'), null);
  assert.equal(parseTarget('https://ipfs.io:8080/x'), null);
  assert.equal(parseTarget('https://user:pw@ipfs.io/x'), null);
  assert.equal(parseTarget('https://localhost/x'), null);
  assert.equal(hostAllowed('metadata.google.internal'), false);
});

test('fetches once, then serves from cache', async () => {
  let n = 0; const u = 'https://ipfs.io/ipfs/Qm1';
  const base = mk({ [u]: {} });
  const p = createImgProxy({ fetchImpl: async (...a) => { n++; return base(...a); } });
  const a = await p.get(u), b = await p.get(u);
  assert.equal(a.type, 'image/png'); assert.equal(b.bytes.length, png.length); assert.equal(n, 1);
});

test('rejects non-image, svg, oversize, and caches failures briefly', async () => {
  let n = 0;
  const m = { 'https://ipfs.io/a': { headers: { 'content-type': 'text/html' } }, 'https://ipfs.io/b': { headers: { 'content-type': 'image/svg+xml' } }, 'https://ipfs.io/c': { headers: { 'content-type': 'image/png', 'content-length': '9999999' } } };
  const base = mk(m); const p = createImgProxy({ fetchImpl: async (...a) => { n++; return base(...a); } });
  for (const k of ['a', 'b', 'c']) assert.equal(await p.get('https://ipfs.io/' + k), null);
  const before = n; await p.get('https://ipfs.io/a'); assert.equal(n, before);
  assert.deepEqual(await p.get('https://evil.com/x.png'), { bad: true });
});

test('redirect only to allow-listed hosts', async () => {
  const m = { 'https://ipfs.io/r1': { status: 302, headers: { location: 'https://evil.com/x.png' } }, 'https://ipfs.io/r2': { status: 302, headers: { location: 'https://dweb.link/ipfs/Qm2' } }, 'https://dweb.link/ipfs/Qm2': {} };
  const p = createImgProxy({ fetchImpl: mk(m) });
  assert.equal(await p.get('https://ipfs.io/r1'), null);
  assert.equal((await p.get('https://ipfs.io/r2')).type, 'image/png');
});

test('cache total stays under the cap', async () => {
  const big = Buffer.alloc(1000, 1); const m = {};
  for (let i = 0; i < 50; i++) m['https://ipfs.io/i' + i] = { body: big };
  const p = createImgProxy({ fetchImpl: mk(m), maxTotal: 10000 });
  for (let i = 0; i < 50; i++) await p.get('https://ipfs.io/i' + i);
  assert.ok(p.stats().bytes <= 10000);
});
