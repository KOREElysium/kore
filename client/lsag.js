// Linkable ring signatures (LSAG) over alt_bn128 G1, matching KorePool.sol.
// Pure BigInt, no dependencies: the caller passes a `hash5(m, lx, ly, rx, ry)` function
// that returns keccak256(abi.encode(bytes32, uint256 x4)) as a BigInt.
export const P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
export const N = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const G = [1n, 2n];
const mod = (a, m = P) => ((a % m) + m) % m;

function inv(a, m = P) {
  let [r0, r1, t0, t1] = [mod(a, m), m, 1n, 0n];
  while (r1) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [t0, t1] = [t1, t0 - q * t1]; }
  if (r0 !== 1n) throw new Error('not invertible');
  return mod(t0, m);
}

// Jacobian coordinates keep scalar multiplication to a single inversion.
const toJ = (p) => (p ? [p[0], p[1], 1n] : [0n, 1n, 0n]);
function fromJ([x, y, z]) { if (!z) return null; const zi = inv(z), z2 = mod(zi * zi); return [mod(x * z2), mod(y * z2 * zi)]; }
function dblJ([x, y, z]) {
  if (!z || !y) return [0n, 1n, 0n];
  const a = mod(x * x), b = mod(y * y), c = mod(b * b), d = mod(2n * (mod((x + b) * (x + b)) - a - c)), e = mod(3n * a), f = mod(e * e);
  const x3 = mod(f - 2n * d);
  return [x3, mod(e * (d - x3) - 8n * c), mod(2n * y * z)];
}
function addJ(p, q) {
  if (!p[2]) return q; if (!q[2]) return p;
  const z1 = mod(p[2] * p[2]), z2 = mod(q[2] * q[2]), u1 = mod(p[0] * z2), u2 = mod(q[0] * z1), s1 = mod(p[1] * z2 * q[2]), s2 = mod(q[1] * z1 * p[2]);
  if (u1 === u2) return s1 === s2 ? dblJ(p) : [0n, 1n, 0n];
  const h = mod(u2 - u1), r = mod(s2 - s1), h2 = mod(h * h), h3 = mod(h2 * h), v = mod(u1 * h2), x3 = mod(r * r - h3 - 2n * v);
  return [x3, mod(r * (v - x3) - s1 * h3), mod(h * p[2] * q[2])];
}
function mulJ(p, k) { k = mod(k, N); let r = [0n, 1n, 0n], a = toJ(p); while (k) { if (k & 1n) r = addJ(r, a); a = dblJ(a); k >>= 1n; } return r; }

export const mul = (p, k) => fromJ(mulJ(p, k));
export const add = (p, q) => fromJ(addJ(toJ(p), toJ(q)));
/** s*A + c*B in one inversion */
export const lin = (a, s, b, c) => fromJ(addJ(mulJ(a, s), mulJ(b, c)));
export const onCurve = (p) => !!p && p[0] < P && p[1] < P && mod(p[1] * p[1]) === mod(p[0] * p[0] * p[0] + 3n);

export function randScalar() {
  for (;;) { const b = crypto.getRandomValues(new Uint8Array(32)); let x = 0n; for (const v of b) x = (x << 8n) | BigInt(v); x %= N; if (x > 1n) return x; }
}
export const pubOf = (x) => mul(G, x);
export const imageOf = (x, h) => mul(h, x);

/**
 * Sign message `m` (BigInt, the bytes32 message hash) with secret `x` hidden among `ring`.
 * `ring` is an array of [x, y] points; `h` is the ring's base point from the contract.
 * Returns { c0, s: BigInt[], image: [x, y] }.
 */
export function sign({ m, x, ring, h, hash5 }) {
  const n = ring.length, me = pubOf(x), j = ring.findIndex((p) => p[0] === me[0] && p[1] === me[1]);
  if (j < 0) throw new Error('your key is not in this ring');
  const image = imageOf(x, h), c = new Array(n), s = new Array(n), u = randScalar();
  const hs = (l, r) => { const v = hash5(m, l[0], l[1], r[0], r[1]) % N; if (!v) throw new Error('zero challenge, retry'); return v; };
  c[(j + 1) % n] = hs(mul(G, u), mul(h, u));
  for (let t = 1; t < n; t++) {
    const i = (j + t) % n; s[i] = randScalar();
    c[(i + 1) % n] = hs(lin(G, s[i], ring[i], c[i]), lin(h, s[i], image, c[i]));
  }
  s[j] = mod(u - c[j] * x, N);
  return { c0: c[0], s, image };
}

/** Same check the contract runs. */
export function verify({ m, ring, h, c0, s, image, hash5 }) {
  if (!onCurve(image) || c0 <= 0n || c0 >= N || s.length !== ring.length) return false;
  let c = c0;
  for (let i = 0; i < ring.length; i++) c = hash5(m, ...lin(G, s[i], ring[i], c), ...lin(h, s[i], image, c)) % N;
  return c === c0;
}

// ---- notes: the secret key of one sealed deposit, as text -----------------------------
const NOTE = /^kore-note-([0-9a-f]{64})$/;
export const encodeNote = (x) => 'kore-note-' + x.toString(16).padStart(64, '0');
export function decodeNote(t) { const m = NOTE.exec(String(t || '').trim().toLowerCase()); if (!m) throw new Error('that is not a KORE note'); const x = BigInt('0x' + m[1]); if (x <= 1n || x >= N) throw new Error('that is not a KORE note'); return x; }
