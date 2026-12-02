// Shared by the deploy script, the dev runner and the tests.
import { readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

// fixed-rate lock tiers: [days, yearly rate in basis points]
export const LOCK_TIERS = [[30, 700], [90, 1500], [180, 2300], [360, 3100]];
export const DENOMS = [10n, 100n, 1_000n, 10_000n].map((d) => d * 1_000_000n);
const art = (n) => {
  const p = new URL(`../contracts/out/${n}.sol/${n}.json`, import.meta.url);
  if (!existsSync(p)) throw new Error(`contracts are not built: run "npm run build" first (${n})`);
  return JSON.parse(readFileSync(p, 'utf8'));
};

export const HYPE_DENOMS = [1n, 10n, 100n, 1_000n].map((d) => d * 10n ** 17n); // 0.1, 1, 10, 100 HYPE
/** Deploys the vault (which creates kUSD), the kUSD pool, the HYPE pool and the dark pool. Pass `usdc: null` / `whype: null` to deploy mocks on a local chain. */
/** Pass `kore` (the $KORE token) to deploy KoreStaking and make it the toll address of every contract; then `sink` is ignored. */
export async function deployAll(signer, { usdc, whype, sink, kore, denoms = DENOMS, hypeDenoms = HYPE_DENOMS, period = 300, log = () => {} }) {
  const d = async (n, args) => {
    const a = art(n), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(...args);
    await c.waitForDeployment(); log(`${n} deployed at ${await c.getAddress()}`); return c;
  };
  let staking = null; if (kore) { staking = await d('KoreStaking', [kore]); sink = await staking.getAddress(); }
  if (!usdc) usdc = await (await d('MockUSDC', [])).getAddress();
  const vault = await d('KoreVault', [usdc, sink]);
  const kusd = await vault.kusd();
  const pool = await d('KorePool', [kusd, sink, denoms]);
  if (!whype) whype = await (await d('MockWHYPE', [])).getAddress();
  const hypePool = await d('KorePool', [whype, sink, hypeDenoms]);
  const dark = await d('KoreDark', [await pool.getAddress(), await hypePool.getAddress(), kusd, whype, sink, period]);
  const router = await d('KoreRouter', [await vault.getAddress(), await pool.getAddress()]);
  if (staking) { await (await staking.init([usdc, kusd, whype])).wait(); log('KoreStaking reward tokens set: USDC, kUSD, wrapped HYPE'); }
  const inbox = await d('KoreInbox', [await vault.getAddress(), await pool.getAddress()]);
  const inboxHype = await d('KoreInboxHype', [await hypePool.getAddress()]);
  const lock = await d('KoreLock', [kusd, usdc, LOCK_TIERS.map(([days]) => days * 86400), LOCK_TIERS.map(([, bps]) => bps)]);
  return { usdc, whype, sink, lock: await lock.getAddress(), inbox: await inbox.getAddress(), inboxHype: await inboxHype.getAddress(), ...(staking ? { staking: sink, kore } : {}), vault: await vault.getAddress(), kusd, pool: await pool.getAddress(), hypePool: await hypePool.getAddress(), dark: await dark.getAddress(), router: await router.getAddress(), period };
}

/** Deploys only the fixed-rate lock, against a kUSD and USDC that already exist. */
export async function deployLock(signer, { kusd, usdc, tiers = LOCK_TIERS, log = () => {} }) {
  const a = art('KoreLock'), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(kusd, usdc, tiers.map(([days]) => days * 86400), tiers.map(([, bps]) => bps));
  await c.waitForDeployment(); log(`KoreLock deployed at ${await c.getAddress()}`); return await c.getAddress();
}

/** Deploys only the inbox (reusable private addresses), against a vault and kUSD pool that already exist. */
export async function deployInbox(signer, { vault, pool, log = () => {} }) {
  const a = art('KoreInbox'), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(vault, pool);
  await c.waitForDeployment(); log(`KoreInbox deployed at ${await c.getAddress()}`); return await c.getAddress();
}

/** Deploys only the HYPE inbox, against a HYPE pool that already exists. */
export async function deployInboxHype(signer, { hypePool, log = () => {} }) {
  const a = art('KoreInboxHype'), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(hypePool);
  await c.waitForDeployment(); log(`KoreInboxHype deployed at ${await c.getAddress()}`); return await c.getAddress();
}

/** Deploys only the router, against a vault and kUSD pool that already exist. */
export async function deployRouter(signer, { vault, pool, log = () => {} }) {
  const a = art('KoreRouter'), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(vault, pool);
  await c.waitForDeployment(); log(`KoreRouter deployed at ${await c.getAddress()}`); return await c.getAddress();
}

/** Starts a local anvil chain and resolves once it answers. */
export async function startAnvil(port, chainId = 31337) {
  // Foundry installs to ~/.foundry/bin, which is not always on PATH for GUI-launched processes.
  const local = path.join(os.homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  const proc = spawn(existsSync(local) ? local : 'anvil', ['--port', String(port), '--chain-id', String(chainId), '--silent'], { stdio: 'ignore' });
  proc.on('error', () => {});
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if ((await r.json()).result) return { proc, url, stop: () => { try { proc.kill(); } catch {} } };
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('anvil did not start: is Foundry installed?');
}

const coder = ethers.AbiCoder.defaultAbiCoder();
/** keccak256(abi.encode(bytes32 m, uint256 x4)) as BigInt: the challenge hash KorePool uses. */
export const hash5 = (m, a, b, c, d) => BigInt(ethers.keccak256(coder.encode(['bytes32', 'uint256', 'uint256', 'uint256', 'uint256'], [ethers.toBeHex(m, 32), a, b, c, d])));
