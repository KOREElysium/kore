// Router end-to-end: many sealed notes in one transaction (KORE Payroll), on a local anvil chain with real ring signatures.
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { ethers } from 'ethers';
import * as L from '../client/lsag.js';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, ROUTER_ABI, WITHDRAW_TYPES, ZERO_MEMO } from '../client/abi.js';
import { deployAll, startAnvil, hash5 } from '../scripts/lib.mjs';

const RPC_PORT = 8581, CHAIN = 31337, U = 1_000_000n;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const coder = ethers.AbiCoder.defaultAbiCoder();

const anvil = await startAnvil(RPC_PORT, CHAIN);
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, boss, sinkS, other] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i))), me = await boss.getAddress(), sink = await sinkS.getAddress();
  const d = await deployAll(deployer, { usdc: null, whype: null, sink }), send = async (p) => (await p).wait();
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], boss), kusd = new ethers.Contract(d.kusd, ERC20_ABI, boss);
  const vault = new ethers.Contract(d.vault, VAULT_ABI, boss), pool = new ethers.Contract(d.pool, POOL_ABI, boss), router = new ethers.Contract(d.router, ROUTER_ABI, boss);
  const notes = (denoms) => { const keys = denoms.map(() => L.randScalar()), pubs = keys.map(L.pubOf); return { keys, denoms, xs: pubs.map((p) => p[0]), ys: pubs.map((p) => p[1]) }; };
  const claim = async (x, to) => { const p = L.pubOf(x), loc = await pool.locate(p[0], p[1]), r = await pool.ring(loc[1], loc[2]), ring = r.xs.map((v, i) => [v, r.ys[i]]), k = BigInt(ring.length);
    const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, d.pool, loc[1], loc[2], k, to, ethers.ZeroAddress, 0n, ZERO_MEMO]))), sig = L.sign({ m, x, ring, h: [r.hx, r.hy], hash5 });
    return send(pool.connect(other).withdraw(loc[1], loc[2], k, to, ethers.ZeroAddress, 0n, sig.c0, sig.s, sig.image, ZERO_MEMO)); };

  console.log('router');
  ok((await router.vault()) === d.vault && (await router.pool()) === d.pool && (await router.usdc()) === d.usdc && (await router.kusd()) === d.kusd, 'the router points at the vault, the kUSD pool and both tokens');
  ok(!ROUTER_ABI.some((f) => /owner|pause|upgrade|rescue|admin|withdraw|sweep/i.test(f)), 'the router ABI has no owner, pause, upgrade or withdraw function');
  await send(usdc.mint(me, 200_000n * U));
  const run1 = notes([1_000n * U, 10_000n * U, 10_000n * U, 1_000n * U, 100n * U]), total1 = 22_100n * U;
  ok(await reverts(router.payFromUsdc(run1.denoms, run1.xs, run1.ys)), 'a run without a USDC approval fails');
  await send(usdc.approve(d.router, ethers.MaxUint256));
  const u0 = await usdc.balanceOf(me), rc = await send(router.payFromUsdc(run1.denoms, run1.xs, run1.ys));
  ok(u0 - (await usdc.balanceOf(me)) === total1, 'one transaction takes exactly 22,100 USDC for five payments');
  ok((await vault.reserves()) === total1 && (await kusd.totalSupply()) === total1, 'the vault holds the USDC and minted the same kUSD');
  ok((await kusd.balanceOf(d.pool)) === total1 && (await pool.sealedValue()) === total1 && (await pool.totalDeposits()) === 5n, 'all five notes are sealed in the pool');
  ok((await kusd.balanceOf(d.router)) === 0n && (await usdc.balanceOf(d.router)) === 0n, 'the router holds nothing after the call');
  ok((await router.totalRuns()) === 1n && (await router.totalNotes()) === 5n && (await router.totalValue()) === total1, 'the router counts the run');
  const locs = await Promise.all(run1.keys.map((x) => pool.locate(...L.pubOf(x))));
  ok(locs.every((l, i) => l[0] && l[1] === run1.denoms[i]), 'every payee key is in the pool at its own amount');
  console.log(`       gas for 5 notes from USDC: ${rc.gasUsed.toLocaleString()}`);

  const payee = ethers.Wallet.createRandom().address; await claim(run1.keys[0], payee);
  ok((await kusd.balanceOf(payee)) === 1_000n * U - 3n * U, 'a payee claims 1,000 kUSD less the 0.30% toll to a fresh address');
  ok(await reverts(claim(run1.keys[0], payee), 'already withdrawn'), 'the same payment cannot be claimed twice');
  ok((await provider.getTransactionCount(payee)) === 0, 'the payee address never sent a transaction');

  const s0 = await kusd.totalSupply(), u1 = await usdc.balanceOf(me);
  const dup = notes([100n * U, 100n * U]); dup.xs[1] = dup.xs[0]; dup.ys[1] = dup.ys[0];
  ok(await reverts(router.payFromUsdc(dup.denoms, dup.xs, dup.ys), 'already used'), 'a run that repeats a key reverts');
  const odd = notes([100n * U, 55n * U]);
  ok(await reverts(router.payFromUsdc(odd.denoms, odd.xs, odd.ys), 'unknown denomination'), 'a run with an amount that is not a lot size reverts');
  const curve = notes([100n * U]); curve.ys[0] = 5n;
  ok(await reverts(router.payFromUsdc(curve.denoms, curve.xs, curve.ys), 'not on the curve'), 'a run with a bad key reverts');
  ok((await usdc.balanceOf(me)) === u1 && (await kusd.totalSupply()) === s0 && (await pool.totalDeposits()) === 5n, 'a reverted run takes no USDC and seals nothing');
  ok(await reverts(router.payFromUsdc([], [], []), '1 to 32 notes'), 'an empty run is refused');
  const mis = notes([100n * U, 100n * U]);
  ok(await reverts(router.payFromUsdc(mis.denoms, mis.xs.slice(0, 1), mis.ys), 'length mismatch'), 'mismatched lists are refused');
  const big = notes(Array(33).fill(10n * U));
  ok(await reverts(router.payFromUsdc(big.denoms, big.xs, big.ys), '1 to 32 notes'), 'more than 32 notes in one run is refused');

  const full = notes(Array(32).fill(100n * U)), rc2 = await send(router.payFromUsdc(full.denoms, full.xs, full.ys));
  ok((await pool.ringCount(100n * U, 0)) === 16n && (await pool.ringCount(100n * U, 1)) === 16n && (await pool.currentRing(100n * U)) === 2n, 'a 32-note run fills ring 0, fills ring 1 and opens ring 2');
  console.log(`       gas for 32 notes from USDC: ${rc2.gasUsed.toLocaleString()}`);
  const p2 = ethers.Wallet.createRandom().address; await claim(full.keys[20], p2);
  ok((await kusd.balanceOf(p2)) === 100n * U - 300_000n, 'a payee from the second ring claims against a full ring of 16');

  await send(usdc.approve(d.vault, ethers.MaxUint256)); await send(vault.mint(5_000n * U, me));
  const k0 = await kusd.balanceOf(me), run3 = notes([1_000n * U, 10n * U, 10n * U]);
  ok(await reverts(router.payFromKusd(run3.denoms, run3.xs, run3.ys)), 'a kUSD run without an approval fails');
  await send(kusd.approve(d.router, ethers.MaxUint256)); await send(router.payFromKusd(run3.denoms, run3.xs, run3.ys));
  ok(k0 - (await kusd.balanceOf(me)) === 1_020n * U && (await pool.ringCount(10n * U, 0)) === 2n, 'a run paid in kUSD seals three notes for 1,020 kUSD');
  ok(await reverts(router.connect(other).payFromKusd(run3.denoms, notes([1n]).xs.concat(run3.xs.slice(1)), run3.ys), ''), 'someone with no kUSD cannot run payroll');

  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');
  ok((await kusd.balanceOf(d.pool)) === (await pool.sealedValue()), 'pool kUSD balance equals the sealed value');
  ok((await kusd.balanceOf(d.router)) === 0n && (await usdc.balanceOf(d.router)) === 0n, 'the router still holds nothing');
} catch (e) { bad++; console.error(e); } finally { anvil.stop(); }
console.log(`\nrouter: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
