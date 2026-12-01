// End-to-end: real contracts on a local anvil chain, real ring signatures from the client library,
// and the server's stats and relay endpoints.
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { spawn } from 'node:child_process';
import { ethers } from 'ethers';
import * as L from '../client/lsag.js';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, WITHDRAW_TYPES, ZERO_MEMO, DARK_ABI, WHYPE_ABI } from '../client/abi.js';
import { deployAll, startAnvil, hash5 } from '../scripts/lib.mjs';

const RPC_PORT = 8561, WEB_PORT = 8562, CHAIN = 31337, U = 1_000_000n;
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };
const reverts = async (p, want) => { try { const tx = await p; if (tx?.wait) await tx.wait(); return false; } catch (e) { const msg = e.reason || e.shortMessage || e.message || ''; return want ? msg.includes(want) || (console.log('       got: ' + msg), false) : true; } };
const coder = ethers.AbiCoder.defaultAbiCoder();

const anvil = await startAnvil(RPC_PORT, CHAIN);
let web;
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const acct = await Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) => provider.getSigner(i)));
  const [deployer, alice, bob, sinkS, relayerS, fresh] = acct, A = async (s) => s.getAddress(), sink = await A(sinkS);
  const PERIOD = 60, d = await deployAll(deployer, { usdc: null, whype: null, sink, period: PERIOD });
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], provider), kusd = new ethers.Contract(d.kusd, [...ERC20_ABI, 'function vault() view returns (address)', 'function mint(address,uint256)', 'function burn(address,uint256)'], provider);
  const vault = new ethers.Contract(d.vault, VAULT_ABI, provider), pool = new ethers.Contract(d.pool, POOL_ABI, provider);
  const send = async (p) => (await p).wait();

  console.log('vault');
  ok((await kusd.vault()) === d.vault, 'kUSD is owned by the vault that created it');
  await send(usdc.connect(alice).mint(await A(alice), 50_000n * U));
  await send(usdc.connect(alice).approve(d.vault, ethers.MaxUint256));
  await send(vault.connect(alice).mint(20_000n * U, await A(alice)));
  ok((await kusd.balanceOf(await A(alice))) === 20_000n * U && (await vault.reserves()) === 20_000n * U, '20,000 USDC in mints 20,000 kUSD');
  ok(await reverts(vault.connect(bob).mint(1n * U, await A(bob))), 'minting without USDC fails');
  ok(await reverts(kusd.connect(alice).mint(await A(alice), 1n), 'vault only'), 'nobody but the vault can mint kUSD');
  ok(await reverts(kusd.connect(alice).burn(await A(alice), 1n), 'vault only'), 'nobody but the vault can burn kUSD');
  const b0 = await usdc.balanceOf(await A(bob));
  await send(vault.connect(alice).redeem(1_000n * U, await A(bob)));
  ok((await usdc.balanceOf(await A(bob))) - b0 === 997n * U, 'redeeming 1,000 kUSD pays 997 USDC (30 bps toll)');
  ok((await vault.surplus()) === 3n * U && (await vault.totalTolls()) === 3n * U, 'the toll is the vault surplus');
  await send(vault.connect(bob).sweep());
  ok((await usdc.balanceOf(sink)) === 3n * U && (await vault.surplus()) === 0n, 'sweep sends only the surplus to the sink');
  ok((await vault.reserves()) === (await kusd.totalSupply()), 'reserves equal kUSD supply after the sweep');
  ok(await reverts(vault.connect(bob).sweep(), 'no surplus'), 'sweep with no surplus fails');
  ok(await reverts(vault.connect(bob).redeem(1n * U, await A(bob)), 'balance'), 'redeeming kUSD you do not hold fails');
  ok(!VAULT_ABI.some((f) => /owner|pause|upgrade|withdraw|rescue|admin/i.test(f)), 'the vault ABI has no owner, pause, upgrade or withdraw function');

  console.log('shielded pool');
  const D = 100n * U;
  await send(kusd.connect(alice).approve(d.pool, ethers.MaxUint256));
  const keys = [];
  const seal = async (denom = D, who = alice) => { const x = L.randScalar(), p = L.pubOf(x); await send(pool.connect(who).deposit(denom, p[0], p[1])); keys.push(x); return x; };
  for (let i = 0; i < 5; i++) await seal();
  ok((await pool.ringCount(D, 0)) === 5n && (await pool.sealedValue()) === 500n * U && (await kusd.balanceOf(d.pool)) === 500n * U, 'five deposits of 100 kUSD sit in ring 0');
  const loc = await pool.locate(...L.pubOf(keys[2]));
  ok(loc[0] && loc[1] === D && loc[2] === 0n && loc[3] === 2n, 'a deposit key can be located by its owner');
  ok(await reverts(pool.connect(alice).deposit(D, ...L.pubOf(keys[0])), 'already used'), 'a key cannot be deposited twice');
  ok(await reverts(pool.connect(alice).deposit(D, 5n, 5n), 'not on the curve'), 'a key that is not a curve point is refused');
  ok(await reverts(pool.connect(alice).deposit(55n * U, ...L.pubOf(L.randScalar())), 'unknown denomination'), 'unknown denominations are refused');

  const getRing = async (denom, id, k) => { const r = await pool.ring(denom, id); return { ring: r.xs.slice(0, k).map((x, i) => [x, r.ys[i]]), h: [r.hx, r.hy] }; };
  const msg = (denom, id, k, to, rel, fee, memo = ZERO_MEMO, poolAddr = d.pool) => BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [CHAIN, poolAddr, denom, id, k, to, rel, fee, memo])));
  const make = async (x, { denom = D, id = 0n, k, to, rel = ethers.ZeroAddress, fee = 0n, memo = ZERO_MEMO }) => { const { ring, h } = await getRing(denom, id, k), m = msg(denom, id, k, to, rel, fee, memo), sig = L.sign({ m, x, ring, h, hash5 }); return { args: [denom, id, k, to, rel, fee, sig.c0, sig.s, sig.image, memo], sig, ring, h, m }; };

  const to = await A(fresh), rel = await A(relayerS), fee = 1n * U, w1 = await make(keys[2], { k: 5n, to, rel, fee });
  ok(L.verify({ m: w1.m, ring: w1.ring, h: w1.h, hash5, ...w1.sig }), 'the library verifies its own signature against the on-chain ring');
  ok(await reverts(pool.connect(bob).withdraw(...w1.args.slice(0, 3), await A(bob), ...w1.args.slice(4)), 'invalid ring signature'), 'changing the recipient breaks the signature');
  ok(await reverts(pool.connect(bob).withdraw(...w1.args.slice(0, 5), 0n, ...w1.args.slice(6)), 'invalid ring signature'), 'changing the relay fee breaks the signature');
  const t0 = await kusd.balanceOf(to), s0 = await kusd.balanceOf(sink), rc = await send(pool.connect(relayerS).withdraw(...w1.args));
  ok((await kusd.balanceOf(to)) - t0 === D - 300_000n - fee, 'the recipient gets 100 kUSD less the 0.30 toll and the relay fee');
  ok((await kusd.balanceOf(rel)) === fee && (await kusd.balanceOf(sink)) - s0 === 300_000n, 'relayer gets its fee, sink gets the toll');
  ok((await pool.isSpent(...w1.sig.image)) && (await pool.sealedValue()) === 400n * U, 'the key image is marked spent');
  ok(await reverts(pool.connect(relayerS).withdraw(...w1.args), 'already withdrawn'), 'replaying the withdrawal fails');
  const w1b = await make(keys[2], { k: 5n, to: await A(bob) });
  ok(await reverts(pool.connect(bob).withdraw(...w1b.args), 'already withdrawn'), 'a fresh signature from the same deposit also fails');
  const forged = [...w1b.args]; forged[6] = L.randScalar(); forged[8] = L.pubOf(L.randScalar());
  ok(await reverts(pool.connect(bob).withdraw(...forged), 'invalid ring signature'), 'a forged signature is rejected');
  let threw = false; try { await make(L.randScalar(), { k: 5n, to }); } catch { threw = true; } ok(threw, 'a key outside the ring cannot produce a signature');
  ok(await reverts(pool.connect(bob).withdraw(D, 0n, 9n, to, ethers.ZeroAddress, 0n, 1n, Array(9).fill(1n), L.G, ZERO_MEMO), 'bad ring length'), 'a ring length beyond the deposits is refused');

  for (let i = 0; i < 11; i++) await seal();
  ok((await pool.ringCount(D, 0)) === 16n && (await pool.currentRing(D)) === 1n, 'the ring closes at 16 and the next one opens');
  await seal();
  ok((await pool.ringCount(D, 1)) === 1n && (await pool.locate(...L.pubOf(keys[16])))[2] === 1n, 'the 17th deposit lands in ring 1');
  const w2 = await make(keys[11], { k: 16n, to: await A(bob) }), rc2 = await send(pool.connect(bob).withdraw(...w2.args));
  ok(rc2.status === 1, `a full ring-of-16 withdrawal verifies on-chain (${rc2.gasUsed.toLocaleString()} gas; ring of 5 used ${rc.gasUsed.toLocaleString()})`);
  const w3 = await make(keys[0], { k: 16n, to: await A(bob) }); await send(pool.connect(bob).withdraw(...w3.args));
  ok((await pool.totalWithdrawals()) === 3n, 'an early depositor can withdraw later against the full ring');
  await seal(1_000n * U);
  ok((await pool.ringCount(1_000n * U, 0)) === 1n && (await pool.ringCount(D, 1)) === 1n, 'each denomination keeps its own rings');
  ok((await kusd.balanceOf(d.pool)) === (await pool.sealedValue()), 'pool kUSD balance equals the sealed value');
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');
  ok(!POOL_ABI.some((f) => /owner|pause|upgrade|rescue|admin/i.test(f)), 'the pool ABI has no owner, pause or upgrade function');

  console.log('server');
  const RELAYER_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba'; // anvil account 5 (public test key)
  await send(deployer.sendTransaction({ to: new ethers.Wallet(RELAYER_KEY).address, value: ethers.parseEther('1') }));
  web = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: String(WEB_PORT), CHAIN_ID: String(CHAIN), RPC_URL: anvil.url, VAULT_ADDR: d.vault, POOL_ADDR: d.pool, HYPE_POOL_ADDR: d.hypePool, DARK_ADDR: d.dark, RELAYER_KEY }, stdio: ['ignore', 'ignore', 'inherit'] });
  const base = `http://127.0.0.1:${WEB_PORT}`, get = async (p, body) => { const r = await fetch(base + p, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined); return { status: r.status, body: await (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() }; };
  for (let i = 0; i < 60; i++) { try { await fetch(base + '/api/config'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  const cfg = (await get('/api/config')).body, st = (await get('/api/stats')).body;
  ok(cfg.vault === d.vault && cfg.pool === d.pool && cfg.kusd === d.kusd && cfg.usdc === d.usdc && cfg.sink === sink, '/api/config reports the contract addresses read from the vault');
  ok(st.live && st.reserves === (await vault.reserves()).toString() && st.supply === (await kusd.totalSupply()).toString() && st.backing >= 1, '/api/stats matches the vault on-chain');
  ok(st.sealed === (await pool.sealedValue()).toString() && st.deposits === 18 && st.withdrawals === 3, '/api/stats matches the pool on-chain');
  ok(st.rings.find((r) => r.denom === D.toString()).ring === 1 && st.rings.find((r) => r.denom === D.toString()).filled === 1, '/api/stats reports the open ring per denomination');
  const stranger = ethers.Wallet.createRandom().address, w4 = await make(keys[16], { id: 1n, k: 1n, to: stranger, rel: cfg.relayer, fee: BigInt(cfg.relayFee) });
  const body = { denom: String(D), ringId: '1', k: '1', to: stranger, fee: cfg.relayFee, c0: w4.sig.c0.toString(), s: w4.sig.s.map(String), image: w4.sig.image.map(String) };
  const wm = await make(keys[1], { k: 16n, to: await A(bob), memo: ethers.id('an order') });
  ok(await reverts(pool.connect(bob).withdraw(...wm.args.slice(0, 9), ZERO_MEMO), 'invalid ring signature'), 'the memo is covered by the signature');
  ok(await reverts(pool.connect(relayerS).withdraw(...wm.args), 'for the recipient to execute'), 'a withdrawal carrying a memo can only be executed by its recipient');
  const low = await get('/api/relay', { ...body, fee: '1' }); ok(low.status === 400 && /relay fee/.test(low.body.error), 'the relayer refuses a fee below its minimum');
  const tam = await get('/api/relay', { ...body, to: await A(bob) }); ok(tam.status === 400 && /invalid ring signature/.test(tam.body.error), 'the relayer cannot redirect a withdrawal');
  const r1 = await get('/api/relay', body); if (r1.body.tx) await provider.waitForTransaction(r1.body.tx);
  ok(r1.status === 200 && (await kusd.balanceOf(stranger)) === D - 300_000n - BigInt(cfg.relayFee), 'a relayed withdrawal pays an address that never held gas');
  ok((await provider.getBalance(stranger)) === 0n && (await provider.getTransactionCount(stranger)) === 0, '  and that address sent no transaction');
  const r2 = await get('/api/relay', body); ok(r2.status === 400 && /already withdrawn/.test(r2.body.error), 'the relayer rejects a replay');
  for (const p of ['/', '/app', '/docs', '/lsag.js', '/abi.js', '/vendor/ethers.umd.min.js']) { const r = await get(p); ok(r.status === 200 && r.body.length > 200, `GET ${p}`); }
  ok((await get('/../package.json')).status !== 200 && (await get('/api/nope')).status === 404, 'paths outside the client folder are not served');
} catch (e) { bad++; console.error(e); } finally { web?.kill(); anvil.stop(); }
console.log(`\ne2e: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
