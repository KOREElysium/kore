// Deploys the whole protocol again with KoreStaking as the toll address, so every toll is sent to
// $KORE stakers by the contracts themselves. Only possible while the first deployment is empty:
// the script refuses to run if the current vault holds any USDC or any kUSD exists.
//
//   DEPLOYER_KEY=0x...  node scripts/deploy-v2.mjs          dry run: prints the plan, sends nothing
//   DEPLOYER_KEY=0x...  node scripts/deploy-v2.mjs --yes    sends the deployments
//
// The deployer's only power afterwards was naming the staking contract's reward tokens, which the
// script does once and which cannot be done again.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployAll, DENOMS, HYPE_DENOMS } from './lib.mjs';

const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', CHAIN_ID = +(process.env.CHAIN_ID || 99901), go = process.argv.includes('--yes');
const KORE = process.env.KORE_MINT || '0xbb91a61e741ffc1c34fc89cda423df4803064a48', PERIOD = +(process.env.PERIOD || 300);
const die = (m) => { console.error('deploy-v2: ' + m); process.exit(1); };
const file = new URL(`../deployments/${CHAIN_ID}.json`, import.meta.url), old = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
if (!old) die('no existing deployment to replace: use scripts/deploy.mjs');
if (old.staking) die('this deployment already has staking: ' + old.staking);
if (!process.env.DEPLOYER_KEY) die('set DEPLOYER_KEY in your shell (it is not saved anywhere)');

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
if (Number(await provider.send('eth_chainId', [])) !== CHAIN_ID) die('the RPC is not chain ' + CHAIN_ID);
const erc = (a) => new ethers.Contract(a, ['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)'], provider);
const [vaultUsdc, supply, poolKusd, poolHype, koreSym, koreDec] = [await erc(old.usdc).balanceOf(old.vault), await erc(old.kusd).totalSupply(), await erc(old.kusd).balanceOf(old.pool), await erc(old.whype).balanceOf(old.hypePool), await erc(KORE).symbol().catch(() => ''), await erc(KORE).decimals().catch(() => 0)];
if (vaultUsdc > 0n || supply > 0n || poolKusd > 0n || poolHype > 0n) die(`the current deployment is in use (vault ${vaultUsdc} USDC, ${supply} kUSD, pool ${poolKusd}, HYPE pool ${poolHype}). It cannot be replaced.`);
if (!koreSym || Number(koreDec) !== 18) die('KORE_MINT is not an 18-decimal token on this chain');
const wallet = new ethers.Wallet(process.env.DEPLOYER_KEY, provider), bal = await provider.getBalance(wallet.address), nonce = await provider.getTransactionCount(wallet.address), at = (i) => ethers.getCreateAddress({ from: wallet.address, nonce: nonce + i });
console.log(`chain       ${CHAIN_ID}\ndeployer    ${wallet.address} (${ethers.formatEther(bal)} HYPE)\nold vault   ${old.vault}  (empty: verified)\n$KORE       ${koreSym} ${KORE}\ncollateral  USDC ${old.usdc}\nHYPE token  ${old.whype}\nkUSD lots   ${DENOMS.map((d) => Number(d) / 1e6).join(', ')}\nHYPE lots   ${HYPE_DENOMS.map((d) => Number(d) / 1e18).join(', ')}\ndark pool   one batch every ${PERIOD} seconds\n\nwill deploy\n  staking   ${at(0)}   <- toll address of everything below\n  vault     ${at(1)}\n  kUSD pool ${at(2)}\n  HYPE pool ${at(3)}\n  dark pool ${at(4)}\n  router    ${at(5)}\nthen set the staking reward tokens (USDC, kUSD, wrapped HYPE), once.`);
if (!go) { console.log('\nDry run. Nothing was sent. Re-run with --yes to deploy.'); process.exit(0); }
if (bal < ethers.parseEther('0.02')) die('the deployer needs at least 0.02 HYPE for gas');

const d = await deployAll(wallet, { usdc: old.usdc, whype: old.whype, kore: KORE, period: PERIOD, log: (m) => console.log(m) });
writeFileSync(new URL(`../deployments/${CHAIN_ID}.v1.json`, import.meta.url), JSON.stringify(old, null, 2) + '\n');
writeFileSync(file, JSON.stringify({ chainId: CHAIN_ID, ...d, deployedAt: new Date().toISOString(), replaces: old.vault }, null, 2) + '\n');
console.log(`\nSaved deployments/${CHAIN_ID}.json (the first deployment is kept as ${CHAIN_ID}.v1.json).`);
