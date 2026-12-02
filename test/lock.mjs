// Fixed-rate kUSD locks, end to end on a local anvil chain. Time is moved with evm_increaseTime.
import { ethers } from 'ethers';
import { ERC20_ABI, VAULT_ABI, LOCK_ABI } from '../client/abi.js';
import { deployAll, startAnvil, LOCK_TIERS } from '../scripts/lib.mjs';

const RPC_PORT = 8611, CHAIN = 31337, U = 1_000_000n, DAY = 86400;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const near = (a, b, tol) => (a > b ? a - b : b - a) <= tol;

const anvil = await startAnvil(RPC_PORT, CHAIN);
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, alice, bob, funder, sinkS] = await Promise.all([0, 1, 2, 3, 4].map((i) => provider.getSigner(i))), A = (s) => s.getAddress(), send = async (p) => (await p).wait();
  const d = await deployAll(deployer, { usdc: null, whype: null, sink: await A(sinkS) });
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], provider), kusd = new ethers.Contract(d.kusd, ERC20_ABI, provider), vault = new ethers.Contract(d.vault, VAULT_ABI, provider), lk = new ethers.Contract(d.lock, LOCK_ABI, provider);
  const skip = async (secs) => { await provider.send('evm_increaseTime', [secs]); await provider.send('evm_mine', []); };
  for (const s of [alice, bob]) { await send(usdc.connect(s).mint(await A(s), 100_000n * U)); await send(usdc.connect(s).approve(d.vault, ethers.MaxUint256)); await send(vault.connect(s).mint(50_000n * U, await A(s))); await send(kusd.connect(s).approve(d.lock, ethers.MaxUint256)); }

  console.log('setup');
  const tiers = await Promise.all([0, 1, 2, 3].map((i) => lk.tiers(i)));
  ok((await lk.tierCount()) === 4n && tiers.map((t) => `${Number(t.duration) / DAY}d:${t.aprBps}`).join() === LOCK_TIERS.map(([a, b]) => `${a}d:${b}`).join(), 'four tiers: 30 days at 7%, 90 at 15%, 180 at 23%, 360 at 31%');
  ok((await lk.kusd()) === d.kusd && (await lk.usdc()) === d.usdc, 'it locks kUSD and pays USDC');
  ok(!LOCK_ABI.filter((f) => f.startsWith('function ')).map((f) => f.slice(9, f.indexOf('('))).some((name) => /owner|pause|upgrade|rescue|admin|withdraw|sweep|^set/i.test(name)), 'the lock ABI has no owner, pause, upgrade or withdraw function');
  ok((await lk.rewardFor(10_000n * U, 3)) === (10_000n * U * 3100n * 360n) / (10_000n * 365n), '10,000 kUSD for 360 days earns 3,057.53 USDC');

  console.log('the reward must be in the contract first');
  ok((await lk.available()) === 0n && (await lk.capacity(3)) === 0n, 'with an empty pool, capacity is zero');
  ok(await reverts(lk.connect(alice).lock(1_000n * U, 3), 'reward pool cannot cover'), 'a lock is refused while the pool is empty');
  await send(usdc.connect(funder).mint(await A(funder), 5_000n * U)); await send(usdc.connect(funder).transfer(d.lock, 4_000n * U));
  ok((await lk.available()) === 4_000n * U, 'sending 4,000 USDC to the contract funds the pool, no function call needed');
  const cap = await lk.capacity(3); ok(near(cap, (4_000n * U * 10_000n * 365n) / (3100n * 360n), 1n), `the 360-day tier can now take ${ethers.formatUnits(cap, 6)} kUSD`);
  ok(await reverts(lk.connect(alice).lock(cap + 1_000n * U, 3), 'reward pool cannot cover'), 'a lock bigger than the pool can cover is refused');
  ok(await reverts(lk.connect(alice).lock(500_000n, 0), 'too small'), 'a lock under 1 kUSD is refused');
  ok(await reverts(lk.connect(alice).lock(100n * U, 9), 'unknown tier'), 'an unknown tier is refused');

  console.log('locking');
  const r3 = await lk.rewardFor(10_000n * U, 3); await send(lk.connect(alice).lock(10_000n * U, 3));
  let p = await lk.positions(0);
  ok(p.owner === await A(alice) && p.amount === 10_000n * U && p.reward === r3 && Number(p.end - p.start) === 360 * DAY, 'Alice locks 10,000 kUSD for 360 days');
  ok((await lk.owed()) === r3 && (await lk.available()) === 4_000n * U - r3 && (await kusd.balanceOf(d.lock)) === 10_000n * U, 'her whole reward is set aside at once and leaves the available pool');
  ok((await lk.totalLocked()) === 10_000n * U && (await lk.positionsOf(await A(alice))).join() === '0', 'the position is recorded');
  const r0 = await lk.rewardFor(5_000n * U, 0); await send(lk.connect(bob).lock(5_000n * U, 0));
  ok(r0 === (5_000n * U * 700n * 30n) / (10_000n * 365n) && (await lk.owed()) === r3 + r0, 'Bob locks 5,000 kUSD for 30 days: 28.77 USDC set aside');
  ok(await reverts(lk.connect(alice).unlock(0), 'still locked'), 'Alice cannot unlock early');
  ok(await reverts(lk.connect(bob).claim(0), 'not your position') && await reverts(lk.connect(bob).unlock(0), 'not your position'), 'nobody else can claim or unlock her position');

  console.log('earning');
  await skip(90 * DAY); const due = await lk.claimable(0);
  ok(near(due, (r3 * 90n) / 360n, r3 / 100_000n), `after 90 days a quarter of her reward has accrued: ${ethers.formatUnits(due, 6)} USDC`);
  const a0 = await usdc.balanceOf(await A(alice)); await send(lk.connect(alice).claim(0)); const got = (await usdc.balanceOf(await A(alice))) - a0;
  ok(near(got, due, r3 / 100_000n) && (await lk.claimable(0)) < 1_000n, 'she claims it while still locked');
  ok((await lk.owed()) === r3 + r0 - got && (await lk.totalPaid()) === got, 'what the contract owes falls by exactly what it paid');
  const b0u = await usdc.balanceOf(await A(bob)), b0k = await kusd.balanceOf(await A(bob)); await send(lk.connect(bob).unlock(1));
  ok((await usdc.balanceOf(await A(bob))) - b0u === r0 && (await kusd.balanceOf(await A(bob))) - b0k === 5_000n * U, 'Bob unlocks after his 30 days: 5,000 kUSD back plus the full 28.77 USDC');
  ok(await reverts(lk.connect(bob).unlock(1), 'already unlocked'), 'a position cannot be unlocked twice');
  await send(lk.connect(bob).claim(1)); ok((await usdc.balanceOf(await A(bob))) - b0u === r0, 'and claiming again pays nothing more');

  console.log('the end of the term');
  await skip(300 * DAY);
  ok((await lk.claimable(0)) === r3 - got, 'after the term the rest of her reward is claimable and stops growing');
  const a1u = await usdc.balanceOf(await A(alice)), a1k = await kusd.balanceOf(await A(alice)); await send(lk.connect(alice).unlock(0));
  ok((await usdc.balanceOf(await A(alice))) - a1u === r3 - got && (await kusd.balanceOf(await A(alice))) - a1k === 10_000n * U, 'Alice unlocks: 10,000 kUSD back and the remaining USDC, to the cent');
  ok((await lk.owed()) === 0n && (await lk.totalLocked()) === 0n && (await kusd.balanceOf(d.lock)) === 0n, 'the contract owes nothing and holds no kUSD');
  ok((await lk.available()) === 4_000n * U - r3 - r0 && (await usdc.balanceOf(d.lock)) === 4_000n * U - r3 - r0, 'the unspent pool is still there for the next lockers');
  ok((await lk.totalPaid()) === r3 + r0, 'total paid equals the two rewards exactly');
  await send(vault.connect(alice).redeem(10_000n * U, await A(alice))); ok(true, 'unlocked kUSD redeems for USDC as usual');
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');
} catch (e) { bad++; console.error(e); } finally { anvil.stop(); }
console.log(`\nlock: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
