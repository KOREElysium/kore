// Staking end-to-end on a local anvil chain: the staking contract is the toll address of the vault and both pools,
// so real redeems and real ring-signature claims are what pay the stakers.
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import * as L from '../client/lsag.js';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, STAKING_ABI, WHYPE_ABI, WITHDRAW_TYPES, ZERO_MEMO } from '../client/abi.js';
import { deployAll, startAnvil, hash5 } from '../scripts/lib.mjs';

const RPC_PORT = 8601, CHAIN = 31337, U = 1_000_000n, E = 10n ** 18n;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const coder = ethers.AbiCoder.defaultAbiCoder(), near = (a, b, tol = 2n) => (a > b ? a - b : b - a) <= tol;

const anvil = await startAnvil(RPC_PORT, CHAIN);
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, alice, bob, carol, user] = await Promise.all([0, 1, 2, 3, 4].map((i) => provider.getSigner(i))), A = (s) => s.getAddress(), send = async (p) => (await p).wait();
  // a stand-in for $KORE: an 18-decimal token (the wrapped-HYPE mock is a plain ERC-20 you mint by depositing)
  const art = JSON.parse(readFileSync(new URL('../contracts/out/MockWHYPE.sol/MockWHYPE.json', import.meta.url), 'utf8'));
  const koreC = await new ethers.ContractFactory(art.abi, art.bytecode.object, deployer).deploy(); await koreC.waitForDeployment(); const KORE = await koreC.getAddress();
  const kore = new ethers.Contract(KORE, [...ERC20_ABI, ...WHYPE_ABI], provider);
  for (const [s, amt] of [[alice, 300n], [bob, 100n], [carol, 600n]]) await send(kore.connect(s).deposit({ value: amt * E }));
  const d = await deployAll(deployer, { usdc: null, whype: null, kore });
  const st = new ethers.Contract(d.staking, STAKING_ABI, provider), usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], provider), kusd = new ethers.Contract(d.kusd, ERC20_ABI, provider), whype = new ethers.Contract(d.whype, [...ERC20_ABI, ...WHYPE_ABI], provider);
  const vault = new ethers.Contract(d.vault, VAULT_ABI, provider), pool = new ethers.Contract(d.pool, POOL_ABI, provider), hPool = new ethers.Contract(d.hypePool, POOL_ABI, provider);
  const pend = async (s) => { const r = await st.pending(await A(s)); return Object.fromEntries(r.tokens.map((t, i) => [t, r.amounts[i]])); };

  console.log('setup');
  ok((await vault.sink()) === d.staking && (await pool.sink()) === d.staking && (await hPool.sink()) === d.staking, 'the staking contract is the toll address of the vault and both pools');
  ok((await st.kore()) === KORE && (await st.initialised()) && (await st.allRewardTokens()).join() === [d.usdc, d.kusd, d.whype].join(), 'reward tokens are USDC, kUSD and wrapped HYPE');
  ok(await reverts(st.connect(deployer).init([d.usdc]), 'already set'), 'the reward tokens cannot be set a second time');
  ok(await reverts(st.connect(alice).init([d.usdc]), 'not the deployer'), 'nobody else can set them either');
  ok(!STAKING_ABI.some((f) => /owner|pause|upgrade|rescue|admin|withdraw|sweep|setFee/i.test(f)), 'the staking ABI has no owner, pause, upgrade or withdraw function');

  console.log('staking');
  ok(await reverts(st.connect(alice).stake(1n * E)), 'staking without an approval fails');
  for (const s of [alice, bob, carol]) await send(kore.connect(s).approve(d.staking, ethers.MaxUint256));
  await send(st.connect(alice).stake(300n * E)); await send(st.connect(bob).stake(100n * E));
  ok((await st.totalStaked()) === 400n * E && (await st.staked(await A(alice))) === 300n * E && (await kore.balanceOf(d.staking)) === 400n * E, 'Alice stakes 300 and Bob 100: 400 KORE held by the contract');
  ok(await reverts(st.connect(bob).unstake(101n * E), 'bad amount'), 'nobody can unstake more than they staked');
  ok(Object.values(await pend(alice)).every((v) => v === 0n), 'no tolls yet, nothing pending');

  console.log('tolls from real use');
  await send(usdc.connect(user).mint(await A(user), 100_000n * U)); await send(usdc.connect(user).approve(d.vault, ethers.MaxUint256));
  await send(vault.connect(user).mint(60_000n * U, await A(user)));
  await send(vault.connect(user).redeem(10_000n * U, await A(user)));                    // 30 USDC toll stays in the vault as surplus
  ok((await vault.surplus()) === 30n * U, 'a 10,000 kUSD redeem leaves a 30 USDC toll in the vault');
  await send(vault.connect(bob).sweep());                                                // anyone can push it to the toll address
  ok((await usdc.balanceOf(d.staking)) === 30n * U && (await st.uncounted(d.usdc)) === 30n * U, 'sweep sends that 30 USDC to the staking contract');
  let p = await pend(alice); ok(p[d.usdc] === 22_500_000n && (await pend(bob))[d.usdc] === 7_500_000n, 'pending shows it split 3:1 before anyone counts it: 22.50 and 7.50 USDC');
  // a real shielded claim pays its 0.30% pool toll in kUSD
  await send(kusd.connect(user).approve(d.pool, ethers.MaxUint256)); const x = L.randScalar(), pk = L.pubOf(x); await send(pool.connect(user).deposit(1_000n * U, pk[0], pk[1]));
  const r = await pool.ring(1_000n * U, 0), ring = r.xs.map((v, i) => [v, r.ys[i]]), dest = ethers.Wallet.createRandom().address;
  const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, d.pool, 1_000n * U, 0n, 1n, dest, ethers.ZeroAddress, 0n, ZERO_MEMO]))), sig = L.sign({ m, x, ring, h: [r.hx, r.hy], hash5 });
  await send(pool.connect(user).withdraw(1_000n * U, 0n, 1n, dest, ethers.ZeroAddress, 0n, sig.c0, sig.s, sig.image, ZERO_MEMO));
  ok((await kusd.balanceOf(d.staking)) === 3n * U, 'a 1,000 kUSD claim from the pool sends its 3 kUSD toll to the staking contract');
  // and a HYPE pool claim pays in wrapped HYPE
  await send(whype.connect(user).deposit({ value: 20n * E })); await send(whype.connect(user).approve(d.hypePool, ethers.MaxUint256)); const hx = L.randScalar(), hp = L.pubOf(hx); await send(hPool.connect(user).deposit(10n * E, hp[0], hp[1]));
  const hr = await hPool.ring(10n * E, 0), hm = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, d.hypePool, 10n * E, 0n, 1n, dest, ethers.ZeroAddress, 0n, ZERO_MEMO]))), hs = L.sign({ m: hm, x: hx, ring: hr.xs.map((v, i) => [v, hr.ys[i]]), h: [hr.hx, hr.hy], hash5 });
  await send(hPool.connect(user).withdraw(10n * E, 0n, 1n, dest, ethers.ZeroAddress, 0n, hs.c0, hs.s, hs.image, ZERO_MEMO));
  ok((await whype.balanceOf(d.staking)) === (10n * E * 30n) / 10000n, 'a 10 HYPE claim sends its 0.03 HYPE toll there too');

  console.log('who gets what');
  await send(st.connect(carol).stake(600n * E));                                         // Carol arrives after those tolls
  ok(Object.values(await pend(carol)).every((v) => v === 0n), 'Carol stakes 600 afterwards and gets none of the earlier tolls');
  p = await pend(alice); ok(p[d.usdc] === 22_500_000n && p[d.kusd] === 2_250_000n && p[d.whype] === (3n * E * 75n) / 10000n, 'Alice is owed three quarters of each: 22.50 USDC, 2.25 kUSD, 0.0225 HYPE');
  await send(vault.connect(user).redeem(20_000n * U, await A(user))); await send(vault.connect(alice).sweep());   // 60 USDC more, now split 300:100:600
  p = await pend(alice); const pb = await pend(bob), pc = await pend(carol);
  ok(p[d.usdc] === 22_500_000n + 18_000_000n && pb[d.usdc] === 7_500_000n + 6_000_000n && pc[d.usdc] === 36_000_000n, 'the next 60 USDC splits 18 / 6 / 36 by stake');
  const a0 = await usdc.balanceOf(await A(alice)), k0 = await kusd.balanceOf(await A(alice)), w0 = await whype.balanceOf(await A(alice));
  await send(st.connect(alice).claim());
  ok((await usdc.balanceOf(await A(alice))) - a0 === 40_500_000n && (await kusd.balanceOf(await A(alice))) - k0 === 2_250_000n && (await whype.balanceOf(await A(alice))) - w0 === (3n * E * 75n) / 10000n, 'Alice claims 40.50 USDC, 2.25 kUSD and 0.0225 HYPE in one call');
  ok(Object.values(await pend(alice)).every((v) => v === 0n) && (await st.totalPaid(d.usdc)) === 40_500_000n, 'her pending is zero afterwards and the contract counts what it paid');
  await send(st.connect(alice).claim()); ok((await usdc.balanceOf(await A(alice))) - a0 === 40_500_000n, 'claiming again pays nothing more');

  console.log('unstaking');
  const kb = await kore.balanceOf(await A(bob)); await send(st.connect(bob).unstake(100n * E));
  ok((await kore.balanceOf(await A(bob))) - kb === 100n * E && (await st.staked(await A(bob))) === 0n && (await st.totalStaked()) === 900n * E, 'Bob unstakes all 100 KORE with no lock and no fee');
  ok((await pend(bob))[d.usdc] === 13_500_000n, 'what Bob earned while staked is still his: 13.50 USDC');
  await send(vault.connect(user).redeem(10_000n * U, await A(user))); await send(vault.connect(bob).sweep());     // 30 USDC, Bob no longer staked
  ok((await pend(bob))[d.usdc] === 13_500_000n && near((await pend(carol))[d.usdc], 36_000_000n + 20_000_000n), 'tolls after he left go to the remaining stakers only');
  const ub = await usdc.balanceOf(await A(bob)); await send(st.connect(bob).claim()); ok((await usdc.balanceOf(await A(bob))) - ub === 13_500_000n, 'Bob claims his 13.50 USDC after leaving');

  console.log('edges');
  await send(st.connect(alice).unstake(300n * E)); await send(st.connect(carol).unstake(600n * E));
  ok((await st.totalStaked()) === 0n && (await kore.balanceOf(d.staking)) === 0n, 'everyone can leave: the contract holds no KORE');
  await send(vault.connect(user).redeem(10_000n * U, await A(user))); await send(vault.connect(bob).sweep());     // 30 USDC arrives with nobody staked
  const waiting = await st.uncounted(d.usdc); ok(waiting >= 30n * U, 'tolls that arrive with nobody staked wait in the contract');
  await send(st.connect(carol).stake(5n * E)); await send(st.connect(bob).harvest());
  ok(near((await pend(carol))[d.usdc] - 56_000_000n, waiting), 'and go to whoever is staked when they are next counted');
  const al = await usdc.balanceOf(await A(alice)); await send(st.connect(alice).claim());
  ok(near((await usdc.balanceOf(await A(alice))) - al, 10_000_000n), 'Alice, who left without claiming, still collects her 10 USDC afterwards');
  await send(st.connect(carol).claim()); await send(st.connect(carol).unstake(5n * E));
  const dust = await usdc.balanceOf(d.staking); ok(dust < 10n, `after everyone claims, at most rounding dust is left (${dust} base units of USDC)`);
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');
  ok(await reverts(st.connect(carol).stake(0n), 'zero amount'), 'a zero stake is refused');
} catch (e) { bad++; console.error(e); } finally { anvil.stop(); }
console.log(`\nstaking: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
