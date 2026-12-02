// Reusable private addresses, end to end on a local anvil chain: derive, send, scan, claim.
import { ethers } from 'ethers';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { ERC20_ABI, VAULT_ABI, POOL_ABI, INBOX_ABI, INBOX_HYPE_ABI, WITHDRAW_TYPES, ZERO_MEMO } from '../client/abi.js';
import { deployAll, startAnvil, DENOMS, HYPE_DENOMS, hash5 } from '../scripts/lib.mjs';
const L = await import('../client/lsag.js'), S = await import('../client/stealth.js');

const RPC_PORT = 8613, CHAIN = 31337, U = 1_000_000n;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const hs = S.makeHs(ethers), coder = ethers.AbiCoder.defaultAbiCoder();

console.log('addresses');
const s = L.randScalar(), addr = S.encodeAddr(L.pubOf(s)), back = S.decodeAddr(addr);
ok(/^kore[23][0-9a-f]{64}$/.test(addr) && addr.length === 69, 'an address is "kore" plus 65 hex characters');
ok(back[0] === L.pubOf(s)[0] && back[1] === L.pubOf(s)[1], 'it decodes back to the same public key');
for (let i = 0, good = true; i < 24; i++) { const k = L.pubOf(L.randScalar()), b = S.decodeAddr(S.encodeAddr(k)); good &&= b[0] === k[0] && b[1] === k[1]; if (i === 23) ok(good, '24 random keys survive the round trip, both parities'); }
ok((() => { try { S.decodeAddr('kore2' + 'f'.repeat(64)); return false; } catch { return true; } })() && (() => { try { S.decodeAddr('0x' + '1'.repeat(40)); return false; } catch { return true; } })() && !S.isAddr('kore-note-' + '1'.repeat(64)), 'a wallet address, a note or junk is rejected');
const sig = '0x' + 'ab'.repeat(65); ok(S.secretFromSig(ethers, sig) === S.secretFromSig(ethers, sig) && S.secretFromSig(ethers, sig) !== S.secretFromSig(ethers, '0x' + 'ac'.repeat(65)), 'the secret comes from the wallet signature, the same every time');
ok(S.split(11_110n * U, DENOMS).length === 4 && S.split(12_340n * U, DENOMS).length === 10 && S.split(15n * U, DENOMS) === null, 'amounts split into the fewest notes; 15 kUSD cannot be sent');

console.log('one-time keys');
const d1 = S.derive(hs, back, 3), d2 = S.derive(hs, back, 3);
ok(d1.keys.every((k) => L.onCurve(k)) && new Set([...d1.keys, ...d2.keys].map((k) => k[0])).size === 6, 'two payments to one address give six different keys');
ok(d1.R[0] !== d2.R[0] && !d1.keys.some((k) => k[0] === back[0]), 'neither payment shows the address itself');
const mine = S.scan(hs, s, { rx: d1.R[0], ry: d1.R[1], px0: d1.keys[0][0], notes: 3 });
ok(mine && mine.length === 3 && mine.every((x, i) => L.pubOf(x)[0] === d1.keys[i][0] && L.pubOf(x)[1] === d1.keys[i][1]), 'the owner recovers the secret of every note');
ok(S.scan(hs, L.randScalar(), { rx: d1.R[0], ry: d1.R[1], px0: d1.keys[0][0], notes: 3 }) === null, 'anyone else sees nothing');
ok(S.scan(hs, s, { rx: 5n, ry: 7n, px0: 1n, notes: 1 }) === null, 'a bad random point is ignored');

const anvil = await startAnvil(RPC_PORT, CHAIN);
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, alice, bob, carol, relayer, sinkS] = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => provider.getSigner(i))), A = (x) => x.getAddress(), send = async (p) => (await p).wait();
  const d = await deployAll(deployer, { usdc: null, whype: null, sink: await A(sinkS) });
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], provider), kusd = new ethers.Contract(d.kusd, ERC20_ABI, provider), vault = new ethers.Contract(d.vault, VAULT_ABI, provider), pool = new ethers.Contract(d.pool, POOL_ABI, provider), inbox = new ethers.Contract(d.inbox, INBOX_ABI, provider);
  for (const x of [alice, bob]) { await send(usdc.connect(x).mint(await A(x), 100_000n * U)); await send(usdc.connect(x).approve(d.inbox, ethers.MaxUint256)); await send(usdc.connect(x).approve(d.vault, ethers.MaxUint256)); }
  const args = (dv, den) => [den, dv.keys.map((k) => k[0]), dv.keys.map((k) => k[1]), dv.R[0], dv.R[1]];

  console.log('the contract');
  ok((await inbox.vault()) === d.vault && (await inbox.pool()) === d.pool && (await inbox.count()) === 0n, 'the inbox points at the vault and the kUSD pool');
  ok(!INBOX_ABI.filter((f) => f.startsWith('function ')).map((f) => f.slice(9, f.indexOf('('))).some((name) => /owner|pause|upgrade|rescue|admin|withdraw|sweep|^set/i.test(name)), 'its ABI has no owner, pause, upgrade or withdraw function');

  console.log('paying an address');
  const den1 = S.split(1_110n * U, DENOMS), p1 = S.derive(hs, S.decodeAddr(addr), den1.length);
  const a0 = await usdc.balanceOf(await A(alice)); await send(inbox.connect(alice).sendFromUsdc(...args(p1, den1)));
  ok(a0 - (await usdc.balanceOf(await A(alice))) === 1_110n * U && (await inbox.count()) === 1n, 'Alice pays 1,110 from USDC in one transaction');
  ok((await usdc.balanceOf(d.inbox)) === 0n && (await kusd.balanceOf(d.inbox)) === 0n, 'the inbox keeps nothing');
  ok((await kusd.totalSupply()) === 1_110n * U && (await usdc.balanceOf(d.vault)) === 1_110n * U && (await kusd.balanceOf(d.pool)) === 1_110n * U, 'the kUSD was minted 1:1 and sealed in the pool');
  await send(vault.connect(bob).mint(20_000n * U, await A(bob))); await send(kusd.connect(bob).approve(d.inbox, ethers.MaxUint256));
  const den2 = S.split(10_100n * U, DENOMS), p2 = S.derive(hs, S.decodeAddr(addr), den2.length);
  await send(inbox.connect(bob).sendFromKusd(...args(p2, den2)));
  ok((await inbox.count()) === 2n && (await inbox.totalValue()) === 11_210n * U && (await inbox.totalNotes()) === 5n, 'Bob pays 10,100 from kUSD to the same address');
  const other = L.randScalar(), p3 = S.derive(hs, L.pubOf(other), 1); await send(inbox.connect(alice).sendFromUsdc(...args(p3, [DENOMS[1]])));
  ok(await reverts(inbox.connect(alice).sendFromUsdc([15n * U], [p3.keys[0][0]], [p3.keys[0][1]], p3.R[0], p3.R[1])), 'an amount that is not a pool size is refused');
  ok(await reverts(inbox.connect(alice).sendFromUsdc([DENOMS[0]], [p1.keys[0][0]], [p1.keys[0][1]], p1.R[0], p1.R[1])), 'a one-time key cannot be used twice');
  ok(await reverts(inbox.connect(alice).sendFromUsdc([DENOMS[0]], [p3.keys[0][0]], [p3.keys[0][1]], 0, 0), 'missing random point'), 'a payment without its random point is refused');
  ok(await reverts(inbox.connect(alice).sendFromUsdc(Array(33).fill(DENOMS[0]), Array(33).fill(1n), Array(33).fill(2n), 1, 2), '1 to 32 notes'), 'more than 32 notes in one payment is refused');

  console.log('finding and claiming');
  const pays = await inbox.page(0, 100), found = pays.map((p) => S.scan(hs, s, p));
  ok(pays.length === 3 && found[0]?.length === 3 && found[1]?.length === 2 && found[2] === null, 'the owner finds both payments and skips the one for someone else');
  ok((await inbox.page(2, 100)).length === 1 && (await inbox.page(9, 100)).length === 0, 'paging works past the end');
  const noteSet = new Set(pays.flatMap((p) => [p.rx, p.px0])); ok(noteSet.size === 6, 'on-chain, the three payments share no key and no random point');
  let total = 0n; for (const x of found.flat().filter(Boolean)) { const loc = await pool.locate(...L.pubOf(x)); if (loc[0]) total += loc[1]; }
  ok(total === 11_210n * U, 'every recovered note is sealed in the pool: 11,210 kUSD in all');
  // fill the 10,000 ring is not needed: a claim works with a ring of any size from 1 up
  const x = found[1][0], pub = L.pubOf(x), loc = await pool.locate(pub[0], pub[1]), r = await pool.ring(loc[1], loc[2]), h = [r.hx, r.hy], ring = r.xs.map((v, i) => [v, r.ys[i]]), to = await A(carol), rel = await A(relayer), fee = 0n;
  const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, d.pool, loc[1], loc[2], ring.length, to, rel, fee, ZERO_MEMO]))), sg = L.sign({ m, x, ring, h, hash5 });
  const c0 = await kusd.balanceOf(to); await send(pool.connect(relayer).withdraw(loc[1], loc[2], ring.length, to, rel, fee, sg.c0, sg.s, sg.image, ZERO_MEMO));
  ok(loc[1] === 10_000n * U && (await kusd.balanceOf(to)) - c0 === 10_000n * U - (10_000n * U * 30n) / 10_000n, 'the 10,000 note is claimed to a fresh wallet through a relayer, less the 0.30% toll');
  ok(await pool.isSpent(sg.image[0], sg.image[1]), 'and it cannot be claimed twice');
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');

  console.log('the same address, paid in HYPE');
  const E18 = 10n ** 18n, hin = new ethers.Contract(d.inboxHype, INBOX_HYPE_ABI, provider), hpool = new ethers.Contract(d.hypePool, POOL_ABI, provider), wh = new ethers.Contract(d.whype, ERC20_ABI, provider);
  ok((await hin.pool()) === d.hypePool && (await hin.whype()) === d.whype && (await hin.count()) === 0n, 'the HYPE inbox points at the HYPE pool and wrapped HYPE');
  const hden = S.split(123n * E18 / 10n, HYPE_DENOMS), hp = S.derive(hs, S.decodeAddr(addr), hden.length), hargs = [hden, hp.keys.map((k) => k[0]), hp.keys.map((k) => k[1]), hp.R[0], hp.R[1]];
  ok(hden.length === 6 && S.split(E18 / 20n, HYPE_DENOMS) === null, '12.3 HYPE splits into six notes; 0.05 HYPE cannot be sent');
  ok(await reverts(hin.connect(alice).send(...hargs, { value: 12n * E18 }), 'attach exactly'), 'attaching the wrong amount of HYPE is refused');
  const h0 = await provider.getBalance(await A(alice)); await send(hin.connect(alice).send(...hargs, { value: 123n * E18 / 10n }));
  ok(h0 - (await provider.getBalance(await A(alice))) >= 123n * E18 / 10n && (await hin.count()) === 1n && (await hin.totalValue()) === 123n * E18 / 10n, 'Alice pays 12.3 native HYPE to the address in one transaction');
  ok((await provider.getBalance(d.inboxHype)) === 0n && (await wh.balanceOf(d.inboxHype)) === 0n && (await wh.balanceOf(d.hypePool)) === 123n * E18 / 10n, 'the inbox keeps nothing: the HYPE is wrapped and sealed in the pool');
  const hfound = S.scan(hs, s, (await hin.page(0, 10))[0]); let htotal = 0n; for (const hx of hfound || []) { const l = await hpool.locate(...L.pubOf(hx)); if (l[0]) htotal += l[1]; }
  ok(hfound?.length === 6 && htotal === 123n * E18 / 10n, 'the owner finds it with the same key and recovers all six notes');
  ok(S.scan(hs, other, (await hin.page(0, 10))[0]) === null, 'nobody else can');
  ok(await reverts(hin.connect(alice).send([HYPE_DENOMS[0]], [hp.keys[0][0]], [hp.keys[0][1]], hp.R[0], hp.R[1], { value: HYPE_DENOMS[0] })), 'a one-time key cannot be used twice');
  { const x = hfound[0], pub = L.pubOf(x), loc = await hpool.locate(pub[0], pub[1]), r = await hpool.ring(loc[1], loc[2]), h = [r.hx, r.hy], ring = r.xs.map((v, i) => [v, r.ys[i]]), to = await A(carol), rel = await A(relayer);
    const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, d.hypePool, loc[1], loc[2], ring.length, to, rel, 0n, ZERO_MEMO]))), sg = L.sign({ m, x, ring, h, hash5 });
    const w0 = await wh.balanceOf(to); await send(hpool.connect(relayer).withdraw(loc[1], loc[2], ring.length, to, rel, 0n, sg.c0, sg.s, sg.image, ZERO_MEMO));
    ok(loc[1] === 10n * E18 && (await wh.balanceOf(to)) - w0 === 10n * E18 - (10n * E18 * 30n) / 10_000n, 'the 10 HYPE note is claimed to a fresh wallet, less the 0.30% toll'); }
} catch (e) { bad++; console.error(e); } finally { anvil.stop(); }
console.log(`\ninbox: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
