// Deploys KoreRouter (many notes in one transaction: KORE Payroll) against the vault and kUSD pool
// already recorded in deployments/<chainId>.json.
//
//   DEPLOYER_KEY=0x...  node scripts/deploy-router.mjs          dry run: prints the plan, sends nothing
//   DEPLOYER_KEY=0x...  node scripts/deploy-router.mjs --yes    sends the deployment
//
// The router has no owner. The deployer has no power over it afterwards.
import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployRouter } from './lib.mjs';

const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', CHAIN_ID = +(process.env.CHAIN_ID || 99901), go = process.argv.includes('--yes');
const die = (m) => { console.error('deploy-router: ' + m); process.exit(1); };
const file = new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url);
let dep; try { dep = JSON.parse(readFileSync(file, 'utf8')); } catch { die(`deployments/${CHAIN_ID}.json not found: deploy the vault and pools first`); }
if (dep.router) die('a router is already recorded: ' + dep.router);
if (!process.env.DEPLOYER_KEY) die('set DEPLOYER_KEY in your shell (it is not saved anywhere)');

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 }), net = await provider.send('eth_chainId', []);
if (Number(net) !== CHAIN_ID) die(`RPC is chain ${Number(net)}, expected ${CHAIN_ID}`);
const wallet = new ethers.Wallet(process.env.DEPLOYER_KEY, provider), bal = await provider.getBalance(wallet.address);
for (const [n, a] of [['vault', dep.vault], ['kUSD pool', dep.pool]]) if ((await provider.getCode(a)) === '0x') die(`${n} ${a} has no code on this chain`);
console.log(`chain     ${CHAIN_ID}\ndeployer  ${wallet.address} (${ethers.formatEther(bal)} HYPE)\nvault     ${dep.vault}\nkUSD pool ${dep.pool}\nrouter    will land at ${ethers.getCreateAddress({ from: wallet.address, nonce: await provider.getTransactionCount(wallet.address) })}`);
if (!go) { console.log('\nDry run. Nothing was sent. Re-run with --yes to deploy.'); process.exit(0); }
if (bal === 0n) die('the deployer has no HYPE for gas');

const router = await deployRouter(wallet, { vault: dep.vault, pool: dep.pool, log: (m) => console.log(m) });
writeFileSync(file, JSON.stringify({ ...dep, router, routerDeployedAt: new Date().toISOString() }, null, 2) + '\n');
console.log(`\nSaved to deployments/${CHAIN_ID}.json. The server reads it on start, or set ROUTER_ADDR=${router}`);
