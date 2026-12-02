// Deploys KoreLock (fixed-rate kUSD locks, paid in USDC) against the existing kUSD.
//
//   DEPLOYER_KEY=0x...  node scripts/deploy-lock.mjs          dry run: prints the plan, sends nothing
//   DEPLOYER_KEY=0x...  node scripts/deploy-lock.mjs --yes    sends the deployment
//
// The contract has no owner. The terms and rates below are constructor constants and can never be
// changed. Its reward pool is whatever USDC is sent to its address; that USDC can only leave as
// rewards to lockers.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployLock, LOCK_TIERS } from './lib.mjs';

const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', CHAIN_ID = +(process.env.CHAIN_ID || 99901), go = process.argv.includes('--yes');
const die = (m) => { console.error('deploy-lock: ' + m); process.exit(1); };
const file = new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), d = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
if (!d?.kusd || !d?.usdc) die('no deployment found: run scripts/deploy.mjs first');
if (d.lock) die('this deployment already has a lock contract: ' + d.lock);
if (!process.env.DEPLOYER_KEY) die('set DEPLOYER_KEY in your shell (it is not saved anywhere)');

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
if (Number(await provider.send('eth_chainId', [])) !== CHAIN_ID) die('the RPC is not chain ' + CHAIN_ID);
const sym = async (a) => new ethers.Contract(a, ['function symbol() view returns (string)'], provider).symbol().catch(() => '');
const [k, u] = [await sym(d.kusd), await sym(d.usdc)];
if (!k || !u) die('kUSD or USDC is not a token on this chain');
const wallet = new ethers.Wallet(process.env.DEPLOYER_KEY, provider), bal = await provider.getBalance(wallet.address), nonce = await provider.getTransactionCount(wallet.address);
const at = ethers.getCreateAddress({ from: wallet.address, nonce });
console.log(`chain       ${CHAIN_ID}\ndeployer    ${wallet.address} (${ethers.formatEther(bal)} HYPE)\nlocks       ${k} ${d.kusd}\npays        ${u} ${d.usdc}\nterms       ${LOCK_TIERS.map(([days, bps]) => `${days} days at ${bps / 100}%`).join(', ')}  (permanent)\n\nwill deploy\n  lock      ${at}\n\nTo fund the reward pool afterwards, send ${u} to that address. It cannot be taken back out.\nEvery 1,000 ${u} in the pool covers ${LOCK_TIERS.map(([days, bps]) => `${Math.floor((1000 * 10000 * 365) / (bps * days)).toLocaleString('en-US')} kUSD for ${days}d`).join(', ')}.`);
if (!go) { console.log('\nDry run. Nothing was sent. Re-run with --yes to deploy.'); process.exit(0); }
if (bal < ethers.parseEther('0.005')) die('the deployer needs at least 0.005 HYPE for gas');

const lock = await deployLock(wallet, { kusd: d.kusd, usdc: d.usdc });
if (lock.toLowerCase() !== at.toLowerCase()) console.log('note: deployed at a different address than predicted');
writeFileSync(file, JSON.stringify({ ...d, lock, lockDeployedAt: new Date().toISOString() }, null, 2) + '\n');
console.log(`lock        ${lock}\n\nSaved to deployments/${CHAIN_ID}.json.`);
