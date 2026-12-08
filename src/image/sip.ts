/**
 * SipHash-2-4: a keyed function of a short message whose 64 bits cannot be told from chance, nor
 * worked out for another message, without the key. What binds a mark to its picture goes through
 * it: the picture's own content is the message, and where the mark then lies is the answer.
 * 64-bit words as two halves, low first.
 */

/** Up to four bytes of the message as one number, the first lowest. */
function word(message: Uint8Array, at: number, bytes: number): number {
  let out = 0;
  for (let k = 0; k < bytes; k++) out |= message[at + k]! << (8 * k);
  return out;
}

export function sip(key: Uint32Array, message: Uint8Array): [low: number, high: number] {
  // The four words of the state, each as its low and its high half, kept as whole numbers of 32 bits.
  let a0 = key[0]! ^ 0x70736575, a1 = key[1]! ^ 0x736f6d65;
  let b0 = key[2]! ^ 0x6e646f6d, b1 = key[3]! ^ 0x646f7261;
  let c0 = key[0]! ^ 0x6e657261, c1 = key[1]! ^ 0x6c796765;
  let d0 = key[2]! ^ 0x79746573, d1 = key[3]! ^ 0x74656462;
  const whole = message.length & ~7, rest = message.length - whole;
  // Every eight bytes of the message, then what is left with the length, each mixed in by two rounds; then four rounds more.
  for (let at = 0; ; at += 8) {
    const last = at > whole;
    let low = 0, high = 0;
    if (at < whole) { low = word(message, at, 4); high = word(message, at + 4, 4); }
    else if (!last) { low = word(message, whole, Math.min(4, rest)); high = (rest > 4 ? word(message, whole + 4, rest - 4) : 0) | ((message.length & 255) << 24); }
    if (last) c0 ^= 0xff;
    else { d0 ^= low; d1 ^= high; }
    for (let rounds = last ? 4 : 2; rounds > 0; rounds--) {
      let sum = (a0 >>> 0) + (b0 >>> 0), t = 0;
      a1 = (a1 + b1 + (sum > 0xffffffff ? 1 : 0)) | 0; a0 = sum | 0;
      t = (b0 << 13) | (b1 >>> 19); b1 = (b1 << 13) | (b0 >>> 19); b0 = t;
      b0 ^= a0; b1 ^= a1;
      t = a0; a0 = a1; a1 = t;
      sum = (c0 >>> 0) + (d0 >>> 0);
      c1 = (c1 + d1 + (sum > 0xffffffff ? 1 : 0)) | 0; c0 = sum | 0;
      t = (d0 << 16) | (d1 >>> 16); d1 = (d1 << 16) | (d0 >>> 16); d0 = t;
      d0 ^= c0; d1 ^= c1;
      sum = (a0 >>> 0) + (d0 >>> 0);
      a1 = (a1 + d1 + (sum > 0xffffffff ? 1 : 0)) | 0; a0 = sum | 0;
      t = (d0 << 21) | (d1 >>> 11); d1 = (d1 << 21) | (d0 >>> 11); d0 = t;
      d0 ^= a0; d1 ^= a1;
      sum = (c0 >>> 0) + (b0 >>> 0);
      c1 = (c1 + b1 + (sum > 0xffffffff ? 1 : 0)) | 0; c0 = sum | 0;
      t = (b0 << 17) | (b1 >>> 15); b1 = (b1 << 17) | (b0 >>> 15); b0 = t;
      b0 ^= c0; b1 ^= c1;
      t = c0; c0 = c1; c1 = t;
    }
    if (last) break;
    a0 ^= low; a1 ^= high;
  }
  return [(a0 ^ b0 ^ c0 ^ d0) >>> 0, (a1 ^ b1 ^ c1 ^ d1) >>> 0];
}
