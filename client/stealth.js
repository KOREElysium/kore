// KORE addresses: one reusable public key, a fresh one-time key for every payment.
//
//   owner     secret s, address S = s·G
//   sender    random r, publishes R = r·G, shared point = r·S
//             note i is sealed under  P_i = S + h(shared, i)·G
//   owner     shared point = s·R, so the secret of note i is  s + h(shared, i)
//
// Only the owner can compute s·R, so only the owner can recognise P_i or spend it. Two payments
// to the same address use different r, so their keys share nothing an observer can see.
import * as L from './lsag.js';

const RE = /^kore([23])([0-9a-f]{64})$/;
const pow = (b, e, m) => { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };

/** The text form of an address: "kore", the parity of y, then x in hex. 69 characters. */
export const encodeAddr = (S) => 'kore' + (S[1] & 1n ? '3' : '2') + S[0].toString(16).padStart(64, '0');
export const isAddr = (t) => RE.test(String(t || '').trim().toLowerCase());
export function decodeAddr(t) {
  const m = RE.exec(String(t || '').trim().toLowerCase()); if (!m) throw new Error('that is not a KORE address');
  const x = BigInt('0x' + m[2]); if (x >= L.P) throw new Error('that is not a KORE address');
  const yy = (x * x * x + 3n) % L.P; let y = pow(yy, (L.P + 1n) / 4n, L.P); // P is 3 mod 4
  if ((y * y) % L.P !== yy) throw new Error('that is not a KORE address');
  if ((y & 1n) !== (m[1] === '3' ? 1n : 0n)) y = L.P - y;
  return [x, y];
}

/** hs(point, i) -> scalar. Pass ethers so the browser and Node hash the same way. */
export const makeHs = (E) => { const c = E.AbiCoder.defaultAbiCoder(); return (p, i) => { const h = BigInt(E.keccak256(c.encode(['string', 'uint256', 'uint256', 'uint256'], ['kore-address-v1', p[0], p[1], i]))) % L.N; return h === 0n ? 1n : h; }; };

/** The owner's secret from a wallet signature over ADDRESS_MESSAGE. */
export const ADDRESS_MESSAGE = (site) => 'KORE address v1\n\nSign to open your private KORE address on ' + site + '.\nThis costs nothing and sends no transaction.\n\nOnly sign this on the KORE site: whoever holds this signature can claim payments sent to your address.';
export const secretFromSig = (E, sig) => { const s = BigInt(E.keccak256(sig)) % L.N; return s < 2n ? 2n : s; };

/** Sender: the random point to publish and the one-time key of each of `count` notes. */
export function derive(hs, S, count, r = L.randScalar()) {
  if (!L.onCurve(S)) throw new Error('that is not a KORE address');
  const R = L.pubOf(r), shared = L.mul(S, r), keys = [];
  for (let i = 0; i < count; i++) keys.push(L.add(S, L.pubOf(hs(shared, i))));
  return { R, keys };
}

/** Owner: is this payment mine? Returns the note secrets if so, null otherwise. */
export function scan(hs, s, pay) {
  const R = [BigInt(pay.rx), BigInt(pay.ry)]; if (!L.onCurve(R)) return null;
  const S = L.pubOf(s), shared = L.mul(R, s), x0 = (s + hs(shared, 0)) % L.N;
  if (L.pubOf(x0)[0] !== BigInt(pay.px0)) return null;
  const out = [x0]; for (let i = 1; i < Number(pay.notes); i++) out.push((s + hs(shared, i)) % L.N);
  return out;
}

/** Split an amount (in whole lots) into the fewest pool denominations, largest first. */
export function split(amount, denoms) {
  const ds = [...denoms].map(BigInt).sort((a, b) => (a < b ? 1 : -1)), out = []; let left = BigInt(amount);
  for (const d of ds) while (left >= d) { out.push(d); left -= d; }
  return left === 0n ? out : null;
}
