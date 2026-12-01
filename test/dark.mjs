// Dark pool end-to-end: sealed orders funded from shielded notes, reveal, one clearing price, payouts.
// Real contracts on a local anvil chain with real ring signatures; time is moved with evm_increaseTime.
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { spawn } from 'node:child_process';
import { ethers } from 'ethers';
import * as L from '../client/lsag.js';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, DARK_ABI, WHYPE_ABI, WITHDRAW_TYPES, ZERO_MEMO } from '../client/abi.js';
import { deployAll, startAnvil, hash5 } from '../scripts/lib.mjs';

const RPC_PORT = 8571, CHAIN = 31337, U = 1_000_000n, E18 = 10n ** 18n, PERIOD = 60;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const coder = ethers.AbiCoder.defaultAbiCoder(), near = (a, b, tol) => (a > b ? a - b : b - a) <= tol;

const anvil = await startAnvil(RPC_PORT, CHAIN);
let web;
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, alice, sinkS, relayerS] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i))), A = (s) => s.getAddress(), sink = await A(sinkS), me = await A(alice);
  const d = await deployAll(deployer, { usdc: null, whype: null, sink, period: PERIOD });
  const send = async (p) => (await p).wait();
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], alice), kusd = new ethers.Contract(d.kusd, ERC20_ABI, alice), whype = new ethers.Contract(d.whype, [...ERC20_ABI, ...WHYPE_ABI], alice);
  const vault = new ethers.Contract(d.vault, VAULT_ABI, alice), uPool = new ethers.Contract(d.pool, POOL_ABI, alice), hPool = new ethers.Contract(d.hypePool, POOL_ABI, alice), dark = new ethers.Contract(d.dark, DARK_ABI, relayerS);
  await send(usdc.mint(me, 100_000n * U)); await send(usdc.approve(d.vault, ethers.MaxUint256)); await send(vault.mint(50_000n * U, me)); await send(kusd.approve(d.pool, ethers.MaxUint256));
  await send(whype.deposit({ value: 200n * E18 })); await send(whype.approve(d.hypePool, ethers.MaxUint256));
  const UD = 100n * U, HD = E18, UNET = UD - (UD * 30n) / 10000n, HNET = HD - (HD * 30n) / 10000n; // amounts that reach the dark pool after the 0.30% pool toll
  const seal = async (pool, denom) => { const x = L.randScalar(), p = L.pubOf(x); await send(pool.deposit(denom, p[0], p[1])); return x; };
  const fresh = () => ethers.Wallet.createRandom().address;
  const now = async () => (await provider.getBlock('latest')).timestamp;
  const toNextBatch = async () => { const t = await now(), next = (Math.floor(t / PERIOD) + 1) * PERIOD + 1; await provider.send('evm_setNextBlockTimestamp', [next]); await provider.send('evm_mine', []); return Number(await dark.currentBatch()); };
  const sign = async (pool, poolAddr, denom, x, { to, rel = ethers.ZeroAddress, fee = 0n, memo }) => { const p = L.pubOf(x), loc = await pool.locate(p[0], p[1]), r = await pool.ring(loc[1], loc[2]), ring = r.xs.map((v, i) => [v, r.ys[i]]), k = BigInt(ring.length);
    const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, poolAddr, denom, loc[2], k, to, rel, fee, memo]))), sig = L.sign({ m, x, ring, h: [r.hx, r.hy], hash5 }); return { ringId: loc[2], k, sig }; };
  const order = async (buy, x, limit, o = {}) => { const recipient = o.recipient || fresh(), salt = ethers.hexlify(ethers.randomBytes(32)), commitment = ethers.keccak256(coder.encode(['uint256', 'address', 'bytes32'], [limit, recipient, salt]));
    const pool = buy ? uPool : hPool, poolAddr = buy ? d.pool : d.hypePool, denom = buy ? UD : HD, s = await sign(pool, poolAddr, denom, x, { to: d.dark, memo: commitment });
    const args = [buy, denom, s.ringId, s.k, ethers.ZeroAddress, 0n, s.sig.c0, s.sig.s, s.sig.image, o.swapCommitment || commitment], id = Number(await dark.orderCount());
    if (o.dry) return { args, limit, recipient, salt, commitment }; await send(dark.place(...args)); return { id, limit, recipient, salt, commitment, buy }; };
  const reveal = (o) => send(dark.reveal(o.id, o.limit, o.recipient, o.salt));
  const P = (usd) => BigInt(Math.round(usd * 1e6)); // price: kUSD base units per 1 HYPE

  console.log('placing sealed orders');
  const notes = { u: [], h: [] }; for (let i = 0; i < 8; i++) notes.u.push(await seal(uPool, UD)); for (let i = 0; i < 6; i++) notes.h.push(await seal(hPool, HD));
  ok((await dark.period()) === BigInt(PERIOD) && (await dark.usdPool()) === d.pool && (await dark.hypePool()) === d.hypePool, 'the dark pool is wired to both shielded pools');
  const b0 = await toNextBatch();
  const hij = await order(true, notes.u[0], P(32), { dry: true }), other = ethers.id('attacker order');
  ok(await reverts(dark.place(...hij.args.slice(0, 9), other), 'invalid ring signature'), 'swapping the order hash on a signed placement is rejected');
  ok(await reverts(uPool.connect(relayerS).withdraw(...hij.args.slice(1, 4), d.dark, ...hij.args.slice(4)), 'for the recipient to execute'), 'the funding signature cannot be used to push funds in without an order');
  const B1 = await order(true, notes.u[0], P(32)), B2 = await order(true, notes.u[1], P(30)), B3 = await order(true, notes.u[2], P(28));
  const S1 = await order(false, notes.h[0], P(29)), S2 = await order(false, notes.h[1], P(31)), NR = await order(true, notes.u[3], P(40));
  const o1 = await dark.orders(B1.id);
  ok(o1.amount === UNET && o1.buy && !o1.revealed && o1.limit === 0n && o1.recipient === ethers.ZeroAddress, 'a placed order shows its side and size but no price and no recipient');
  ok((await kusd.balanceOf(d.dark)) === 4n * UNET && (await whype.balanceOf(d.dark)) === 2n * HNET, 'order funds sit in the dark pool contract');
  ok(await reverts(dark.place(...hij.args), 'already withdrawn'), 'a note cannot fund two orders');
  ok(await reverts(dark.reveal(B1.id, B1.limit, B1.recipient, B1.salt), 'outside the reveal window'), 'orders cannot be opened while their batch is still collecting');
  ok(await reverts(dark.settle(b0), 'reveal window still open'), 'a batch cannot be settled early');

  console.log('reveal');
  await toNextBatch();
  ok(await reverts(dark.reveal(B1.id, P(20), B1.recipient, B1.salt), 'does not match'), 'a reveal with a different price is rejected');
  ok(await reverts(dark.reveal(B1.id, B1.limit, me, B1.salt), 'does not match'), 'a reveal with a different recipient is rejected');
  for (const o of [B1, B2, B3, S1, S2]) await reveal(o);
  ok(await reverts(dark.reveal(B1.id, B1.limit, B1.recipient, B1.salt), 'already revealed'), 'an order is revealed once');
  ok(await reverts(dark.settle(b0), 'reveal window still open'), 'settlement waits for the reveal window to close');
  ok(await reverts(dark.payout(B1.id), 'not settled'), 'no payout before settlement');

  console.log('settle and pay');
  await toNextBatch();
  ok(await reverts(dark.reveal(NR.id, NR.limit, NR.recipient, NR.salt), 'outside the reveal window'), 'a late reveal is refused');
  await send(dark.settle(b0));
  const info = await dark.batchInfo(b0), price = P(31.5);
  ok(info.settled && info.price === price, `buys at 32/30/28 and sells at 29/31 clear at one price: ${Number(info.price) / 1e6}`);
  ok(info.demand === UNET && info.supply === 2n * HNET, 'only orders at or better than the price take part');
  ok(await reverts(dark.settle(b0), 'already settled'), 'a batch settles once');
  for (const o of [B1, B2, B3, S1, S2]) await send(dark.payout(o.id));
  const sv = (2n * HNET * price) / E18, hOut = await whype.balanceOf(B1.recipient);
  ok(near(hOut, (sv * E18) / price, 10n) && (await kusd.balanceOf(B1.recipient)) === UNET - sv, `the buyer at 32 gets ${ethers.formatEther(hOut)} HYPE at 31.5 and ${ethers.formatUnits(UNET - sv, 6)} kUSD back unfilled`);
  ok(near(await kusd.balanceOf(S1.recipient), (HNET * price) / E18, 2n) && near(await kusd.balanceOf(S2.recipient), (HNET * price) / E18, 2n), 'both sellers are paid at 31.5, better than their limits of 29 and 31');
  ok((await kusd.balanceOf(B2.recipient)) === UNET && (await kusd.balanceOf(B3.recipient)) === UNET && (await whype.balanceOf(B2.recipient)) === 0n, 'buyers below the price get their kUSD back in full');
  ok((await whype.balanceOf(S1.recipient)) === 0n, 'filled sellers have no HYPE left over');
  ok(await reverts(dark.payout(B1.id), 'already paid'), 'an order is paid once');
  ok(await reverts(dark.payout(NR.id), 'not revealed'), 'an unrevealed order takes no part in the auction');
  ok((await provider.getTransactionCount(B1.recipient)) === 0, 'recipients never sent a transaction');

  console.log('unrevealed orders');
  ok(await reverts(dark.reclaim(NR.id, P(41), NR.recipient, NR.salt), 'does not match'), 'reclaiming needs the order secret');
  const s0 = await kusd.balanceOf(sink); await send(dark.reclaim(NR.id, NR.limit, NR.recipient, NR.salt));
  ok((await kusd.balanceOf(NR.recipient)) === UNET - UNET / 100n && (await kusd.balanceOf(sink)) - s0 === UNET / 100n, 'the owner reclaims it less the 1% late penalty');
  ok(await reverts(dark.reclaim(NR.id, NR.limit, NR.recipient, NR.salt), 'nothing to reclaim'), 'it is reclaimed once');
  ok((await kusd.balanceOf(d.dark)) <= 4n && (await whype.balanceOf(d.dark)) <= 10n, 'after every payout the dark pool holds only rounding dust');

  console.log('more batches');
  const b1 = await toNextBatch(), X1 = await order(true, notes.u[4], P(25)), Y1 = await order(false, notes.h[2], P(27));
  ok(await reverts(dark.reclaim(X1.id, X1.limit, X1.recipient, X1.salt), 'reveal it instead'), 'an order cannot be pulled out before its reveal window');
  await toNextBatch(); await reveal(X1); await reveal(Y1); await toNextBatch(); await send(dark.settle(b1));
  ok((await dark.batchInfo(b1)).price === 0n, 'a batch where the buy is below the sell does not trade');
  await send(dark.payout(X1.id)); await send(dark.payout(Y1.id));
  ok((await kusd.balanceOf(X1.recipient)) === UNET && (await whype.balanceOf(Y1.recipient)) === HNET, 'and both sides get their funds back');

  // sellers oversubscribed: 100 kUSD at 50 wants about 2 HYPE, three sellers offer about 3 -> sellers share the fill pro rata
  const b2 = await toNextBatch(), X2 = await order(true, notes.u[5], P(50)), Ys = []; for (const i of [3, 4, 5]) Ys.push(await order(false, notes.h[i], P(50)));
  await toNextBatch(); await reveal(X2); for (const y of Ys) await reveal(y); await toNextBatch(); await send(dark.settle(b2));
  ok((await dark.batchInfo(b2)).price === P(50), 'one buy and three sells at 50 clear at 50');
  await send(dark.payout(X2.id)); for (const y of Ys) await send(dark.payout(y.id));
  const got = await whype.balanceOf(X2.recipient), each = await Promise.all(Ys.map((y) => kusd.balanceOf(y.recipient))), back = await Promise.all(Ys.map((y) => whype.balanceOf(y.recipient)));
  ok(near(got, (UNET * E18) / P(50), 10n) && (await kusd.balanceOf(X2.recipient)) === 0n, `the buyer is filled in full: ${ethers.formatEther(got)} HYPE`);
  ok(each.every((v) => near(v, UNET / 3n, 3n)) && back.every((v) => v > 0n && near(v, back[0], 3n)), 'the three sellers share the fill equally and get the rest of their HYPE back');
  ok(near(each.reduce((a, b) => a + b, 0n), UNET, 4n) && near(got + back.reduce((a, b) => a + b, 0n), 3n * HNET, 12n), 'what the two sides receive adds up to what they put in');
  ok((await dark.totalVolumeUsd()) > 0n && (await dark.lastPrice()) === P(50), 'volume and last price are recorded');
  ok((await kusd.balanceOf(d.dark)) <= 8n && (await whype.balanceOf(d.dark)) <= 30n, 'the dark pool still holds only rounding dust');
  ok(!DARK_ABI.some((f) => /owner|pause|upgrade|rescue|admin|setFee|oracle/i.test(f)), 'the dark pool ABI has no owner, pause, upgrade, fee switch or price feed');
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');

  console.log('server: relayed orders and the keeper');
  const key = ethers.Wallet.createRandom().privateKey, WEB = 8572; await send(deployer.sendTransaction({ to: new ethers.Wallet(key).address, value: ethers.parseEther('2') }));
  web = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: String(WEB), CHAIN_ID: String(CHAIN), RPC_URL: anvil.url, VAULT_ADDR: d.vault, POOL_ADDR: d.pool, HYPE_POOL_ADDR: d.hypePool, DARK_ADDR: d.dark, RELAYER_KEY: key, KEEPER_MS: '400' }, stdio: ['ignore', 'ignore', 'inherit'] });
  const base = 'http://127.0.0.1:' + WEB, api = async (p, body) => { const r = await fetch(base + p, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined); return { status: r.status, body: await r.json() }; };
  for (let i = 0; i < 60; i++) { try { await fetch(base + '/api/config'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  const cfg = (await api('/api/config')).body;
  ok(cfg.dark === d.dark && cfg.hypePool === d.hypePool && cfg.whype === d.whype && cfg.period === PERIOD, '/api/config reports the dark pool, the HYPE pool and the batch period');
  const xb = await seal(uPool, UD), xs = await seal(hPool, HD), b3 = await toNextBatch();
  const relayed = async (buy, x, limit) => { const recipient = fresh(), salt = ethers.hexlify(ethers.randomBytes(32)), commitment = ethers.keccak256(coder.encode(['uint256', 'address', 'bytes32'], [limit, recipient, salt])), fee = BigInt(buy ? cfg.relayFee : cfg.relayFeeHype);
    const s = await sign(buy ? uPool : hPool, buy ? d.pool : d.hypePool, buy ? UD : HD, x, { to: d.dark, rel: cfg.relayer, fee, memo: commitment }), id = Number(await dark.orderCount());
    const body = { buy, denom: String(buy ? UD : HD), ringId: String(s.ringId), k: String(s.k), fee: String(fee), c0: String(s.sig.c0), s: s.sig.s.map(String), image: s.sig.image.map(String), commitment };
    return { id, limit, recipient, salt, body, r: await api('/api/dark/place', body) }; };
  const rb = await relayed(true, xb, P(40)); if (rb.r.body.tx) await provider.waitForTransaction(rb.r.body.tx);
  const rs = await relayed(false, xs, P(40)); if (rs.r.body.tx) await provider.waitForTransaction(rs.r.body.tx);
  ok(rb.r.status === 200 && rs.r.status === 200 && Number(await dark.orderCount()) === rs.id + 1, 'the relayer places a buy and a sell without either trader paying gas');
  const bad1 = await api('/api/dark/place', { ...rb.body, commitment: other }); ok(bad1.status === 400, 'the relayer cannot re-point an order: ' + bad1.body.error);
  const st = (await api('/api/stats')).body; ok(st.dark && st.dark.batch === b3 && st.dark.open.buys === 1 && st.dark.open.sells === 1 && st.hype.deposits >= 7, '/api/stats shows the open batch: one buy and one sell, no prices');
  await toNextBatch();
  for (const o of [rb, rs]) { const r = await api('/api/dark/reveal', { id: String(o.id), limit: String(o.limit), recipient: o.recipient, salt: o.salt }); if (r.body.tx) await provider.waitForTransaction(r.body.tx); }
  ok((await dark.orders(rb.id)).revealed && (await dark.orders(rs.id)).revealed, 'reveals are relayed');
  await toNextBatch(); let paid = false; for (let i = 0; i < 80 && !paid; i++) { await new Promise((r) => setTimeout(r, 250)); paid = (await dark.orders(rb.id)).closed && (await dark.orders(rs.id)).closed; }
  ok(paid && (await dark.batchInfo(b3)).price === P(40), 'the keeper settles the batch at 40 and pays both orders with no further action from the traders');
  ok((await whype.balanceOf(rb.recipient)) > 0n && (await kusd.balanceOf(rs.recipient)) > 0n && (await provider.getTransactionCount(rb.recipient)) === 0, 'the buyer holds HYPE and the seller holds kUSD at addresses that never sent a transaction');
} catch (e) { bad++; console.error(e); } finally { web?.kill(); anvil.stop(); }
console.log(`\ndark: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
