/**
 * The new sources as model inputs: a handful of numbers per day, each built only from what was public at
 * that day's close (see `lag` in sources.ts). They describe the whole market, so every coin gets the same
 * values on the same day. The list and the formulas were fixed before any test was run and are not tuned.
 */
import { dayNumber } from "../model/features";
import type { Series, SourceKey } from "./sources";
import { SOURCES } from "./sources";

export interface ExtraFeature { key: string; source: SourceKey; name: string }

/** The extra inputs, in order. */
export const EXTRA: ExtraFeature[] = [
  { key: "fng", source: "fng", name: "Fear & Greed index" },
  { key: "fngChg7", source: "fng", name: "Fear & Greed, change over 7 days" },
  { key: "fund7", source: "funding", name: "Funding rate, 7-day average" },
  { key: "fund30", source: "funding", name: "Funding rate, 30-day average" },
  { key: "stab7", source: "stable", name: "Stablecoin supply, 7-day growth" },
  { key: "stab30", source: "stable", name: "Stablecoin supply, 30-day growth" },
  { key: "adr", source: "onchain", name: "Active addresses, last week vs last 90 days" },
  { key: "tx", source: "onchain", name: "Transactions, last week vs last 90 days" },
  { key: "fee", source: "onchain", name: "Fees paid, last week vs last 90 days" },
  { key: "hash", source: "onchain", name: "Mining power, last week vs last 90 days" },
  { key: "mvrv", source: "onchain", name: "MVRV (market value vs holders' cost)" },
  { key: "cmeOi", source: "cme", name: "CME open interest, change over 4 weeks" },
  { key: "cmeLev", source: "cme", name: "CME hedge funds, net position" },
  { key: "cmeAm", source: "cme", name: "CME asset managers, net position" },
];

/** A daily number may be this many days old before it counts as missing (a provider's outage). */
const STALE_DAILY = 3;
/** A weekly report may be this old on the day it is used (two missed reports). */
const STALE_WEEKLY = 21;

/** One column of a series, looked up by day number. */
class Column {
  private readonly days: number[] = [];
  private readonly values: number[] = [];
  private readonly at = new Map<number, number>();
  constructor(s: Series | undefined, col: string) {
    const v = s?.cols[col];
    if (!s || !v) return;
    for (let i = 0; i < s.dates.length; i++) if (Number.isFinite(v[i])) { const d = dayNumber(s.dates[i]); this.days.push(d); this.values.push(v[i]); this.at.set(d, v[i]); }
  }
  /** The index of the newest value on or before `day` (-1 when there is none). */
  index(day: number): number {
    let lo = 0, hi = this.days.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.days[m] <= day) lo = m + 1; else hi = m; }
    return lo - 1;
  }
  day(i: number) { return this.days[i]; }
  value(i: number) { return this.values[i]; }
  /** The newest value on or before `day`, unless it is more than `stale` days old. */
  last(day: number, stale = STALE_DAILY): number {
    const i = this.index(day);
    return i >= 0 && day - this.days[i] <= stale ? this.values[i] : NaN;
  }
  /** The average over the `n` days ending on `day`; NaN when more than a fifth of them are missing. */
  mean(day: number, n: number): number {
    let sum = 0, k = 0;
    for (let d = day - n + 1; d <= day; d++) { const v = this.at.get(d); if (v !== undefined) { sum += v; k++; } }
    return k >= Math.ceil(n * 0.8) ? sum / k : NaN;
  }
}

const logRatio = (a: number, b: number) => (a > 0 && b > 0 ? Math.log(a / b) : NaN);

/**
 * The extra inputs for each day from `from` to `to` (day numbers): a row in the order of `EXTRA`, with NaN
 * where a number isn't available. A row for day D reads nothing dated after D minus the source's lag.
 */
export function extraFeatures(series: Partial<Record<SourceKey, Series>>, from: number, to: number): Map<number, number[]> {
  const lag = Object.fromEntries(SOURCES.map(s => [s.key, s.lag])) as Record<SourceKey, number>;
  const col = (k: SourceKey, c: string) => new Column(series[k], c);
  const fng = col("fng", "value"), rate = col("funding", "rate"), usd = col("stable", "usd");
  const adr = col("onchain", "adr"), tx = col("onchain", "tx"), fee = col("onchain", "fee"), hash = col("onchain", "hash"), mvrv = col("onchain", "mvrv");
  const oi = col("cme", "oi"), amL = col("cme", "amLong"), amS = col("cme", "amShort"), levL = col("cme", "levLong"), levS = col("cme", "levShort");
  const out = new Map<number, number[]>();
  for (let day = from; day <= to; day++) {
    const f = day - lag.fng, u = day - lag.funding, s = day - lag.stable, o = day - lag.onchain, c = day - lag.cme;
    const mood = fng.last(f), moodBefore = fng.last(f - 7);
    const recent = (x: Column) => logRatio(x.mean(o, 7), x.mean(o, 90));
    // The newest weekly report that was public, and the one from about four weeks before it.
    const i = oi.index(c), fresh = i >= 0 && c - oi.day(i) <= STALE_WEEKLY;
    const j = fresh ? oi.index(oi.day(i) - 28) : -1, before = j >= 0 && oi.day(i) - oi.day(j) <= 42;
    const net = (long: Column, short: Column) => (fresh ? (long.last(oi.day(i), 0) - short.last(oi.day(i), 0)) / oi.value(i) : NaN);
    out.set(day, [
      (mood - 50) / 50, (mood - moodBefore) / 50,
      rate.mean(u, 7), rate.mean(u, 30),
      logRatio(usd.last(s), usd.last(s - 7)), logRatio(usd.last(s), usd.last(s - 30)),
      recent(adr), recent(tx), recent(fee), recent(hash), Math.log(mvrv.last(o)),
      fresh && before ? logRatio(oi.value(i), oi.value(j)) : NaN, net(levL, levS), net(amL, amS),
    ]);
  }
  return out;
}

/** The positions in `EXTRA` of one source's inputs. */
export const extraIndex = (source: SourceKey) => EXTRA.map((f, i) => (f.source === source ? i : -1)).filter(i => i >= 0);
