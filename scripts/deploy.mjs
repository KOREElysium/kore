// Deploys KoreVault (which creates kUSD), the kUSD pool, the HYPE pool and the dark pool.
//
//   SINK=0x...  DEPLOYER_KEY=0x...  node scripts/deploy.mjs          dry run: prints the plan, sends nothing
//   SINK=0x...  DEPLOYER_KEY=0x...  node scripts/deploy.mjs --yes    sends the four deployment transactions
//
// SINK is the toll address. It is written into every contract and can never be changed.
// The deployer key is read from the environment and is never printed or stored. After
// deployment the deployer has no power over any of the contracts.
import { writeFileSync, mkdirSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployAll, DENOMS, HYPE_DENOMS } from './lib.mjs';

const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', CHAIN_ID = +(process.env.CHAIN_ID || 99901);
const USDC = process.env.USDC_ADDR || '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', WHYPE = process.env.WHYPE_ADDR || '0xba876237b0f021a6c6d852d6c26e107997cc5e81';
const PERIOD = +(process.env.PERIOD || 300), SINK = process.env.SINK || '', go = process.argv.includes('--yes');
const die = (m) => { console.error('deploy: ' + m); process.exit(1); };
if (!ethers.isAddress(SINK)) die('set SINK to the toll address (0x…)');
if (!process.env.DEPLOYER_KEY) die('set DEPLOYER_KEY in your shell (it is not saved anywhere)');

const provider = new ethers.JsonRpcProvider(RPC_URL), net = await provider.getNetwork();
if (Number(net.chainId) !== CHAIN_ID) die(`RPC is chain ${net.chainId}, expected ${CHAIN_ID}`);
const wallet = new ethers.Wallet(process.env.DEPLOYER_KEY, provider), bal = await provider.getBalance(wallet.address);
const meta = (a) => { const c = new ethers.Contract(a, ['function symbol() view returns (string)', 'function decimals() view returns (uint8)'], provider); return Promise.all([c.symbol(), c.decimals()]); };
const [sym, dec] = await meta(USDC).catch(() => die('USDC_ADDR is not a token on this chain'));
if (Number(dec) !== 6) die(`USDC has ${dec} decimals; kUSD assumes 6`);
const [hsym, hdec] = await meta(WHYPE).catch(() => die('WHYPE_ADDR is not a token on this chain'));
if (Number(hdec) !== 18) die(`wrapped HYPE has ${hdec} decimals; the HYPE pool assumes 18`);
if ((await provider.getCode(SINK)) === '0x' && (await provider.getTransactionCount(SINK)) === 0) console.log('note: the toll address has never sent a transaction. Check it is one you control.');

console.log(`chain      ${CHAIN_ID}\ndeployer   ${wallet.address} (${ethers.formatEther(bal)} HYPE)\ncollateral ${sym} ${USDC}\ntoll addr  ${SINK}\nkUSD lots  ${DENOMS.map((d) => Number(d) / 1e6).join(', ')}\nHYPE token ${hsym} ${WHYPE}\nHYPE lots  ${HYPE_DENOMS.map((d) => Number(d) / 1e18).join(', ')}\ndark pool  one batch every ${PERIOD} seconds`);
if (!go) { console.log('\nDry run. Nothing was sent. Re-run with --yes to deploy.'); process.exit(0); }
if (bal === 0n) die('the deployer has no HYPE for gas');

const d = await deployAll(wallet, { usdc: USDC, whype: WHYPE, sink: SINK, period: PERIOD, log: (m) => console.log(m) });
mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
writeFileSync(new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), JSON.stringify({ chainId: CHAIN_ID, ...d, deployedAt: new Date().toISOString() }, null, 2) + '\n');
console.log(`\nSaved deployments/${CHAIN_ID}.json. The server reads it on start, or set:\nVAULT_ADDR=${d.vault}\nPOOL_ADDR=${d.pool}\nHYPE_POOL_ADDR=${d.hypePool}\nDARK_ADDR=${d.dark}`);
