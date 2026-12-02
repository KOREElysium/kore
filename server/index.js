// KORE server: serves the site, reads the vault, pools and dark pool from Elysium for /api/stats,
// and (optionally) relays shielded claims and dark pool orders so a fresh address needs no gas.
// It holds no user funds and keeps no ledger: every number comes from the chain.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, DARK_ABI, ZERO_MEMO } from '../client/abi.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), CLIENT = path.join(ROOT, 'client');
const PORT = +(process.env.PORT || 8350);
const CHAIN_ID = +(process.env.CHAIN_ID || 99901);
const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const EXPLORER = process.env.EXPLORER || 'https://elysium.kinetiq.xyz/explorer';
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const dep = (() => { const f = path.join(ROOT, 'deployments', CHAIN_ID + '.json'); try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; } })();
const pick = (env, key) => (isAddr(process.env[env]) ? process.env[env] : dep[key] || '');
const VAULT = pick('VAULT_ADDR', 'vault'), POOL = pick('POOL_ADDR', 'pool'), HYPE_POOL = pick('HYPE_POOL_ADDR', 'hypePool'), DARK = pick('DARK_ADDR', 'dark'), ROUTER = pick('ROUTER_ADDR', 'router'), STAKING = pick('STAKING_ADDR', 'staking'), INBOX = pick('INBOX_ADDR', 'inbox'), INBOX_HYPE = pick('INBOX_HYPE_ADDR', 'inboxHype'), LOCK = pick('LOCK_ADDR', 'lock');
const KORE_MINT = isAddr(process.env.KORE_MINT) ? process.env.KORE_MINT : dep.kore || '0xbb91a61e741ffc1c34fc89cda423df4803064a48';
const X_URL = /^https:\/\/(x|twitter)\.com\/[A-Za-z0-9_]{1,15}$/.test(process.env.X_URL || '') ? process.env.X_URL : '';
const GH_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(process.env.GH_URL || '') ? process.env.GH_URL : 'https://github.com/KOREElysium/kore';
const RELAY_FEE = BigInt(process.env.RELAY_FEE || 500_000); // kUSD base units (6 dp): 0.50 kUSD
const RELAY_FEE_HYPE = BigInt(process.env.RELAY_FEE_HYPE || 20_000_000_000_000_000n); // HYPE wei: 0.02 HYPE

// Elysium's public RPC allows a few requests a second and refuses JSON-RPC batches. So: no batching, requests spaced
// RPC_GAP_MS apart, and every multi-value read goes through Multicall3 as a single eth_call.
const RPC_GAP_MS = +(process.env.RPC_GAP_MS ?? (CHAIN_ID === 99901 ? 280 : 0)), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class SpacedProvider extends ethers.JsonRpcProvider {
  #tail = Promise.resolve();
  _send(payload) { const run = () => super._send(payload), p = this.#tail.then(run, run); this.#tail = p.then(() => sleep(RPC_GAP_MS), () => sleep(RPC_GAP_MS)); return p; }
}
const provider = new SpacedProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
const MC_ADDR = '0xcA11bde05977b3631167028862bE2a173976CA11', mc = new ethers.Contract(MC_ADDR, ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'], provider);
let hasMc = null;
/** Read many view functions at once: calls = [[contract, 'fn', args?], ...]. One eth_call where Multicall3 exists. */
async function readMany(calls) {
  if (!calls.length) return [];
  if (hasMc === null) hasMc = (await provider.getCode(MC_ADDR)) !== '0x';
  if (!hasMc) return Promise.all(calls.map(([c, fn, args = []]) => c[fn](...args)));
  const out = await mc.aggregate3(calls.map(([c, fn, args = []]) => ({ target: c.target, allowFailure: false, callData: c.interface.encodeFunctionData(fn, args) })));
  return calls.map(([c, fn], i) => { const r = c.interface.decodeFunctionResult(fn, out[i].returnData); return r.length === 1 ? r[0] : r; });
}
const vault = VAULT ? new ethers.Contract(VAULT, VAULT_ABI, provider) : null;
const pool = POOL ? new ethers.Contract(POOL, POOL_ABI, provider) : null;
const hypePool = HYPE_POOL ? new ethers.Contract(HYPE_POOL, POOL_ABI, provider) : null;
const dark = DARK ? new ethers.Contract(DARK, DARK_ABI, provider) : null;
// The relayer key only pays gas. It never holds deposits or order funds.
const relayer = process.env.RELAYER_KEY && pool ? new ethers.NonceManager(new ethers.Wallet(process.env.RELAYER_KEY, provider)) : null;
const relayerAddr = relayer ? await relayer.getAddress() : '';

const addrs = {};
const config = () => ({ chainId: CHAIN_ID, chainHex: '0x' + CHAIN_ID.toString(16), rpcUrl: RPC_URL, explorer: EXPLORER, network: process.env.NETWORK || (CHAIN_ID === 99901 ? 'Elysium' : 'Local chain'), gas: 'HYPE',
  vault: VAULT, pool: POOL, hypePool: HYPE_POOL, dark: DARK, router: ROUTER, staking: STAKING, lock: LOCK, inbox: INBOX, inboxHype: INBOX_HYPE, kusd: addrs.kusd || '', usdc: addrs.usdc || '', whype: addrs.whype || '', sink: addrs.sink || '', period: addrs.period || 0,
  mint: KORE_MINT, x: X_URL, gh: GH_URL, relayer: relayerAddr, relayFee: RELAY_FEE.toString(), relayFeeHype: RELAY_FEE_HYPE.toString() });
let stats = { live: false }, statsAt = 0, pending = null;

const K = {}; // values fixed at deployment, read once
async function readStats() {
  if (!vault || !pool) return { live: false };
  if (!K.ready) {
    const c = [[vault, 'kusd'], [vault, 'usdc'], [vault, 'sink'], [vault, 'REDEEM_TOLL_BPS'], [pool, 'allDenoms'], [pool, 'RING_SIZE'], [pool, 'TOLL_BPS']];
    if (hypePool) c.push([hypePool, 'allDenoms']); if (dark) c.push([dark, 'hype'], [dark, 'period'], [dark, 'MAX_PER_SIDE']);
    const r = await readMany(c); [addrs.kusd, addrs.usdc, addrs.sink] = r; K.redeemBps = Number(r[3]); K.denoms = [...r[4]]; K.ringSize = Number(r[5]); K.poolBps = Number(r[6]); let i = 7;
    if (hypePool) K.hypeDenoms = [...r[i++]]; if (dark) { addrs.whype = r[i++]; addrs.period = Number(r[i++]); K.maxSide = Number(r[i++]); }
    K.kusd = new ethers.Contract(addrs.kusd, ERC20_ABI, provider); K.ready = true;
  }
  const blk = await provider.getBlock('latest'), period = addrs.period, cur = dark ? Math.floor(blk.timestamp / period) : 0;
  const c = [[vault, 'reserves'], [K.kusd, 'totalSupply'], [vault, 'surplus'], [vault, 'totalMinted'], [vault, 'totalRedeemed'], [vault, 'totalTolls'], [vault, 'totalSwept'], [pool, 'sealedValue'], [pool, 'totalDeposits'], [pool, 'totalWithdrawals'], ...K.denoms.map((d) => [pool, 'currentRing', [d]])];
  if (hypePool) c.push([hypePool, 'sealedValue'], [hypePool, 'totalDeposits'], [hypePool, 'totalWithdrawals'], ...K.hypeDenoms.map((d) => [hypePool, 'currentRing', [d]]));
  if (dark) c.push([dark, 'batchInfo', [cur]], [dark, 'batchInfo', [cur - 1]], [dark, 'totalVolumeUsd'], [dark, 'lastPrice'], [dark, 'lastSettledBatch'], [dark, 'orderCount']);
  const r = await readMany(c), s = (v) => v.toString(); let i = 0;
  const [reserves, supply, surplus, minted, redeemed, tolls, swept, sealed, deposits, withdrawals] = r.slice(0, 10); i = 10;
  const ids = r.slice(i, i + K.denoms.length); i += K.denoms.length;
  let h = null, hIds = [], d = null;
  if (hypePool) { h = r.slice(i, i + 3); i += 3; hIds = r.slice(i, i + K.hypeDenoms.length); i += K.hypeDenoms.length; }
  if (dark) d = r.slice(i, i + 6);
  const fills = await readMany([...K.denoms.map((x, j) => [pool, 'ringCount', [x, ids[j]]]), ...(hypePool ? K.hypeDenoms.map((x, j) => [hypePool, 'ringCount', [x, hIds[j]]]) : [])]);
  const ringsFor = (den, id, off) => den.map((x, j) => ({ denom: x.toString(), ring: Number(id[j]), filled: Number(fills[off + j]) }));
  const out = { live: true, block: blk.number, chainTime: blk.timestamp, at: Date.now(), reserves: s(reserves), supply: s(supply), surplus: s(surplus), backing: supply > 0n ? Number((reserves * 1_000_000n) / supply) / 1e6 : 1,
    minted: s(minted), redeemed: s(redeemed), tolls: s(tolls), swept: s(swept), sealed: s(sealed), deposits: Number(deposits), withdrawals: Number(withdrawals),
    ringSize: K.ringSize, redeemBps: K.redeemBps, poolBps: K.poolBps, rings: ringsFor(K.denoms, ids, 0) };
  if (hypePool) out.hype = { sealed: s(h[0]), deposits: Number(h[1]), withdrawals: Number(h[2]), rings: ringsFor(K.hypeDenoms, hIds, K.denoms.length) };
  if (dark) { const [open, rev, vol, last, lastB, count] = d;
    out.dark = { period, batch: cur, batchEndsAt: (cur + 1) * period, open: { buys: Number(open.buys), sells: Number(open.sells) }, revealing: { buys: Number(rev.buys), sells: Number(rev.sells) }, volumeUsd: s(vol), lastPrice: s(last), lastSettledBatch: Number(lastB), orders: Number(count), maxPerSide: K.maxSide }; }
  return out;
}
async function getStats() {
  if (Date.now() - statsAt < 8_000) return stats;
  pending ||= readStats().then((s) => { stats = s; statsAt = Date.now(); }).catch((e) => { stats = { ...stats, error: 'chain read failed' }; statsAt = Date.now() - 5_000; console.error('[stats]', e.shortMessage || e.message); }).finally(() => (pending = null));
  await pending; return stats;
}

// One transaction at a time keeps the relayer nonce in order.
let chain = Promise.resolve();
const big = (v, what) => { if (!/^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(String(v))) throw new Error('bad ' + what); return BigInt(v); };
const hex32 = (v, what) => { if (!/^0x[0-9a-fA-F]{64}$/.test(String(v))) throw new Error('bad ' + what); return v; };
const queue = (run) => { const p = chain.then(run, run); chain = p.catch(() => {}); return p; };
async function sendTx(contract, fn, args) {
  if (!relayer) throw new Error('this server does not relay; send the transaction from your own wallet');
  return queue(async () => { const w = contract.connect(relayer);
    try { await w[fn].staticCall(...args); } catch (e) { throw new Error(e.reason || e.shortMessage || 'the contract rejected this'); }
    try { const tx = await w[fn](...args); statsAt = 0; return { tx: tx.hash }; } catch (e) { relayer.reset(); throw new Error(e.shortMessage || 'could not send the transaction'); } });
}
function sigOf(b) {
  if (!Array.isArray(b.s) || b.s.length < 1 || b.s.length > 64 || !Array.isArray(b.image) || b.image.length !== 2) throw new Error('bad signature');
  return { denom: big(b.denom, 'denomination'), ringId: big(b.ringId, 'ring'), k: big(b.k, 'ring length'), fee: big(b.fee, 'fee'), c0: big(b.c0, 'signature'), s: b.s.map((v) => big(v, 'signature')), image: b.image.map((v) => big(v, 'key image')) };
}
const minFee = (hype) => (hype ? RELAY_FEE_HYPE : RELAY_FEE), feeText = (hype) => (hype ? ethers.formatEther(RELAY_FEE_HYPE) + ' HYPE' : ethers.formatUnits(RELAY_FEE, 6) + ' kUSD');
async function relayClaim(b) {
  if (!isAddr(b.to)) throw new Error('bad recipient');
  const hype = b.asset === 'hype', p = hype ? hypePool : pool; if (!p) throw new Error('that pool is not available');
  const q = sigOf(b); if (q.fee < minFee(hype)) throw new Error('relay fee is ' + feeText(hype));
  return sendTx(p, 'withdraw', [q.denom, q.ringId, q.k, b.to, relayerAddr, q.fee, q.c0, q.s, q.image, ZERO_MEMO]);
}
async function relayOrder(b) {
  if (!dark) throw new Error('the dark pool is not available');
  const buy = b.buy === true, q = sigOf(b); if (q.fee < minFee(!buy)) throw new Error('relay fee is ' + feeText(!buy));
  return sendTx(dark, 'place', [buy, q.denom, q.ringId, q.k, relayerAddr, q.fee, q.c0, q.s, q.image, hex32(b.commitment, 'commitment')]);
}
async function relayReveal(b) {
  if (!dark) throw new Error('the dark pool is not available'); if (!isAddr(b.recipient)) throw new Error('bad recipient');
  return sendTx(dark, 'reveal', [big(b.id, 'order'), big(b.limit, 'limit'), b.recipient, hex32(b.salt, 'salt')]);
}

// Keeper: settle finished batches and pay out revealed orders, so traders do not have to come back a third time.
// Both calls are open to anyone; this only saves users the gas.
async function keeper() {
  if (!dark || !relayer) return;
  try { const period = addrs.period || Number(await dark.period()), cur = Math.floor((await provider.getBlock('latest')).timestamp / period);
    const bs = [8, 7, 6, 5, 4, 3, 2].map((n) => cur - n), infos = await readMany(bs.map((b) => [dark, 'batchInfo', [b]]));
    for (let j = 0; j < bs.length; j++) { let info = infos[j]; const b = bs[j]; if (!info.ids.length) continue;
      if (!info.settled) { await sendTx(dark, 'settle', [b]).then((r) => provider.waitForTransaction(r.tx)).catch(() => {}); info = await dark.batchInfo(b); if (!info.settled) continue; }
      const os = await readMany([...info.ids].map((id) => [dark, 'orders', [id]]));
      for (let n = 0; n < os.length; n++) if (os[n].revealed && !os[n].closed) await sendTx(dark, 'payout', [info.ids[n]]).then((r) => provider.waitForTransaction(r.tx)).catch(() => {}); }
  } catch (e) { console.error('[keeper]', e.shortMessage || e.message); }
}
// Sweeper: redeem tolls sit in the vault as surplus until someone calls sweep, which sends them to the toll address
// (the staking contract). Anyone can call it; the relayer does so whenever at least SWEEP_MIN has built up.
const SWEEP_MIN = BigInt(process.env.SWEEP_MIN || 1_000_000); // USDC base units: 1.00 USDC
async function sweeper() { if (!vault || !relayer) return; try { if ((await vault.surplus()) >= SWEEP_MIN) await sendTx(vault, 'sweep', []).then((r) => provider.waitForTransaction(r.tx)); } catch (e) { console.error('[sweeper]', e.shortMessage || e.message); } }
if (vault && relayer) setInterval(sweeper, +(process.env.SWEEP_MS || (CHAIN_ID === 99901 ? 300_000 : 20_000)));
if (dark && relayer) { let busy = false; setInterval(async () => { if (busy) return; busy = true; await keeper(); busy = false; }, +(process.env.KEEPER_MS || (CHAIN_ID === 99901 ? 30_000 : 15_000))); }

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };
const PAGES = { '/': 'index.html', '/app': 'app.html', '/docs': 'docs.html' };
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const relayReclaim = async (b) => { if (!dark) throw new Error('the dark pool is not available'); if (!isAddr(b.recipient)) throw new Error('bad recipient'); return sendTx(dark, 'reclaim', [big(b.id, 'order'), big(b.limit, 'limit'), b.recipient, hex32(b.salt, 'salt')]); };
const hits = new Map(), POSTS = { '/api/relay': relayClaim, '/api/dark/place': relayOrder, '/api/dark/reveal': relayReveal, '/api/dark/reclaim': relayReclaim };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x').pathname;
  try {
    if (u === '/api/config') { await getStats().catch(() => {}); return json(res, 200, config()); }
    if (u === '/api/stats') return json(res, 200, await getStats());
    if (POSTS[u] && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '', now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 60_000);
      if (h.length >= 12) return json(res, 429, { error: 'slow down: try again in a minute' }); h.push(now); hits.set(ip, h); if (hits.size > 5000) hits.clear();
      let body = ''; for await (const c of req) { body += c; if (body.length > 20_000) return json(res, 413, { error: 'too large' }); }
      try { return json(res, 200, await POSTS[u](JSON.parse(body || '{}'))); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (u.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    const rel = PAGES[u] || u.slice(1), file = path.normalize(path.join(CLIENT, rel));
    if (!file.startsWith(CLIENT)) { res.writeHead(403); return res.end(); }
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': file.includes('vendor') ? 'public, max-age=86400' : 'no-cache' }); res.end(data);
  } catch {
    try { const data = await readFile(path.join(CLIENT, '404.html')); res.writeHead(404, { 'content-type': TYPES['.html'] }); res.end(data); } catch { res.writeHead(404); res.end('not found'); }
  }
}).listen(PORT, () => console.log(`KORE on :${PORT} · chain ${CHAIN_ID} · vault ${VAULT || 'not set'} · pool ${POOL || 'not set'} · dark pool ${DARK || 'not set'} · relayer ${relayerAddr || 'off'}`));
