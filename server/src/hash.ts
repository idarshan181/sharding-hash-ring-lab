// xxHash32 over the UTF-8 bytes of a string. Returns an unsigned 32-bit integer.

// The five primes from the xxHash32 spec.
const P1 = 0x9e3779b1;
const P2 = 0x85ebca77;
const P3 = 0xc2b2ae3d;
const P4 = 0x27d4eb2f;
const P5 = 0x165667b1;

// `>>> 0` throughout keeps values unsigned 32-bit: JS `+`, `^` and `<<` give floats or signed int32.
const rotl = (x: number, r: number): number => ((x << r) | (x >>> (32 - r))) >>> 0;
// Math.imul is a wrapping 32-bit multiply; plain `*` loses precision above 2^53.
const mul = (a: number, b: number): number => Math.imul(a, b) >>> 0;
const round = (acc: number, input: number): number => mul(rotl((acc + mul(input, P2)) >>> 0, 13), P1);

export function xxh32(str: string, seed = 0): number {
  const b = Buffer.from(str, "utf8");
  const len = b.length;
  let i = 0;
  let h: number;

  if (len >= 16) {
    // Four independent lanes eat 16 bytes per loop; v4 starts at seed - P1 per the spec.
    let v1 = (seed + P1 + P2) >>> 0;
    let v2 = (seed + P2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - P1) >>> 0;
    for (; i + 16 <= len; i += 16) {
      v1 = round(v1, b.readUInt32LE(i));
      v2 = round(v2, b.readUInt32LE(i + 4));
      v3 = round(v3, b.readUInt32LE(i + 8));
      v4 = round(v4, b.readUInt32LE(i + 12));
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
  } else {
    h = (seed + P5) >>> 0; // inputs under 16 bytes skip the lanes and start from seed + P5
  }
  // Mix the length in so inputs that differ only in length hash differently.
  h = (h + len) >>> 0;

  for (; i + 4 <= len; i += 4) h = mul(rotl((h + mul(b.readUInt32LE(i), P3)) >>> 0, 17), P4);
  for (; i < len; i++) h = mul(rotl((h + mul(b[i], P5)) >>> 0, 11), P1);

  // Final avalanche: every input bit affects every output bit, so sequential ids spread out.
  h ^= h >>> 15;
  h = mul(h, P2);
  h ^= h >>> 13;
  h = mul(h, P3);
  h ^= h >>> 16;
  return h >>> 0;
}
