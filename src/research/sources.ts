/**
 * Do the new information sources (src/signals/) add forecasting skill? The long-term test's own strict
 * walk-forward method, run once more on the same Bitvavo history: the model as it is (16 price and volume
 * inputs), then the same model with one source's inputs added, then with all of them. Pure functions.
 *
 * Each weekly step trains only on outcomes fully known before the week it forecasts (`knownBefore`: the same
 * gap of the full 7 or 30 days as everywhere else), every variant on exactly the same rows.
 *
 * THE RULE FOR "IT ADDS REAL SKILL", fixed before the test was run. A source passes only if, for the 7-day
 * forecasts (the ones a paper strategy would trade), all three hold with the whole 95% bootstrap range on the
 * right side of zero:
 *   1. the model with the source has a better Brier score than the same model without it,
 *   2. the model with the source beats the simple baseline (the share of rises seen so far),
 *   3. after fee and slippage, the paper "model" strategy on the whole market grows faster with the source
 *      than without it.
 * Anything less is reported as "no real edge". Twelve comparisons are made (six variants, two horizons), so
 * one of them looking good by luck alone would not be surprising; that is why all three are required.
 */
import { P, type Horizon, type Sample } from "../model/features";
import { fitGbt, predictGbt, type GbtOptions } from "../model/gbt";
import { fitLogistic, predictLogistic } from "../model/linear";
import { knownBefore, MODEL_DEFAULTS, type ModelOptions } from "../model/walkforward";
import { EXTRA, extraIndex } from "../signals/features";
import { SOURCES, type SourceKey } from "../signals/sources";
import { bootstrapByWeek, blockWeeksFor, yearOf, type Boot } from "./phases";

export type VariantKey = "base" | SourceKey | "all";

export interface Variant { key: VariantKey; name: string; /** Columns of the widened feature row the variant sees. */ cols: number[] }

const baseCols = Array.from({ length: P }, (_, i) => i);

/** The model as it is, plus one source at a time, plus everything. */
export const VARIANTS: Variant[] = [
  { key: "base", name: "The model as it is (prices and volumes only)", cols: baseCols },
  ...SOURCES.map(s => ({ key: s.key, name: `+ ${s.name}`, cols: [...baseCols, ...extraIndex(s.key).map(i => P + i)] })),
  { key: "all", name: "+ all five sources", cols: [...baseCols, ...EXTRA.map((_, i) => P + i)] },
];

/**
 * The samples with the extra inputs added after the model's own 16. A day on which any extra input is missing
 * is left out for every variant, so all of them are trained and tested on the same rows.
 */
export function widen(samples: readonly Sample[], extra: ReadonlyMap<number, number[]>): Sample[] {
  const out: Sample[] = [];
  for (const s of samples) {
    const e = extra.get(s.day);
    if (!e || e.some(v => !Number.isFinite(v))) continue;
    out.push({ ...s, x: [...s.x, ...e] });
  }
  return out;
}

/** One walk-forward forecast under every variant. */
export interface VariantRow {
  coin: string;
  day: number;
  /** The log return that followed, and whether it was a rise. */
  r: number;
  y: 0 | 1;
  /** The baseline: the share of rises in the training rows. */
  base: number;
  /** The chance of a rise under each variant (logistic regression), in the order of `VARIANTS`. */
  p: number[];
  /** Boosted trees: [the model as it is, with all sources]; only when asked for. */
  gbt?: [number, number];
}

const pick = (x: readonly number[], cols: readonly number[]) => cols.map(c => x[c]);

/**
 * One weekly step for every variant: train on the outcomes fully known before `start`, forecast the days from
 * `start` on. `labelled` holds only rows whose h-day outcome exists. Null when the step has no days to forecast.
 */
export function variantStep(labelled: readonly Sample[], h: Horizon, start: number, o: ModelOptions = MODEL_DEFAULTS, variants: readonly Variant[] = VARIANTS, trees: Partial<GbtOptions> | null = null): { rows: VariantRow[]; trainRows: number } | null {
  const test = labelled.filter(s => s.day >= start && s.day < start + o.step);
  if (!test.length) return null;
  const train = knownBefore(labelled, h, start);
  const y = train.map(s => ((s.fwd[h] as number) > 0 ? 1 : 0));
  const base = (y.reduce((s: number, v) => s + v, 0) + 1) / (y.length + 2); // add-one smoothing, as in fitModels
  const rows: VariantRow[] = test.map(s => { const r = s.fwd[h] as number; return { coin: s.coin, day: s.day, r, y: r > 0 ? 1 : 0, base, p: [] }; });
  for (const v of variants) {
    const m = fitLogistic(train.map(s => pick(s.x, v.cols)), y, o.lambda);
    test.forEach((s, i) => rows[i].p.push(predictLogistic(m, pick(s.x, v.cols))));
  }
  if (trees) {
    const first = variants[0], last = variants[variants.length - 1];
    const a = fitGbt(train.map(s => pick(s.x, first.cols)), y, { ...o.gbt, ...trees }), b = fitGbt(train.map(s => pick(s.x, last.cols)), y, { ...o.gbt, ...trees });
    test.forEach((s, i) => { rows[i].gbt = [predictGbt(a, pick(s.x, first.cols)), predictGbt(b, pick(s.x, last.cols))]; });
  }
  return { rows, trainRows: train.length };
}

export interface VariantScore {
  key: VariantKey;
  /** Share of forecasts on the right side of 50%. */
  accuracy: number;
  brier: number;
  /** Brier score minus the model-as-it-is's (negative = the source helped); null for the model as it is. */
  vsModel: Boot | null;
  /** Brier score minus the baseline's (negative = better than the baseline). */
  vsBaseline: Boot;
}

export interface SourcePhase {
  key: string;
  label: string;
  n: number;
  from: number;
  to: number;
  /** How often the price rose. */
  upShare: number;
  /** The baseline (the share of rises seen so far): its hit rate and Brier score. */
  baseline: { accuracy: number; brier: number };
  variants: VariantScore[];
  /** Boosted trees with all sources against boosted trees without (Brier, negative = the sources helped). */
  trees?: { brier: number; brierAll: number; vsModel: Boot; vsBaseline: Boot };
}

const round = (x: number, d = 5) => { const k = 10 ** d; return Math.round(x * k) / k; };
const roundBoot = (b: Boot): Boot => ({ mean: round(b.mean), lo: b.lo == null ? null : round(b.lo), hi: b.hi == null ? null : round(b.hi), below: b.below == null ? null : round(b.below, 3), weeks: b.weeks });
const sq = (p: number, y: number) => (p - y) ** 2;

export function sourcePhase(key: string, label: string, rows: readonly VariantRow[], h: Horizon, variants: readonly Variant[] = VARIANTS, rounds = 2000): SourcePhase | null {
  if (!rows.length) return null;
  const n = rows.length, day = rows.map(r => r.day), L = blockWeeksFor(h);
  const mean = (f: (r: VariantRow) => number) => rows.reduce((s, r) => s + f(r), 0) / n;
  const hit = (p: number, y: number) => ((p > 0.5 ? 1 : 0) === y ? 1 : 0);
  const out: SourcePhase = {
    key, label, n, from: day.reduce((a, b) => (b < a ? b : a), Infinity), to: day.reduce((a, b) => (b > a ? b : a), -Infinity), upShare: round(mean(r => r.y), 4),
    baseline: { accuracy: round(mean(r => hit(r.base, r.y)), 4), brier: round(mean(r => sq(r.base, r.y))) },
    variants: variants.map((v, k) => ({
      key: v.key, accuracy: round(mean(r => hit(r.p[k], r.y)), 4), brier: round(mean(r => sq(r.p[k], r.y))),
      vsModel: k === 0 ? null : roundBoot(bootstrapByWeek(day, rows.map(r => sq(r.p[k], r.y) - sq(r.p[0], r.y)), null, L, rounds)),
      vsBaseline: roundBoot(bootstrapByWeek(day, rows.map(r => sq(r.p[k], r.y) - sq(r.base, r.y)), null, L, rounds)),
    })),
  };
  if (rows.every(r => r.gbt)) {
    out.trees = {
      brier: round(mean(r => sq(r.gbt![0], r.y))), brierAll: round(mean(r => sq(r.gbt![1], r.y))),
      vsModel: roundBoot(bootstrapByWeek(day, rows.map(r => sq(r.gbt![1], r.y) - sq(r.gbt![0], r.y)), null, L, rounds)),
      vsBaseline: roundBoot(bootstrapByWeek(day, rows.map(r => sq(r.gbt![1], r.y) - sq(r.base, r.y)), null, L, rounds)),
    };
  }
  return out;
}

/** Every phase: overall, each calendar year, Bitcoin above or below its 200-day average, and Bitcoin's own forecasts. */
export function sourcePhases(rows: readonly VariantRow[], h: Horizon, above: ReadonlyMap<number, boolean>, variants: readonly Variant[] = VARIANTS, rounds = 2000): SourcePhase[] {
  const years = [...new Set(rows.map(r => yearOf(r.day)))].sort((a, b) => a - b);
  return [
    sourcePhase("all", "All years", rows, h, variants, rounds),
    ...years.map(y => sourcePhase(String(y), String(y), rows.filter(r => yearOf(r.day) === y), h, variants, rounds)),
    sourcePhase("above", "Bitcoin above its 200-day average", rows.filter(r => above.get(r.day) === true), h, variants, rounds),
    sourcePhase("below", "Bitcoin below its 200-day average", rows.filter(r => above.get(r.day) === false), h, variants, rounds),
    sourcePhase("btc", "Bitcoin's own forecasts only", rows.filter(r => r.coin === "bitcoin"), h, variants, rounds),
  ].filter((p): p is SourcePhase => p != null);
}

export interface SourceVerdict {
  key: VariantKey;
  name: string;
  /** The three checks of the rule at the top of this file (null = could not be computed). */
  betterThanModel: boolean | null;
  beatsBaseline: boolean | null;
  paysAfterCosts: boolean | null;
  /** In how many of the calendar years the Brier score was better with the source than without. */
  yearsBetter: number;
  years: number;
  pass: boolean;
  /** One plain sentence. */
  text: string;
}

const whollyBelow = (b: Boot | null | undefined) => (b == null || b.hi == null ? null : b.hi < 0);
const whollyAbove = (b: Boot | null | undefined) => (b == null || b.lo == null ? null : b.lo > 0);

/** The verdict for each source from the 7-day phases and the after-cost edge of its strategy over the model's own. */
export function sourceVerdicts(phases7: readonly SourcePhase[], edges: Readonly<Partial<Record<VariantKey, Boot | null>>>, variants: readonly Variant[] = VARIANTS): SourceVerdict[] {
  const all = phases7.find(p => p.key === "all"), years = phases7.filter(p => /^\d{4}$/.test(p.key));
  if (!all) return [];
  return variants.slice(1).map(v => {
    const s = all.variants.find(x => x.key === v.key)!;
    const a = whollyBelow(s.vsModel), b = whollyBelow(s.vsBaseline), c = whollyAbove(edges[v.key]);
    const yearsBetter = years.filter(y => (y.variants.find(x => x.key === v.key)?.vsModel?.mean ?? 0) < 0).length;
    const pass = a === true && b === true && c === true;
    const worse = whollyAbove(s.vsModel) === true;
    const name = v.key === "all" ? "All five sources together" : SOURCES.find(x => x.key === v.key)!.name;
    const text = pass ? `${name}: adds real skill. The forecasts got better by more than luck explains, beat the simple baseline, and the strategy grew faster after costs.`
      : worse ? `${name}: made the forecasts worse. No edge.`
      : a ? `${name}: the forecasts improved a little, but ${[b ? "" : "the model still doesn't beat the simple baseline", c ? "" : "it didn't pay after costs"].filter(Boolean).join(" and ")}. No real edge.`
      : `${name}: no real edge. The difference it makes is within what luck would explain (better in ${yearsBetter} of ${years.length} years).`;
    return { key: v.key, name, betterThanModel: a, beatsBaseline: b, paysAfterCosts: c, yearsBetter, years: years.length, pass, text };
  });
}
