// MCP end-to-end: two agents, each running mcp/server.mjs as its own process over stdio, on a local anvil
// chain with the real contracts and the real site server as relayer.
//   agent A has no wallet: it creates an invoice and later claims.
//   agent B has a funded wallet: it pays the invoice, sends, mints and redeems.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { ERC20_ABI, VAULT_ABI, POOL_ABI } from '../client/abi.js';
import { deployAll, startAnvil } from '../scripts/lib.mjs';

const RPC_PORT = 8591, WEB = 8592, CHAIN = 31337, U = 1_000_000n;
const KEY_B = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil account 1, a public test key
let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };

function agent(env) { const p = spawn(process.execPath, ['mcp/server.mjs'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] }); let id = 0, buf = ''; const waiting = new Map(), stray = [];
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { stray.push(line); continue; } const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } else stray.push(line); } });
  const rpc = (method, params) => new Promise((res) => { const i = ++id; waiting.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  const call = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }), text = r.result?.content?.[0]?.text || ''; if (r.result?.isError) return { error: text }; try { return JSON.parse(text); } catch { return { error: 'unparseable: ' + text }; } };
  return { rpc, call, notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'), raw: (t) => p.stdin.write(t + '\n'), stray, stop: () => p.kill() }; }

const anvil = await startAnvil(RPC_PORT, CHAIN); let web, A, B;
try {
  const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  const [deployer, bSigner, sinkS] = await Promise.all([0, 1, 2].map((i) => provider.getSigner(i))), addrB = await bSigner.getAddress(), sink = await sinkS.getAddress();
  const d = await deployAll(deployer, { usdc: null, whype: null, sink }), send = async (p) => (await p).wait();
  const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], bSigner), kusd = new ethers.Contract(d.kusd, ERC20_ABI, provider), vault = new ethers.Contract(d.vault, VAULT_ABI, provider), pool = new ethers.Contract(d.pool, POOL_ABI, provider);
  await send(usdc.mint(addrB, 10_000n * U));
  const relKey = ethers.Wallet.createRandom().privateKey; await send(deployer.sendTransaction({ to: new ethers.Wallet(relKey).address, value: ethers.parseEther('2') }));
  web = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: String(WEB), CHAIN_ID: String(CHAIN), RPC_URL: anvil.url, VAULT_ADDR: d.vault, POOL_ADDR: d.pool, HYPE_POOL_ADDR: d.hypePool, DARK_ADDR: d.dark, ROUTER_ADDR: d.router, INBOX_ADDR: d.inbox, INBOX_HYPE_ADDR: d.inboxHype, RELAYER_KEY: relKey, KEEPER_MS: '600000' }, stdio: ['ignore', 'ignore', 'inherit'] });
  const SITE = 'http://127.0.0.1:' + WEB; for (let i = 0; i < 60; i++) { try { await fetch(SITE + '/api/config'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  const homeA = mkdtempSync(path.join(os.tmpdir(), 'koreA-')), homeB = mkdtempSync(path.join(os.tmpdir(), 'koreB-'));
  A = agent({ KORE_SITE: SITE, KORE_HOME: homeA, KORE_PRIVATE_KEY: '' }); B = agent({ KORE_SITE: SITE, KORE_HOME: homeB, KORE_PRIVATE_KEY: KEY_B });

  console.log('protocol');
  const init = await A.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  ok(init.result?.serverInfo?.name === 'kore' && init.result.protocolVersion === '2025-06-18' && !!init.result.capabilities.tools, 'initialize answers with server info and the tools capability');
  A.notify('notifications/initialized'); ok(JSON.stringify((await A.rpc('ping')).result) === '{}', 'ping answers, and a notification gets no reply');
  const list = (await A.rpc('tools/list')).result.tools;
  ok(list.length === 12 && list.every((t) => t.name.startsWith('kore_') && t.description.length > 20 && t.inputSchema.type === 'object'), 'tools/list returns twelve described tools with schemas');
  ok((await A.rpc('nope/nope')).error?.code === -32601, 'an unknown method is a JSON-RPC error');
  ok((await A.rpc('tools/call', { name: 'kore_nope' })).error?.code === -32602, 'an unknown tool is refused');
  await B.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });

  console.log('agent A · no wallet');
  const stA = await A.call('kore_status'); ok(stA.chainId === CHAIN && /none configured/.test(stA.wallet) && /available/.test(stA.relayer), 'kore_status works without a wallet and reports the relayer');
  ok(/KORE_PRIVATE_KEY/.test((await A.call('kore_mint', { amount: '5' })).error || ''), 'a tool that moves funds says it needs a wallet');
  ok(/multiple of 10/.test((await A.call('kore_create_invoice', { amount: '255' })).error || ''), 'an invoice that is not a multiple of 10 is refused');
  const inv = await A.call('kore_create_invoice', { amount: '250', memo: 'API usage, November' });
  ok(inv.notes === 7 && inv.link.startsWith(SITE + '/app#req=') && inv.memo === 'API usage, November', 'kore_create_invoice returns a 7-note link for 250 kUSD');
  ok(!/0x[0-9a-fA-F]{40}/.test(Buffer.from(inv.link.split('#req=')[1], 'base64url').toString()), 'the link holds no address');
  const store = JSON.parse(readFileSync(path.join(homeA, `notes-${CHAIN}.json`), 'utf8'));
  ok(store.notes.length === 7 && store.notes.every((x) => /^kore-note-[0-9a-f]{64}$/.test(x.note)) && !inv.link.includes(store.notes[0].note.slice(10)), 'the secrets are in the local file and not in the link');
  ok((await A.call('kore_invoice_status', { link: inv.link })).status === 'not paid yet', 'the invoice starts unpaid');
  ok((await A.call('kore_notes')).notes.every((x) => x.status === 'waiting to be paid'), 'kore_notes shows seven notes waiting to be paid');

  console.log('agent B · wallet');
  const stB = await B.call('kore_status'); ok(stB.wallet === addrB && stB.usdc === '10000.0', 'kore_status shows the wallet and its 10,000 USDC');
  ok(/not a KORE invoice|malformed/.test((await B.call('kore_pay_invoice', { link: SITE + '/app#req=bm9wZQ' })).error || ''), 'a bad invoice link is refused');
  const pay = await B.call('kore_pay_invoice', { link: inv.link });
  ok(pay.status === 'paid in full' && pay.notes === 7 && pay.paid === '250.0 USDC' && /^0x[0-9a-f]{64}$/.test(pay.tx), 'kore_pay_invoice pays 250 USDC in one transaction');
  ok((await vault.reserves()) === 250n * U && (await pool.totalDeposits()) === 7n && (await usdc.balanceOf(addrB)) === 9_750n * U, 'the chain agrees: 250 USDC in the vault, seven notes sealed');
  ok((await B.call('kore_pay_invoice', { link: inv.link })).status === 'this invoice is already paid in full', 'paying it again does nothing');
  ok((await A.call('kore_invoice_status', { link: inv.link })).status === 'paid in full', 'agent A sees the invoice as paid');

  console.log('agent A · claim');
  const notesA = await A.call('kore_notes'); ok(notesA.claimable === '250.0 kUSD' && notesA.notes.every((x) => x.status === 'sealed, claimable'), 'kore_notes shows 250 kUSD claimable');
  ok(/address/.test((await A.call('kore_claim', { to: 'nope' })).error || ''), 'a claim to a bad address is refused');
  const dest = ethers.Wallet.createRandom().address, claim = await A.call('kore_claim', { to: dest }), expect = 250n * U - (250n * U * 30n) / 10000n - 7n * 500_000n;
  ok(claim.claimed === 7 && (await kusd.balanceOf(dest)) === expect, `kore_claim relays all seven: ${ethers.formatUnits(expect, 6)} kUSD arrives (250 less tolls and relay fees)`);
  ok((await provider.getTransactionCount(dest)) === 0 && (await provider.getBalance(dest)) === 0n, 'the receiving address never sent a transaction and holds no gas');
  ok((await A.call('kore_claim', { to: dest })).claimed === 0 && (await A.call('kore_notes')).notes.every((x) => x.status === 'claimed'), 'a second claim finds nothing left');

  console.log('agent B · send, mint, redeem');
  const sent = await B.call('kore_send', { amount: '120', label: 'bounty' });
  ok(sent.notes === 3 && sent.links.length === 3 && sent.links.every((l) => l.link.includes('/app#note=kore-note-')), 'kore_send seals 120 kUSD as three notes and returns three pay links');
  const dest2 = ethers.Wallet.createRandom().address, c2 = await A.call('kore_claim', { to: dest2, note: sent.links[0].link });
  ok(c2.claimed === 1 && (await kusd.balanceOf(dest2)) === 100n * U - 300_000n - 500_000n, 'another agent claims one of those links without holding any wallet');
  const mint = await B.call('kore_mint', { amount: '40.5' }); ok(mint.minted === '40.5 kUSD' && (await kusd.balanceOf(addrB)) === 40_500_000n, 'kore_mint turns 40.5 USDC into kUSD');
  const red = await B.call('kore_redeem', { amount: '40.5' }); ok(red.received === '40.3785 USDC' && (await kusd.balanceOf(addrB)) === 0n, 'kore_redeem pays 40.3785 USDC back');
  ok(/holds/.test((await B.call('kore_send', { amount: '320000' })).error || ''), 'sending more than the wallet holds is refused before any transaction');
  console.log('addresses');
  const adA = await A.call('kore_address'), adA2 = await A.call('kore_address'), adB = await B.call('kore_address');
  ok(/^kore[23][0-9a-f]{64}$/.test(adA.address) && adA.address === adA2.address && adA.accepts.includes('HYPE'), 'kore_address gives the walletless agent one stable address');
  ok(/^kore[23][0-9a-f]{64}$/.test(adB.address) && adB.address !== adA.address && /wallet signature/.test(adB.key), 'the agent with a wallet derives its address from the wallet');
  ok((await A.call('kore_check_address')).newNotes === 0, 'kore_check_address finds nothing before any payment');
  const pd = await B.call('kore_pay_address', { address: adA.address, amount: '110' }), ph = await B.call('kore_pay_address', { address: adA.address, amount: '1.2', asset: 'hype' });
  ok(pd.notes === 2 && pd.paid === '110.0 USDC' && ph.notes === 3 && ph.paid === '1.2 HYPE', 'kore_pay_address pays that address 110 USDC and 1.2 HYPE');
  ok(/multiple of 10/.test((await B.call('kore_pay_address', { address: adA.address, amount: '15' })).error || '') && /not a KORE address/.test((await B.call('kore_pay_address', { address: addrB, amount: '10' })).error || ''), 'an odd amount or a wallet address is refused');
  const chk = await A.call('kore_check_address'), chk2 = await A.call('kore_check_address');
  ok(chk.newNotes === 5 && chk2.newNotes === 0, 'kore_check_address finds all five notes once');
  ok((await B.call('kore_check_address')).newNotes === 0, 'the payer finds none of them under its own address');
  const dest3 = ethers.Wallet.createRandom().address, wh = new ethers.Contract(d.whype, ERC20_ABI, provider), c3 = await A.call('kore_claim', { to: dest3 }); if (process.env.DEBUG) console.log(JSON.stringify(c3), (await kusd.balanceOf(dest3)).toString());
  ok((await kusd.balanceOf(dest3)) === 110n * U - 330_000n - 1_000_000n, 'kore_claim pays the 110 kUSD to a fresh address, less tolls and relay fees');
  ok((await wh.balanceOf(dest3)) === 12n * 10n ** 17n - (12n * 10n ** 17n * 30n) / 10_000n - 3n * 20_000_000_000_000_000n, 'and the 1.2 HYPE too, wrapped, with no gas from the agent');
  ok((await usdc.balanceOf(d.vault)) >= (await kusd.totalSupply()), 'vault USDC still covers every kUSD');
  ok(A.stray.length === 0 && B.stray.length === 0, 'nothing but JSON-RPC was written to stdout');
} catch (e) { bad++; console.error(e); } finally { A?.stop(); B?.stop(); web?.kill(); anvil.stop(); }
console.log(`\nmcp: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
