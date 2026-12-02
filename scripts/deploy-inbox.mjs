// Deploys KoreInbox (reusable private addresses) against the existing vault and kUSD pool,
// or with --hype, KoreInboxHype against the existing HYPE pool.
//
//   DEPLOYER_KEY=0x...  node scripts/deploy-inbox.mjs          dry run: prints the plan, sends nothing
//   DEPLOYER_KEY=0x...  node scripts/deploy-inbox.mjs --yes    sends the deployment
//
// The contract has no owner and holds nothing between calls. The deployer has no power over it.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployInbox, deployInboxHype } from './lib.mjs';

const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', CHAIN_ID = +(process.env.CHAIN_ID || 99901), go = process.argv.includes('--yes'), HYPE = process.argv.includes('--hype'), KEY = HYPE ? 'inboxHype' : 'inbox';
const die = (m) => { console.error('deploy-inbox: ' + m); process.exit(1); };
const file = new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), d = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
if (!d?.vault || !d?.pool || !d?.hypePool) die('no deployment found: run scripts/deploy.mjs first');
if (d[KEY]) die('this deployment already has that inbox: ' + d[KEY]);
if (!process.env.DEPLOYER_KEY) die('set DEPLOYER_KEY in your shell (it is not saved anywhere)');

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
if (Number(await provider.send('eth_chainId', [])) !== CHAIN_ID) die('the RPC is not chain ' + CHAIN_ID);
if ((await provider.getCode(d.vault)) === '0x' || (await provider.getCode(d.pool)) === '0x' || (await provider.getCode(d.hypePool)) === '0x') die('the vault or a pool is not deployed on this chain');
const wallet = new ethers.Wallet(process.env.DEPLOYER_KEY, provider), bal = await provider.getBalance(wallet.address), nonce = await provider.getTransactionCount(wallet.address);
const at = ethers.getCreateAddress({ from: wallet.address, nonce });
console.log(`chain       ${CHAIN_ID}\ndeployer    ${wallet.address} (${ethers.formatEther(bal)} HYPE)\n` + (HYPE ? `HYPE pool   ${d.hypePool}\nwraps with  ${d.whype}` : `vault       ${d.vault}\nkUSD pool   ${d.pool}`) + `\n\nwill deploy\n  ${HYPE ? 'HYPE inbox' : 'inbox     '} ${at}`);
if (!go) { console.log('\nDry run. Nothing was sent. Re-run with --yes to deploy.'); process.exit(0); }
if (bal < ethers.parseEther('0.005')) die('the deployer needs at least 0.005 HYPE for gas');

const inbox = HYPE ? await deployInboxHype(wallet, { hypePool: d.hypePool }) : await deployInbox(wallet, { vault: d.vault, pool: d.pool });
writeFileSync(file, JSON.stringify({ ...d, [KEY]: inbox, [KEY + 'DeployedAt']: new Date().toISOString() }, null, 2) + '\n');
console.log(`inbox       ${inbox}\n\nSaved to deployments/${CHAIN_ID}.json.`);
