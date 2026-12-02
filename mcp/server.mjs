#!/usr/bin/env node
// KORE MCP server: private dollars for AI agents.
//
// Runs on the agent's own machine and speaks MCP over stdio. Wallet keys and note secrets stay in
// this process and in a local file; the only things sent out are ordinary transactions to Elysium
// and ring signatures to the public relayer, which cannot redirect a claim.
//
//   claude mcp add kore -- node /path/to/kore/mcp/server.mjs
//
// Environment:
//   KORE_PRIVATE_KEY   wallet key that pays (mint, send, pay an invoice, redeem). Optional: creating
//                      invoices, checking them and claiming notes need no wallet at all.
//   KORE_SITE          KORE site to read contract addresses from (default https://koreelysium.org)
//   KORE_RPC           RPC override (default: the one the site reports)
//   KORE_HOME          where notes are kept (default ~/.kore)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { ethers } from 'ethers';
import * as L from '../client/lsag.js';
import * as S from '../client/stealth.js';
import { ERC20_ABI, VAULT_ABI, POOL_ABI, ROUTER_ABI, INBOX_ABI, INBOX_HYPE_ABI, WITHDRAW_TYPES, ZERO_MEMO } from '../client/abi.js';

const VERSION = '0.1.0', SITE = (process.env.KORE_SITE || 'https://koreelysium.org').replace(/\/+$/, ''), HOME = process.env.KORE_HOME || path.join(os.homedir(), '.kore');
const log = (...a) => process.stderr.write('[kore-mcp] ' + a.join(' ') + '\n'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const U = 1_000_000n, LOTS = [10000n, 1000n, 100n, 10n], MAX_NOTES = 32, coder = ethers.AbiCoder.defaultAbiCoder();
const hash5 = (m, a, b, c, d) => BigInt(ethers.keccak256(coder.encode(['bytes32', 'uint256', 'uint256', 'uint256', 'uint256'], [ethers.toBeHex(m, 32), a, b, c, d])));
const usd = (v) => ethers.formatUnits(v, 6), amt = (v, asset) => (asset === 'hype' ? ethers.formatEther(v) + ' HYPE' : usd(v) + ' kUSD');
const hs = S.makeHs(ethers), HLOTS = [1000n, 100n, 10n, 1n].map((x) => x * 10n ** 17n);
const b64u = { enc: (t) => Buffer.from(t, 'utf8').toString('base64url'), dec: (t) => Buffer.from(t, 'base64url').toString('utf8') };

// ---- chain access, set up on first use -------------------------------------------------
let ctx = null;
async function chain() {
  if (ctx) return ctx;
  const r = await fetch(SITE + '/api/config'); if (!r.ok) throw new Error('could not read ' + SITE + '/api/config');
  const cfg = await r.json(); if (!cfg.vault || !cfg.pool || !cfg.kusd) throw new Error('the KORE contracts are not set on ' + SITE);
  const gap = cfg.chainId === 99901 ? 280 : 0;
  class Spaced extends ethers.JsonRpcProvider { #tail = Promise.resolve(); _send(p) { const run = () => super._send(p), out = this.#tail.then(run, run); this.#tail = out.then(() => sleep(gap), () => sleep(gap)); return out; } }
  const provider = new Spaced(process.env.KORE_RPC || cfg.rpcUrl, cfg.chainId, { staticNetwork: true, batchMaxCount: 1 });
  const wallet = process.env.KORE_PRIVATE_KEY ? new ethers.NonceManager(new ethers.Wallet(process.env.KORE_PRIVATE_KEY, provider)) : null;
  const C = (addr, abi, s = provider) => new ethers.Contract(addr, abi, s);
  ctx = { cfg, provider, wallet, address: wallet ? await wallet.getAddress() : '', pool: C(cfg.pool, POOL_ABI), hypePool: cfg.hypePool ? C(cfg.hypePool, POOL_ABI) : null, vault: C(cfg.vault, VAULT_ABI), usdc: C(cfg.usdc, ERC20_ABI), kusd: C(cfg.kusd, ERC20_ABI), C };
  return ctx;
}
const needWallet = (c) => { if (!c.wallet) throw new Error('this tool moves funds from a wallet: set KORE_PRIVATE_KEY for the KORE MCP server'); };
const needRouter = (c) => { if (!c.cfg.router) throw new Error('the router is not available on this network'); };

// ---- local note store ---------------------------------------------------------------------
const storeFile = (c) => path.join(HOME, `notes-${c.cfg.chainId}.json`);
const load = (c) => { try { return JSON.parse(readFileSync(storeFile(c), 'utf8')); } catch { return { notes: [], invoices: [] }; } };
const save = (c, s) => { if (!existsSync(HOME)) mkdirSync(HOME, { recursive: true, mode: 0o700 }); writeFileSync(storeFile(c), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 }); };

// ---- helpers ------------------------------------------------------------------------------
function splitLots(amount) { const t = String(amount).replace(/,/g, '').trim(); if (!/^\d{1,7}$/.test(t)) throw new Error('amount must be a whole number of kUSD'); let r = BigInt(t); if (r <= 0n || r % 10n) throw new Error('amount must be a multiple of 10 kUSD');
  const out = []; for (const d of LOTS) while (r >= d) { out.push(d); r -= d; } if (out.length > MAX_NOTES) throw new Error(`that amount needs ${out.length} notes; one transaction holds ${MAX_NOTES}. Use a rounder amount or split it.`); return out; }
const units = (amount) => { const t = String(amount).replace(/,/g, '').trim(); if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error('amount must be a number with up to 6 decimals'); const v = ethers.parseUnits(t, 6); if (v <= 0n) throw new Error('amount must be above zero'); return v; };
async function approve(c, token, spender, amount) { const t = c.C(token, ERC20_ABI, c.wallet); if ((await t.allowance(c.address, spender)) >= amount) return; await (await t.approve(spender, amount)).wait(); }
async function locate(c, x) { const p = L.pubOf(x); let pool = c.pool, asset = 'usd', loc = await pool.locate(p[0], p[1]); if (!loc[0] && c.hypePool) { pool = c.hypePool; asset = 'hype'; loc = await pool.locate(p[0], p[1]); } if (!loc[0]) return null;
  const r = await pool.ring(loc[1], loc[2]), h = [r.hx, r.hy], image = L.imageOf(x, h);
  return { pool, asset, denom: loc[1], ringId: loc[2], ring: r.xs.map((v, i) => [v, r.ys[i]]), h, image, spent: await pool.isSpent(image[0], image[1]) }; }
// The agent's KORE address key: from the wallet's signature when there is a wallet (the same address the app shows), otherwise random. Kept in the local store.
async function addrKey(c) { const s = load(c); if (s.addressKey) return BigInt(s.addressKey); const k = c.wallet ? S.secretFromSig(ethers, await c.wallet.signMessage(S.ADDRESS_MESSAGE('koreelysium.org'))) : L.randScalar(); s.addressKey = k.toString(); save(c, s); return k; }
function parseInvoice(link) { const raw = String(link || '').trim().split('#req=').pop(), f = b64u.dec(raw).split('|'); if (f[0] !== '1' || f.length < 3) throw new Error('that is not a KORE invoice link');
  const items = f.slice(2).join('|').split(',').map((t) => { const [d, x, y] = t.split(':'); if (!/^\d{2,5}$/.test(d || '') || !/^[0-9a-f]{1,64}$/.test(x || '') || !/^[0-9a-f]{1,64}$/.test(y || '')) throw new Error('that is not a KORE invoice link'); return { denom: BigInt(d) * U, p: [BigInt('0x' + x), BigInt('0x' + y)] }; });
  if (!items.length || items.length > MAX_NOTES || items.some((i) => !LOTS.includes(i.denom / U) || !L.onCurve(i.p))) throw new Error('that invoice link is malformed');
  return { memo: decodeURIComponent(f[1]).slice(0, 60), items, total: items.reduce((a, i) => a + i.denom, 0n) }; }
const invoiceLink = (memo, notes) => SITE + '/app#req=' + b64u.enc('1|' + encodeURIComponent(memo) + '|' + notes.map((n) => { const p = L.pubOf(n.x); return n.d + ':' + p[0].toString(16) + ':' + p[1].toString(16); }).join(','));
async function sealMany(c, lots, source) { const keys = lots.map(() => L.randScalar()), pubs = keys.map(L.pubOf), denoms = lots.map((d) => d * U), total = denoms.reduce((a, b) => a + b, 0n), fromUsdc = source !== 'kusd';
  const bal = await (fromUsdc ? c.usdc : c.kusd).balanceOf(c.address); if (bal < total) throw new Error(`the wallet holds ${usd(bal)} ${fromUsdc ? 'USDC' : 'kUSD'} and this needs ${usd(total)}`);
  await approve(c, fromUsdc ? c.cfg.usdc : c.cfg.kusd, c.cfg.router, total);
  const tx = await c.C(c.cfg.router, ROUTER_ABI, c.wallet)[fromUsdc ? 'payFromUsdc' : 'payFromKusd'](denoms, pubs.map((p) => p[0]), pubs.map((p) => p[1])); await tx.wait();
  return { keys, total, tx: tx.hash }; }
async function claimOne(c, note, to) { const x = L.decodeNote(note), f = await locate(c, x); if (!f) return { note: note.slice(0, 18) + '…', status: 'not sealed in the pool yet' }; if (f.spent) return { note: note.slice(0, 18) + '…', status: 'already claimed' };
  const k = BigInt(f.ring.length), hype = f.asset === 'hype', rel = c.cfg.relayer || ethers.ZeroAddress, fee = c.cfg.relayer ? BigInt(hype ? c.cfg.relayFeeHype : c.cfg.relayFee) : 0n;
  if (!c.cfg.relayer) needWallet(c);
  const m = BigInt(ethers.keccak256(coder.encode(WITHDRAW_TYPES, [c.cfg.chainId, await f.pool.getAddress(), f.denom, f.ringId, k, to, rel, fee, ZERO_MEMO]))), sig = L.sign({ m, x, ring: f.ring, h: f.h, hash5 });
  let hash;
  if (c.cfg.relayer) { const r = await fetch(SITE + '/api/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ asset: f.asset, denom: f.denom.toString(), ringId: f.ringId.toString(), k: k.toString(), to, fee: fee.toString(), c0: sig.c0.toString(), s: sig.s.map(String), image: sig.image.map(String) }) }), j = await r.json(); if (j.error) throw new Error(j.error); hash = j.tx; await c.provider.waitForTransaction(hash); }
  else { const tx = await f.pool.connect(c.wallet).withdraw(f.denom, f.ringId, k, to, rel, fee, sig.c0, sig.s, sig.image, ZERO_MEMO); await tx.wait(); hash = tx.hash; }
  const toll = (f.denom * 30n) / 10000n;
  return { amount: amt(f.denom, f.asset), received: hype ? ethers.formatEther(f.denom - toll - fee) : usd(f.denom - toll - fee), asset: hype ? 'HYPE (wrapped)' : 'kUSD', hiddenAmong: Number(k), gasPaidByYou: c.cfg.relayer ? 'none' : 'yes', tx: hash, status: 'claimed' }; }

// ---- tools --------------------------------------------------------------------------------
const str = (description) => ({ type: 'string', description }), obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = {
  kore_status: { description: 'Show the KORE vault (USDC reserves, kUSD supply, backing), the shielded pool, and this agent\'s wallet balances if a wallet is configured.', inputSchema: obj({}),
    run: async () => { const c = await chain(), s = await (await fetch(SITE + '/api/stats')).json(); const out = { network: c.cfg.network, chainId: c.cfg.chainId, vaultUsdc: usd(s.reserves || 0), kusdSupply: usd(s.supply || 0), backing: s.backing, sealedInPool: usd(s.sealed || 0), relayer: c.cfg.relayer ? 'available, fee ' + usd(c.cfg.relayFee) + ' kUSD per claim' : 'not available', wallet: c.address || 'none configured (KORE_PRIVATE_KEY not set)' };
      if (c.address) { out.usdc = usd(await c.usdc.balanceOf(c.address)); out.kusd = usd(await c.kusd.balanceOf(c.address)); out.gas = ethers.formatEther(await c.provider.getBalance(c.address)) + ' ' + (c.cfg.gas || 'HYPE'); } return out; } },
  kore_mint: { description: 'Mint kUSD 1:1 from the wallet\'s USDC. Public transaction.', inputSchema: obj({ amount: str('USDC to convert, e.g. "250" or "12.5"') }, ['amount']),
    run: async ({ amount }) => { const c = await chain(); needWallet(c); const a = units(amount); await approve(c, c.cfg.usdc, c.cfg.vault, a); const tx = await c.vault.connect(c.wallet).mint(a, c.address); await tx.wait(); return { minted: usd(a) + ' kUSD', tx: tx.hash }; } },
  kore_redeem: { description: 'Redeem the wallet\'s kUSD for USDC from the vault, less the 0.30% toll. Public transaction.', inputSchema: obj({ amount: str('kUSD to redeem') }, ['amount']),
    run: async ({ amount }) => { const c = await chain(); needWallet(c); const a = units(amount); const tx = await c.vault.connect(c.wallet).redeem(a, c.address); await tx.wait(); return { redeemed: usd(a) + ' kUSD', received: usd(a - (a * 30n) / 10000n) + ' USDC', tx: tx.hash }; } },
  kore_send: { description: 'Send private dollars: seal an amount in the shielded pool in one transaction and get back a pay link for each note. Whoever holds a link can claim it once, to any address, with no gas. Amount must be a multiple of 10 kUSD.', inputSchema: obj({ amount: str('whole kUSD, a multiple of 10, e.g. "250"'), label: str('optional label kept locally'), source: { type: 'string', enum: ['usdc', 'kusd'], description: 'pay from USDC (default) or from kUSD already held' } }, ['amount']),
    run: async ({ amount, label, source }) => { const c = await chain(); needWallet(c); needRouter(c); const lots = splitLots(amount), r = await sealMany(c, lots, source), s = load(c);
      const notes = r.keys.map((x, i) => ({ note: L.encodeNote(x), denom: (lots[i] * U).toString(), label: label || 'sent', kind: 'sent', at: Date.now() })); s.notes.unshift(...notes); save(c, s);
      return { sent: usd(r.total) + ' kUSD', notes: notes.length, tx: r.tx, links: notes.map((n) => ({ amount: usd(n.denom), link: SITE + '/app#note=' + n.note })), warning: 'Each link is the only key to its note. Anyone who sees a link can claim it.' }; } },
  kore_create_invoice: { description: 'Create an invoice link to get paid in private dollars. The link holds one-time public keys, never an address. Needs no wallet. The secrets are saved locally so this agent can claim the payment later.', inputSchema: obj({ amount: str('whole kUSD, a multiple of 10'), memo: str('optional memo the payer sees, up to 60 characters') }, ['amount']),
    run: async ({ amount, memo = '' }) => { const c = await chain(), lots = splitLots(amount), m = String(memo).trim().slice(0, 60), notes = lots.map((d) => ({ d, x: L.randScalar() })), link = invoiceLink(m, notes), s = load(c);
      const kept = notes.map((n) => ({ note: L.encodeNote(n.x), denom: (n.d * U).toString(), label: m || 'invoice', kind: 'invoice', at: Date.now() })); s.notes.unshift(...kept); s.invoices.unshift({ memo: m, total: String(amount), link, at: Date.now(), notes: kept.map((k) => k.note) }); save(c, s);
      return { amount: amount + ' kUSD', memo: m, notes: notes.length, link }; } },
  kore_invoice_status: { description: 'Check whether a KORE invoice link has been paid.', inputSchema: obj({ link: str('the invoice link') }, ['link']),
    run: async ({ link }) => { const c = await chain(), inv = parseInvoice(link); let paid = 0; for (const it of inv.items) if ((await c.pool.locate(it.p[0], it.p[1]))[0]) paid++; return { memo: inv.memo, amount: usd(inv.total) + ' kUSD', notes: inv.items.length, notesPaid: paid, status: paid === inv.items.length ? 'paid in full' : paid ? 'partly paid' : 'not paid yet' }; } },
  kore_pay_invoice: { description: 'Pay a KORE invoice link from the wallet in one transaction. The recipient\'s address is not part of the payment.', inputSchema: obj({ link: str('the invoice link'), source: { type: 'string', enum: ['usdc', 'kusd'], description: 'pay from USDC (default) or kUSD' } }, ['link']),
    run: async ({ link, source }) => { const c = await chain(); needWallet(c); needRouter(c); const inv = parseInvoice(link), due = []; for (const it of inv.items) if (!(await c.pool.locate(it.p[0], it.p[1]))[0]) due.push(it);
      if (!due.length) return { status: 'this invoice is already paid in full' }; const total = due.reduce((a, i) => a + i.denom, 0n), fromUsdc = source !== 'kusd';
      const bal = await (fromUsdc ? c.usdc : c.kusd).balanceOf(c.address); if (bal < total) throw new Error(`the wallet holds ${usd(bal)} ${fromUsdc ? 'USDC' : 'kUSD'} and this invoice needs ${usd(total)}`);
      await approve(c, fromUsdc ? c.cfg.usdc : c.cfg.kusd, c.cfg.router, total);
      const tx = await c.C(c.cfg.router, ROUTER_ABI, c.wallet)[fromUsdc ? 'payFromUsdc' : 'payFromKusd'](due.map((i) => i.denom), due.map((i) => i.p[0]), due.map((i) => i.p[1])); await tx.wait();
      return { paid: usd(total) + (fromUsdc ? ' USDC' : ' kUSD'), memo: inv.memo, notes: due.length, tx: tx.hash, status: 'paid in full' }; } },
  kore_notes: { description: 'List the notes this agent holds locally (from invoices it created or payments it sent) and whether each is sealed in the pool, claimed, or still waiting to be paid.', inputSchema: obj({}),
    run: async () => { const c = await chain(), s = load(c), out = []; let claimable = 0n; for (const n of s.notes.slice(0, 64)) { const f = await locate(c, L.decodeNote(n.note)), status = !f ? 'waiting to be paid' : f.spent ? 'claimed' : 'sealed, claimable'; if (f && !f.spent && f.asset === 'usd') claimable += BigInt(n.denom); out.push({ amount: amt(BigInt(n.denom), n.asset || 'usd'), label: n.label, kind: n.kind, status, hiddenAmong: f && !f.spent ? f.ring.length : undefined }); }
      return { claimable: usd(claimable) + ' kUSD', notes: out, file: storeFile(c) }; } },
  kore_claim: { description: 'Claim sealed notes to an address through the relayer, with no gas. Claims every claimable local note unless one note or link is given. The claim cannot be linked to the deposit that funded it.', inputSchema: obj({ to: str('address that receives the kUSD'), note: str('optional: one note (kore-note-…) or pay link to claim instead of all local notes') }, ['to']),
    run: async ({ to, note }) => { const c = await chain(); if (!ethers.isAddress(to)) throw new Error('"to" must be an address'); const s = load(c), list = note ? [String(note).trim().split('#note=').pop()] : s.notes.map((n) => n.note), results = []; let got = 0n;
      for (const n of list.slice(0, 32)) { try { let r; try { r = await claimOne(c, n, to); } catch (e) { if (!/slow down/.test(e.message)) throw e; await sleep(61_000); r = await claimOne(c, n, to); } results.push(r); if (r.status === 'claimed') { if (r.asset === 'kUSD') got += ethers.parseUnits(r.received, 6); if (results.filter((x) => x.status === 'claimed').length % 9 === 0) await sleep(61_000); } } catch (e) { results.push({ note: n.slice(0, 18) + '…', status: 'failed: ' + (e.shortMessage || e.message) }); } }
      return { to, claimed: results.filter((r) => r.status === 'claimed').length, received: usd(got) + ' kUSD', results }; } },
  kore_address: { description: 'Get this agent\'s KORE address: one reusable public address (starts with "kore") that anyone can pay privately in dollars or HYPE. Safe to publish. Every payment to it is sealed under a different one-time key, so payments cannot be linked to each other or to this agent.', inputSchema: obj({}),
    run: async () => { const c = await chain(), s = await addrKey(c); return { address: S.encodeAddr(L.pubOf(s)), payLink: SITE + '/app#to=' + S.encodeAddr(L.pubOf(s)), accepts: ['USDC', 'kUSD', ...(c.cfg.inboxHype ? ['HYPE'] : [])], key: c.wallet ? 'derived from the wallet signature, the same address the KORE app shows for this wallet' : 'generated and kept in ' + storeFile(c) }; } },
  kore_pay_address: { description: 'Pay a KORE address privately in one transaction. Dollars: a multiple of 10, from USDC (default) or kUSD. HYPE: a multiple of 0.1, sent as native HYPE. The recipient is not visible on-chain; this wallet and the amount are.', inputSchema: obj({ address: str('the KORE address to pay (kore…, 69 characters)'), amount: str('e.g. "250" for dollars or "2.5" for HYPE'), asset: { type: 'string', enum: ['usdc', 'kusd', 'hype'], description: 'what to pay with (default usdc)' } }, ['address', 'amount']),
    run: async ({ address, amount, asset = 'usdc' }) => { const c = await chain(); needWallet(c); const to = S.decodeAddr(address), hype = asset === 'hype', inbox = hype ? c.cfg.inboxHype : c.cfg.inbox; if (!inbox) throw new Error((hype ? 'HYPE addresses' : 'addresses') + ' are not available on this network');
      const t = String(amount).replace(/,/g, '').trim(); if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new Error('amount must be a plain number'); const a = ethers.parseUnits(t, hype ? 18 : 6), den = a > 0n ? S.split(a, hype ? HLOTS : LOTS.map((d) => d * U)) : null;
      if (!den) throw new Error('amount must be a multiple of ' + (hype ? '0.1 HYPE' : '10')); if (den.length > MAX_NOTES) throw new Error('that amount needs ' + den.length + ' notes; one payment holds ' + MAX_NOTES + '. Use a rounder amount or split it.');
      const show = (v) => (hype ? ethers.formatEther(v) + ' HYPE' : usd(v) + (asset === 'kusd' ? ' kUSD' : ' USDC')), bal = hype ? await c.provider.getBalance(c.address) : await (asset === 'kusd' ? c.kusd : c.usdc).balanceOf(c.address); if (bal < a) throw new Error('the wallet holds ' + show(bal) + ' and this needs ' + show(a));
      const dv = S.derive(hs, to, den.length), args = [den, dv.keys.map((k) => k[0]), dv.keys.map((k) => k[1]), dv.R[0], dv.R[1]]; let tx;
      if (hype) tx = await c.C(inbox, INBOX_HYPE_ABI, c.wallet).send(...args, { value: a }); else { await approve(c, asset === 'kusd' ? c.cfg.kusd : c.cfg.usdc, inbox, a); tx = await c.C(inbox, INBOX_ABI, c.wallet)[asset === 'kusd' ? 'sendFromKusd' : 'sendFromUsdc'](...args); }
      await tx.wait(); return { paid: show(a), to: address, notes: den.length, tx: tx.hash, note: 'Only the owner of that address can find or claim this payment.' }; } },
  kore_check_address: { description: 'Look for payments sent to this agent\'s KORE address and save them as local notes. Needs no wallet and no gas. Claim what it finds with kore_claim.', inputSchema: obj({}),
    run: async () => { const c = await chain(), s = await addrKey(c), st = load(c); st.seen ||= {}; const found = [];
      for (const [inbox, asset] of [[c.cfg.inbox, 'usd'], [c.cfg.inboxHype, 'hype']]) { if (!inbox) continue; const ib = c.C(inbox, INBOX_ABI), pl = asset === 'hype' ? c.hypePool : c.pool, n = Number(await ib.count());
        for (let from = st.seen[asset] || 0; from < n; from += 200) for (const p of await ib.page(from, 200)) { const xs = S.scan(hs, s, p); if (!xs) continue;
          for (const x of xs) { const note = L.encodeNote(x); if (st.notes.some((v) => v.note === note)) continue; const pub = L.pubOf(x), loc = await pl.locate(pub[0], pub[1]); if (!loc[0]) continue; st.notes.unshift({ note, denom: loc[1].toString(), asset, label: 'paid to my address', kind: 'address', at: Number(p[4]) * 1000 }); found.push({ amount: amt(loc[1], asset) }); } }
        st.seen[asset] = n; }
      save(c, st); return { address: S.encodeAddr(L.pubOf(s)), newNotes: found.length, found, next: found.length ? 'claim them with kore_claim' : 'nothing new' }; } },
};

// ---- MCP over stdio (JSON-RPC 2.0, one message per line) -----------------------------------
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
async function handle(msg) {
  const { id, method, params = {} } = msg, reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result }), fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'kore', title: 'KORE: private dollars', version: VERSION }, instructions: 'Tools for kUSD, the private dollar on Elysium. Amounts for kore_send and kore_create_invoice are multiples of 10 kUSD. Links and notes returned by these tools are secrets: do not post them anywhere public.' });
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
  if (method === 'tools/call') { const t = TOOLS[params.name]; if (!t) return fail(-32602, 'unknown tool: ' + params.name);
    try { const out = await t.run(params.arguments || {}); return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }); }
    catch (e) { return reply({ content: [{ type: 'text', text: 'Error: ' + (e.reason || e.shortMessage || e.message) }], isError: true }); } }
  if (id !== undefined) fail(-32601, 'method not found: ' + method);
}
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => { if (!line.trim()) return; let msg; try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  queue = queue.then(() => handle(msg)).catch((e) => log('error', e.message)); }).on('close', () => queue.then(() => process.exit(0)));
log(`ready · site ${SITE} · notes in ${HOME} · wallet ${process.env.KORE_PRIVATE_KEY ? 'configured' : 'not configured'}`);
