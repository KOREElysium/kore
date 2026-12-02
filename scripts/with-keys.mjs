// Runs the deploy script with the wallets from the local key file, without printing any private key.
//   node scripts/with-keys.mjs            balances + dry run
//   node scripts/with-keys.mjs --yes      balances + real deployment
//   add --router to deploy only the payroll router against the existing vault and pool
//   add --lock to deploy only the fixed-rate lock contract against the existing kUSD
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const FILE = process.env.KORE_KEYS || path.join(os.homedir(), 'kore-keys.txt'), text = readFileSync(FILE, 'utf8');
const wallet = (name) => { const m = new RegExp(name + '\\s+address:\\s+(0x[0-9a-fA-F]{40})\\s+private key:\\s+(0x[0-9a-fA-F]{64})').exec(text); if (!m) throw new Error(name + ' not found in the key file'); return { address: m[1], key: m[2] }; };
const deployer = wallet('DEPLOYER'), toll = wallet('TOLL'), relayer = wallet('RELAYER');
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz');
for (const [n, w] of [['deployer', deployer], ['toll', toll], ['relayer', relayer]]) console.log(n.padEnd(9), w.address, ethers.formatEther(await provider.getBalance(w.address)), 'HYPE · nonce', await provider.getTransactionCount(w.address));
console.log('');
const args = process.argv.slice(2), script = args.includes('--inbox') || args.includes('--inbox-hype') ? 'scripts/deploy-inbox.mjs' : args.includes('--lock') ? 'scripts/deploy-lock.mjs' : args.includes('--v2') ? 'scripts/deploy-v2.mjs' : args.includes('--router') ? 'scripts/deploy-router.mjs' : 'scripts/deploy.mjs';
const r = spawnSync(process.execPath, [script, ...args.filter((x) => x !== '--router' && x !== '--v2' && x !== '--lock' && x !== '--inbox' && x !== '--inbox-hype').concat(args.includes('--inbox-hype') ? ['--hype'] : []).filter((x) => x)], { env: { ...process.env, SINK: toll.address, DEPLOYER_KEY: deployer.key }, stdio: 'inherit' });
process.exit(r.status ?? 1);
