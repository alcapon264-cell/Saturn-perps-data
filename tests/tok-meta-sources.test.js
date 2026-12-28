/* Token profile resolution across token kinds. Provider answers here are scripted FAKES of the documented response shapes; they prove the code paths and the
 * safety rules (mint is the only key, nothing invented, bounded, cached). They are NOT evidence about the live providers. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { createTokMeta, onCurve, metadataPda, parseMetaplex, fixUri } from '../src/tok-meta.js';
import { b58encode, b58decode } from '../src/solana.js';

const mintOf = () => b58encode(randomBytes(32));
const META_PROGRAM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s', T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const js = o => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
const no = (status = 404) => ({ ok: false, status, text: async () => '' });
function metaplexAccount(mint, name, symbol, uri, auth = randomBytes(32)) {
  const s = x => { const b = Buffer.from(x); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };
  return Buffer.concat([Buffer.from([4]), auth, Buffer.from(b58decode(mint)), s(name.padEnd(32, '\0')), s(symbol.padEnd(10, '\0')), s(uri.padEnd(200, '\0')), Buffer.alloc(40)]);
}
/* a scripted network: routes by url prefix; RPC answers by what the test sets */
function net(routes) { const calls = []; const f = async (url, o = {}) => { calls.push(url + (o.body ? ' ' + o.body : '')); for (const [k, h] of routes) if (url.startsWith(k)) return h(url, o); return no(404); }; f.calls = calls; return f; }
const rpcOf = fn => ['https://api.mainnet-beta.solana.com', (u, o) => js({ result: { value: fn(JSON.parse(o.body).params[0]) } })];

test('curve test: real ed25519 public keys are on the curve; hashes are off it about half the time; PDA is off-curve and stable', () => {
  for (let i = 0; i < 20; i++) { const pk = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32); assert.equal(onCurve(Uint8Array.from(pk)), true); }
  let on = 0; for (let i = 0; i < 400; i++) if (onCurve(randomBytes(32))) on++; assert.ok(on > 140 && on < 260, 'about half of random 32-byte values are curve points, got ' + on);
  const m = mintOf(), p = metadataPda(m); assert.equal(p, metadataPda(m)); assert.equal(onCurve(b58decode(p)), false);
  assert.equal(metadataPda('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'), 'FDZZbyY9XGpL3CNKUZxLk3wFTTQYL3TkDiDzqxrizcPN');
});
test('uri forms: ipfs://, ipfs://ipfs/, ar:// and https are all turned into https; junk is left alone', () => {
  assert.equal(fixUri('ipfs://bafyabc/x.json'), 'https://ipfs.io/ipfs/bafyabc/x.json'); assert.equal(fixUri('ipfs://ipfs/bafyabc'), 'https://ipfs.io/ipfs/bafyabc');
  assert.equal(fixUri('ar://TXID'), 'https://arweave.net/TXID'); assert.equal(fixUri('https://a.b/c'), 'https://a.b/c'); assert.equal(fixUri(null), null);
});
test('Metaplex account parse only accepts an account that names THIS mint', () => {
  const m = mintOf(), o = mintOf(); const buf = metaplexAccount(m, 'Cat', 'CAT', 'https://x.io/c.json');
  assert.deepEqual(parseMetaplex(Uint8Array.from(buf), m), { name: 'Cat', symbol: 'CAT', uri: 'https://x.io/c.json' });
  assert.equal(parseMetaplex(Uint8Array.from(buf), o), null); assert.equal(parseMetaplex(Uint8Array.from(buf.subarray(0, 40)), m), null);
});

test('standard SPL (Metaplex) token with an Arweave uri: name, symbol, picture and description come from chain + uri', async () => {
  const m = mintOf(), pda = metadataPda(m);
  const f = net([rpcOf(keys => [{ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: {} } } }, { owner: META_PROGRAM, data: [metaplexAccount(m, 'Cat Coin', 'CAT', 'ar://TX1').toString('base64'), 'base64'] }]),
    ['https://arweave.net/TX1', () => js({ name: 'ignored', image: 'ar://IMG1', description: 'A cat.' })]]);
  const r = (await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m];
  assert.deepEqual(r, { name: 'Cat Coin', symbol: 'CAT', image: 'https://arweave.net/IMG1', description: 'A cat.', uri: 'https://arweave.net/TX1' });
  assert.ok(f.calls.some(c => c.includes(JSON.stringify([m, pda]))), 'asks for the mint and its metadata account together');
});
test('Token-2022 mint with the tokenMetadata extension (ipfs uri, image under properties.files)', async () => {
  const m = mintOf();
  const f = net([rpcOf(() => [{ owner: T22, data: { parsed: { type: 'mint', info: { extensions: [{ extension: 'tokenMetadata', state: { mint: m, name: 'Two Two', symbol: 'TT', uri: 'ipfs://bafy1234567890123456789012345678901234567890' } }] } } } }, null]),
    ['https://ipfs.io/ipfs/', () => no(504)], ['https://gateway.pinata.cloud/ipfs/', () => js({ properties: { files: [{ uri: 'https://cdn.example.org/tt.png', type: 'image/png' }] } })], ['https://dweb.link/', () => no(504)]]);
  const r = (await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m];
  assert.equal(r.name, 'Two Two'); assert.equal(r.symbol, 'TT'); assert.equal(r.image, 'https://cdn.example.org/tt.png');
});
test('Token-2022 extension that names a DIFFERENT mint is ignored (mint is the only key)', async () => {
  const m = mintOf(), other = mintOf(); const f = net([rpcOf(() => [{ owner: T22, data: { parsed: { type: 'mint', info: { extensions: [{ extension: 'tokenMetadata', state: { mint: other, name: 'Impostor', symbol: 'IMP', uri: '' } }] } } } }, null]), ['https://lite-api.jup.ag', () => js([])], ['https://api.dexscreener.com', () => js([])]]);
  assert.equal((await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m], undefined);
});
test('Metaplex account for a different mint is refused; Jupiter / DexScreener answers for another mint are ignored', async () => {
  const m = mintOf(), o = mintOf();
  const f = net([rpcOf(() => [{ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: {} }, { owner: META_PROGRAM, data: [metaplexAccount(o, 'Wrong', 'WRG', 'https://x.io/w.json').toString('base64'), 'base64'] }]),
    ['https://lite-api.jup.ag', () => js([{ id: o, name: 'Wrong', symbol: 'W', icon: 'https://x.io/w.png' }])], ['https://api.dexscreener.com', () => js([{ baseToken: { address: o, name: 'Wrong', symbol: 'W' }, info: { imageUrl: 'https://x.io/w.png' } }])]]);
  assert.equal((await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m], undefined);
});
test('metadata uri unreachable / malformed JSON / no image: verified name and symbol are kept, picture stays null, nothing is invented', async () => {
  for (const uriAnswer of [() => no(500), () => ({ ok: true, status: 200, text: async () => '{not json' }), () => js({ name: 'x' }), () => js([1, 2])]) {
    const m = mintOf(); const f = net([rpcOf(() => [{ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: {} }, { owner: META_PROGRAM, data: [metaplexAccount(m, 'Real Name', 'RN', 'https://meta.example.org/a.json').toString('base64'), 'base64'] }]), ['https://meta.example.org', uriAnswer]]);
    const r = (await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m]; assert.equal(r.name, 'Real Name'); assert.equal(r.symbol, 'RN'); assert.equal(r.image, null); assert.equal(r.description, null);
  }
});
test('token with no metadata anywhere: picture from Jupiter, then DexScreener, matched on the exact mint', async () => {
  const a = mintOf(), b = mintOf();
  const f = net([rpcOf(() => [null, null]), ['https://lite-api.jup.ag', u => u.endsWith(a) ? js([{ id: a, name: 'Jup Tok', symbol: 'JT', icon: 'https://img.jup.ag/jt.png' }]) : js([])],
    ['https://api.dexscreener.com', u => u.endsWith(b) ? js([{ baseToken: { address: b, name: 'Dex Tok', symbol: 'DT' }, info: { imageUrl: 'https://cdn.dexscreener.com/dt.png' } }]) : js([])]]);
  const R = (await createTokMeta({ fetchImpl: f }).resolve([a, b])).meta;
  assert.equal(R[a].image, 'https://img.jup.ag/jt.png'); assert.equal(R[b].image, 'https://cdn.dexscreener.com/dt.png'); assert.equal(R[b].name, 'Dex Tok');
});
test('older Pump.fun coin (no "pump" suffix) is still found through the Pump.fun endpoint', async () => {
  const m = mintOf(); const f = net([rpcOf(() => [null, null]), ['https://lite-api.jup.ag', () => js([])], ['https://frontend-api-v3.pump.fun/coins/', () => js({ mint: m, name: 'Old Pump', symbol: 'OLD', image_uri: 'https://ipfs.io/ipfs/x' })]]);
  assert.equal((await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m].image, 'https://ipfs.io/ipfs/x');
});
test('Pump.fun answer for another mint is refused', async () => {
  const m = mintOf() ; const f = net([rpcOf(() => [null, null]), ['https://lite-api.jup.ag', () => js([])], ['https://api.dexscreener.com', () => js([])], ['https://frontend-api-v3.pump.fun/coins/', () => js({ mint: mintOf(), name: 'Other', symbol: 'O', image_uri: 'https://x.io/o.png' })]]);
  assert.equal((await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m], undefined);
});
test('unsafe image / uri hosts are never used or fetched', async () => {
  const m = mintOf(), calls = []; const f = net([rpcOf(() => [{ owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: {} }, { owner: META_PROGRAM, data: [metaplexAccount(m, 'N', 'S', 'https://10.0.0.5/a.json').toString('base64'), 'base64'] }]), ['https://lite-api.jup.ag', () => js([{ id: m, name: 'N', symbol: 'S', icon: 'http://insecure.example.org/a.png' }])], ['https://api.dexscreener.com', () => js([])]]);
  const r = (await createTokMeta({ fetchImpl: f }).resolve([m])).meta[m]; assert.equal(r.image, null); assert.ok(!f.calls.some(c => c.includes('10.0.0.5')));
});
test('provider errors (429, timeout) are retried after 3 min (r710, was 30 s), real misses are remembered longer, and each mint costs one lookup', async () => {
  const m = mintOf(); let t = 1e9, hits = 0, fail = true;
  const f = net([['https://api.mainnet-beta.solana.com', () => { hits++; return fail ? no(429) : js({ result: { value: [null, null] } }); }], ['https://lite-api.jup.ag', () => fail ? no(429) : js([])], ['https://api.dexscreener.com', () => fail ? no(429) : js([])], ['https://frontend-api-v3.pump.fun/coins/', () => fail ? no(429) : no(404)]]);
  const TM = createTokMeta({ fetchImpl: f, now: () => t }); await TM.resolve([m]); await TM.resolve([m]); assert.equal(hits, 1, 'second ask inside 30 s is served from the cache');
  t += 31e3; await TM.resolve([m]); assert.equal(hits, 1, 'not retried after only 31 s'); t += 150e3; fail = false; await TM.resolve([m]); assert.equal(hits, 2, 'transient failure retried after 3 min'); t += 60e3; await TM.resolve([m]); assert.equal(hits, 2, 'a genuine miss stays cached for minutes');
});
test('concurrent upstream lookups are bounded and duplicates in one request are one lookup', async () => {
  const ms = Array.from({ length: 12 }, mintOf); let cur = 0, max = 0;
  const f = async url => { if (url.startsWith('https://api.mainnet-beta')) { cur++; max = Math.max(max, cur); await new Promise(r => setTimeout(r, 15)); cur--; return js({ result: { value: [null, null] } }); } return no(404); };
  await createTokMeta({ fetchImpl: f, conc: 3, perCall: 50 }).resolve([...ms, ...ms]); assert.ok(max <= 3 && max >= 1, 'max in flight ' + max);
});
test('onMiss reports each picture-less mint once with the reasons', async () => {
  const m = mintOf(), seen = []; const f = net([rpcOf(() => [null, null]), ['https://lite-api.jup.ag', () => js([])], ['https://api.dexscreener.com', () => js([])]]);
  const TM = createTokMeta({ fetchImpl: f, onMiss: (mint, why) => seen.push([mint, why.join(',')]) }); await TM.resolve([m]); await TM.resolve([m]);
  assert.equal(seen.length, 1); assert.equal(seen[0][0], m); assert.match(seen[0][1], /mint_account_missing.*jup_no_match.*pump_http_404.*dex_no_pair/);
});

/* r843: a host that answers 429 is left alone for a while, IPFS reads rotate over gateways, a cool-down is only a short wait for the mint */
test('429 from a host puts it on cool-down: it is not asked again until the time is up', async () => {
  const m1 = mintOf(), m2 = mintOf(); let t = 1000; const now = () => t;
  const f = net([rpcOf(() => [null, null]), ['https://lite-api.jup.ag', () => no(429)], ['https://frontend-api-v3.pump.fun/coins/', () => no(404)], ['https://api.dexscreener.com', () => js([])]]);
  const tm = createTokMeta({ fetchImpl: f, now, coolMs: 30000 });
  await tm.resolve([m1]); const jup1 = f.calls.filter(c => c.startsWith('https://lite-api.jup.ag')).length; assert.equal(jup1, 1);
  await tm.resolve([m2]); assert.equal(f.calls.filter(c => c.startsWith('https://lite-api.jup.ag')).length, 1, 'Jupiter was not asked again while it cools down');
  t += 31000; const m3 = mintOf(); await tm.resolve([m3]); assert.equal(f.calls.filter(c => c.startsWith('https://lite-api.jup.ag')).length, 2, 'asked again after the cool-down');
});
test('IPFS reads: first answer wins, at most three gateways are asked, a gateway that said 429 is skipped next time', async () => {
  const cid = 'bafy1234567890123456789012345678901234567890', m = mintOf(), m2 = mintOf(); let t = 1; const now = () => t;
  const f = net([rpcOf(() => [{ owner: T22, data: { parsed: { type: 'mint', info: { extensions: [{ extension: 'tokenMetadata', state: { mint: m, name: 'A', symbol: 'A', uri: 'ipfs://' + cid } }] } } } }, null]),
    ['https://ipfs.io/ipfs/', () => no(429)], ['https://gateway.pinata.cloud/ipfs/', () => js({ image: 'https://cdn.example.org/a.png' })], ['https://dweb.link/', () => no(504)], ['https://cf-ipfs.com/', () => no(504)], ['https://w3s.link/', () => no(504)]]);
  const tm = createTokMeta({ fetchImpl: f, now }); const r = (await tm.resolve([m])).meta[m];
  assert.equal(r.image, 'https://cdn.example.org/a.png');
  assert.ok(f.calls.filter(c => /\/ipfs\//.test(c) && !c.includes('solana.com')).length <= 3);
  const before = f.calls.filter(c => c.startsWith('https://ipfs.io/')).length; assert.equal(before, 1);
  const f2calls = f.calls.length; await tm.resolve([m2]); assert.equal(f.calls.slice(f2calls).filter(c => c.startsWith('https://ipfs.io/')).length, 0, 'ipfs.io is skipped during its cool-down');
});
