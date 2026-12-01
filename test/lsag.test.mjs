// Unit checks for the ring-signature library (no chain needed).
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import * as L from '../client/lsag.js';
import { hash5 } from '../scripts/lib.mjs';

let n = 0, bad = 0;
const ok = (c, t) => { n++; if (!c) { bad++; console.log('  FAIL ' + t); } else console.log('  ok   ' + t); };

ok(L.onCurve(L.G), 'generator is on the curve');
ok(L.mul(L.G, L.N) === null, 'order * G is the point at infinity');
const two = L.add(L.G, L.G);
ok(two[0] === 1368015179489954701390400359078579693043519447331113978918064868415326638035n && two[1] === 9918110051302171585080402603319702774565515993150576347155970296011118125764n, '2G matches the known alt_bn128 value');
ok(L.mul(L.G, 7n)[0] === L.add(L.mul(L.G, 3n), L.mul(L.G, 4n))[0], '7G = 3G + 4G');
ok(String(L.lin(L.G, 5n, two, 9n)) === String(L.mul(L.G, 23n)), 'lin(G,5,2G,9) = 23G');

const h = L.mul(L.G, 123456789n), keys = Array.from({ length: 16 }, () => L.randScalar()), ring = keys.map(L.pubOf), m = 0xabcdefn;
for (const j of [0, 7, 15]) {
  const sig = L.sign({ m, x: keys[j], ring, h, hash5 });
  ok(L.verify({ m, ring, h, hash5, ...sig }), `signature by ring member ${j} verifies`);
  ok(!L.verify({ m: m + 1n, ring, h, hash5, ...sig }), `  and fails for another message`);
}
const a = L.sign({ m, x: keys[3], ring, h, hash5 }), b = L.sign({ m: 99n, x: keys[3], ring, h, hash5 }), c = L.sign({ m, x: keys[4], ring, h, hash5 });
ok(String(a.image) === String(b.image), 'one key always gives the same key image');
ok(String(a.image) !== String(c.image), 'different keys give different key images');
ok(a.c0 !== L.sign({ m, x: keys[3], ring, h, hash5 }).c0, 'signatures are randomised');
ok(!L.verify({ m, ring, h, hash5, ...a, s: a.s.map((v, i) => (i === 5 ? (v + 1n) % L.N : v)) }), 'a tampered response fails');
ok(!L.verify({ m, ring, h, hash5, ...a, image: c.image }), 'a swapped key image fails');
let threw = false; try { L.sign({ m, x: L.randScalar(), ring, h, hash5 }); } catch { threw = true; }
ok(threw, 'a key outside the ring cannot sign');
const sub = L.sign({ m, x: keys[2], ring: ring.slice(0, 5), h, hash5 });
ok(L.verify({ m, ring: ring.slice(0, 5), h, hash5, ...sub }) && !L.verify({ m, ring: ring.slice(0, 6), h, hash5, ...sub, s: [...sub.s, 1n] }), 'a signature is bound to its ring prefix');
const x = L.randScalar(); ok(L.decodeNote(L.encodeNote(x)) === x, 'note text round-trips');
threw = false; try { L.decodeNote('kore-note-zz'); } catch { threw = true; } ok(threw, 'malformed notes are rejected');

console.log(`\nlsag: ${n - bad}/${n} passed`);
process.exit(bad ? 1 : 0);
