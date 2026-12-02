// Local development: an anvil chain, a mock USDC, the real contracts, a funded relayer and the site.
// Nothing here touches Elysium.
import { ethers } from 'ethers';
import { readFileSync } from 'node:fs';
import { deployAll, startAnvil, DENOMS, HYPE_DENOMS } from '../scripts/lib.mjs';
import { VAULT_ABI, POOL_ABI, ERC20_ABI, WHYPE_ABI } from '../client/abi.js';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const L = await import('../client/lsag.js');

const PORT = process.env.PORT || '8350', RPC_PORT = +(process.env.RPC_PORT || 8351), CHAIN = 31337, U = 1_000_000n;
const anvil = await startAnvil(RPC_PORT, CHAIN);
process.on('exit', anvil.stop); process.on('SIGINT', () => process.exit()); process.on('SIGTERM', () => process.exit());
const provider = new ethers.JsonRpcProvider(anvil.url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
const [deployer, alice, sinkS] = await Promise.all([0, 1, 2].map((i) => provider.getSigner(i)));
const PERIOD = +(process.env.PERIOD || 60);
// a stand-in $KORE for the local chain: an 18-decimal token minted by depositing test ETH
const koreArt = JSON.parse(readFileSync(new URL('../contracts/out/MockWHYPE.sol/MockWHYPE.json', import.meta.url), 'utf8'));
const koreC = await new ethers.ContractFactory(koreArt.abi, koreArt.bytecode.object, deployer).deploy(); await koreC.waitForDeployment(); const KORE = await koreC.getAddress();
await (await koreC.connect(alice).deposit({ value: 2500n * 10n ** 18n })).wait();
const d = await deployAll(deployer, { usdc: null, whype: null, kore: KORE, period: PERIOD, log: (m) => console.log('[dev]', m) });
const send = async (p) => (await p).wait(), me = await alice.getAddress();
const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], alice), vault = new ethers.Contract(d.vault, VAULT_ABI, alice), pool = new ethers.Contract(d.pool, POOL_ABI, alice), kusd = new ethers.Contract(d.kusd, ERC20_ABI, alice);
await send(usdc.mint(me, 500_000n * U)); await send(usdc.approve(d.vault, ethers.MaxUint256)); await send(vault.mint(84_250n * U, me)); await send(kusd.approve(d.pool, ethers.MaxUint256));
for (const [denom, count] of [[DENOMS[0], 7], [DENOMS[1], 21], [DENOMS[2], 11], [DENOMS[3], 2]]) for (let i = 0; i < count; i++) { const p = L.pubOf(L.randScalar()); await send(pool.deposit(denom, p[0], p[1])); }
await send(vault.redeem(1_500n * U, me));
const whype = new ethers.Contract(d.whype, [...ERC20_ABI, ...WHYPE_ABI], alice), hypePool = new ethers.Contract(d.hypePool, POOL_ABI, alice);
await send(whype.deposit({ value: 400n * 10n ** 18n })); await send(whype.approve(d.hypePool, ethers.MaxUint256));
for (const [denom, count] of [[HYPE_DENOMS[0], 5], [HYPE_DENOMS[1], 9], [HYPE_DENOMS[2], 3]]) for (let i = 0; i < count; i++) { const p = L.pubOf(L.randScalar()); await send(hypePool.deposit(denom, p[0], p[1])); }
// anvil only mines when a transaction arrives; a block every 2 seconds keeps batch time moving
await provider.send('evm_setIntervalMining', [2]);
const relayer = ethers.Wallet.createRandom(); await send(deployer.sendTransaction({ to: relayer.address, value: ethers.parseEther('5') }));
console.log(`[dev] chain ${anvil.url} · test account ${me} holds USDC and kUSD`);
process.env.PORT = PORT; process.env.CHAIN_ID = String(CHAIN); process.env.RPC_URL = anvil.url; process.env.VAULT_ADDR = d.vault; process.env.POOL_ADDR = d.pool; process.env.HYPE_POOL_ADDR = d.hypePool; process.env.DARK_ADDR = d.dark; process.env.ROUTER_ADDR = d.router; process.env.STAKING_ADDR = d.staking; process.env.LOCK_ADDR = d.lock; process.env.INBOX_ADDR = d.inbox; process.env.INBOX_HYPE_ADDR = d.inboxHype; process.env.KORE_MINT = KORE; process.env.KEEPER_MS = '3000'; process.env.RELAYER_KEY = relayer.privateKey; process.env.EXPLORER = 'http://localhost:' + PORT + '/explorer';
await import('../server/index.js');
