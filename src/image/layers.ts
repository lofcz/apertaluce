/**
 * Layers, read together.
 *
 * A picture can carry several marks of different kinds, each strong where another is weak. Their
 * readings are not judged one by one and the rest thrown away: each is turned into its surprise
 * (minus the log of the chance that an unmarked picture reads that high), and the surprises are
 * added up. Fisher's rule for independent readings: with k of them, twice the sum is chi-square
 * with 2k degrees of freedom when nothing is there. Readings that are each a little unusual are
 * together very unusual. A copy is found when one layer passes its own cut or when all together
 * pass.
 */

/** The chance every cut in here is meant to be passed at by an unmarked picture: about two in a million. */
export const ALPHA = 2e-6;
const LN_ALPHA = -Math.log(ALPHA);

export interface LayerReading {
  name: string;
  /** Passed its own cut. */
  detected: boolean;
  score: number;
  cut: number;
  /** Minus the log of the chance of this score or more on an unmarked picture. */
  surprise: number;
  /** A copy this reading finds is this picture and not another carrying its change. */
  bound: boolean;
}

/**
 * Surprise of a score whose unmarked values have their median `below` under the cut and fall
 * off about exponentially above it: ln 2 at the median, the cut's own at the cut.
 */
export function exponentialSurprise(score: number, cut: number, below: number): number {
  const above = score - (cut - below);
  return above <= 0 ? 0 : Math.LN2 + ((LN_ALPHA - Math.LN2) * above) / below;
}

/**
 * Surprise of a score that is the highest of `looks` readings, each of which passes z with
 * chance exp(-z² / 2) on an unmarked picture (the length of a sum of unit vectors of chance
 * directions, in its own standard deviations): no more than looks × exp(-z² / 2) pass, whatever
 * the looks have to do with one another.
 */
export function looksSurprise(score: number, looks: number): number {
  return Math.max(0, (score * score) / 2 - Math.log(looks));
}

/** Upper tail of the normal curve. */
function tail(z: number): number {
  const t = 1 / (1 + 0.2316419 * z);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return Math.exp(-0.5 * z * z) * 0.3989422804 * poly;
}

/** The chance that k independent surprises add up to this much or more. */
function chanceOfSum(sum: number, k: number): number {
  let term = 1;
  let series = 1;
  for (let i = 1; i < k; i++) {
    term *= sum / i;
    series += term;
  }
  return Math.min(1, Math.exp(-sum) * series);
}

/** A chance as the unit-normal score that has it. */
function asScore(chance: number): number {
  if (chance >= 0.5) return 0;
  let z = Math.sqrt(-2 * Math.log(chance));
  for (let i = 0; i < 8; i++) z -= (tail(z) - chance) / (-Math.exp(-0.5 * z * z) * 0.3989422804);
  return z;
}

/** The cut of the readings taken together, as a unit-normal score. */
export const TOGETHER_CUT = asScore(ALPHA);

export interface Verdict {
  detected: boolean;
  bound: boolean;
  /** The least likely of: every reading alone, all together; as a unit-normal score. */
  score: number;
  cut: number;
  /** Found by the readings together and by none alone. */
  together: boolean;
}

export function readTogether(readings: LayerReading[]): Verdict {
  let sum = 0;
  let least = 1;
  let alone = false;
  let bound = false;
  for (const reading of readings) {
    sum += reading.surprise;
    least = Math.min(least, Math.exp(-reading.surprise));
    if (reading.detected) alone = true;
    if (reading.detected && reading.bound) bound = true;
  }
  const chance = chanceOfSum(sum, readings.length);
  const passed = chance < ALPHA;
  return { detected: alone || passed, bound, score: asScore(Math.min(chance, least)), cut: TOGETHER_CUT, together: passed && !alone };
}
