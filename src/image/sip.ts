/**
 * SipHash-2-4: a keyed function of a short message whose 64 bits cannot be told from chance, nor
 * worked out for another message, without the key. What binds a mark to its picture goes through
 * it: the picture's own content is the message, and where the mark then lies is the answer.
 * 64-bit words as two halves, low first.
 */
export function sip(key: Uint32Array, message: Uint8Array): [low: number, high: number] {
  const v = new Uint32Array(8);
  v[0] = key[0]! ^ 0x70736575; v[1] = key[1]! ^ 0x736f6d65;
  v[2] = key[2]! ^ 0x6e646f6d; v[3] = key[3]! ^ 0x646f7261;
  v[4] = key[0]! ^ 0x6e657261; v[5] = key[1]! ^ 0x6c796765;
  v[6] = key[2]! ^ 0x79746573; v[7] = key[3]! ^ 0x74656462;
  const add = (a: number, b: number): void => {
    const low = (v[a]! + v[b]!) >>> 0;
    v[a + 1] = v[a + 1]! + v[b + 1]! + (low < v[a]! ? 1 : 0);
    v[a] = low;
  };
  const turn = (a: number, by: number): void => {
    const low = v[a]!, high = v[a + 1]!;
    if (by === 32) { v[a] = high; v[a + 1] = low; return; }
    v[a] = (low << by) | (high >>> (32 - by));
    v[a + 1] = (high << by) | (low >>> (32 - by));
  };
  const mixIn = (a: number, b: number): void => { v[a] = v[a]! ^ v[b]!; v[a + 1] = v[a + 1]! ^ v[b + 1]!; };
  const round = (): void => {
    add(0, 2); turn(2, 13); mixIn(2, 0); turn(0, 32);
    add(4, 6); turn(6, 16); mixIn(6, 4);
    add(0, 6); turn(6, 21); mixIn(6, 0);
    add(4, 2); turn(2, 17); mixIn(2, 4); turn(4, 32);
  };
  const take = (low: number, high: number): void => {
    v[6] = v[6]! ^ low; v[7] = v[7]! ^ high;
    round(); round();
    v[0] = v[0]! ^ low; v[1] = v[1]! ^ high;
  };
  const whole = message.length & ~7;
  const word = (at: number, bytes: number): number => {
    let out = 0;
    for (let k = 0; k < bytes; k++) out |= message[at + k]! << (8 * k);
    return out >>> 0;
  };
  for (let at = 0; at < whole; at += 8) take(word(at, 4), word(at + 4, 4));
  const rest = message.length - whole;
  take(word(whole, Math.min(4, rest)), (rest > 4 ? word(whole + 4, rest - 4) : 0) | ((message.length & 255) << 24));
  v[4] = v[4]! ^ 0xff;
  round(); round(); round(); round();
  return [(v[0]! ^ v[2]! ^ v[4]! ^ v[6]!) >>> 0, (v[1]! ^ v[3]! ^ v[5]! ^ v[7]!) >>> 0];
}
