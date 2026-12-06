import { describe, expect, it } from "vitest";
import { dayNumber, P, type Sample } from "../../src/model/features";
import { sourcePhases, sourceVerdicts, variantStep, VARIANTS, widen, type VariantRow } from "../../src/research/sources";
import type { Boot } from "../../src/research/phases";
import { EXTRA, extraFeatures, extraIndex } from "../../src/signals/features";
import { mergeSeries, parseCme, parseFng, parseFunding, parseOnchain, parseSeriesCsv, parseStable, SOURCES, toCsv, type Series, type SourceKey } from "../../src/signals/sources";
import { dates } from "../helpers";

function rng(seed: number) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

/** Made-up series for every source: daily from 2025-01-01, the CME one weekly. */
function fake(n = 400, seed = 3): Record<SourceKey, Series> {
  const r = rng(seed), d = dates(n, "2025-01-01"), col = (f: () => number) => d.map(f);
  const weekly = d.filter((_, i) => i % 7 === 0);
  return {
    fng: { dates: d, cols: { value: col(() => Math.round(r() * 100)) } },
    funding: { dates: d, cols: { rate: col(() => (r() - 0.5) * 0.002) } },
    stable: { dates: d, cols: { usd: col(() => 1e11 * (1 + r())) } },
    onchain: { dates: d, cols: { adr: col(() => 5e5 + r() * 5e5), tx: col(() => 3e5 + r() * 2e5), fee: col(() => 5 + r() * 20), hash: col(() => 8e8 + r() * 2e8), mvrv: col(() => 0.8 + r() * 2) } },
    cme: { dates: weekly, cols: { oi: weekly.map(() => 10000 + Math.round(r() * 9000)), amLong: weekly.map(() => Math.round(r() * 4000)), amShort: weekly.map(() => Math.round(r() * 4000)), levLong: weekly.map(() => Math.round(r() * 5000)), levShort: weekly.map(() => Math.round(r() * 6000)) } },
  };
}
const until = (s: Series, last: string): Series => { const k = s.dates.filter(d => d <= last).length; return { dates: s.dates.slice(0, k), cols: Object.fromEntries(Object.entries(s.cols).map(([c, v]) => [c, v.slice(0, k)])) }; };
const dayStr = (n: number) => new Date(n * 864e5).toISOString().slice(0, 10);

describe("reading the sources", () => {
  it("reads each provider's answer into days, oldest first", () => {
    expect(parseFng({ data: [{ value: "8", timestamp: "1796515200" }, { value: "9", timestamp: "1796428800" }, { value: "200", timestamp: "1796342400" }] })).toEqual({ dates: ["2026-12-05", "2026-12-06"], cols: { value: [9, 8] } });
    expect(parseStable([{ date: "1511913600", totalCirculatingUSD: { peggedUSD: 110105, peggedEUR: 5 } }, { date: "1512000000", totalCirculatingUSD: {} }])).toEqual({ dates: ["2017-11-29"], cols: { usd: [110105] } });
    expect(parseOnchain({ data: [{ time: "2026-12-05T00:00:00.000000000Z", AdrActCnt: "867809", TxCnt: "408305", FeeTotNtv: "9.6", HashRate: "988100208.3", CapMVRVCur: "0.83" }] })).toEqual({ dates: ["2026-12-05"], cols: { adr: [867809], tx: [408305], fee: [9.6], hash: [988100208.3], mvrv: [0.83] } });
    expect(parseCme([{ report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", open_interest_all: "16424", asset_mgr_positions_long: "3745", asset_mgr_positions_short: "2782", lev_money_positions_long: "5211", lev_money_positions_short: "6079" }]))
      .toEqual({ dates: ["2026-12-01"], cols: { oi: [16424], amLong: [3745], amShort: [2782], levLong: [5211], levShort: [6079] } });
    expect(() => parseFng({ nothing: 1 })).toThrow();
    expect(() => parseStable({})).toThrow();
  });

  it("adds up a day's hourly funding payments and leaves out a day that isn't complete", () => {
    const t0 = Date.parse("2026-12-04T00:00:00Z"), hour = 36e5;
    // Records stamped 01:00 on the 4th to 00:00 on the 5th cover the 4th; then only 5 hours of the 5th.
    const result = Array.from({ length: 29 }, (_, k) => ({ timestamp: t0 + (k + 1) * hour, interest_1h: 0.0001 }));
    const s = parseFunding({ result: [...result, result[3]] }); // a record repeated by overlapping requests counts once
    expect(s.dates).toEqual(["2026-12-04"]);
    expect(s.cols.rate[0]).toBeCloseTo(0.0024, 10);
  });

  it("writes and reads the file format, missing numbers included", () => {
    const s: Series = { dates: ["2026-01-01", "2026-01-02"], cols: { a: [1.5, NaN], b: [2, 3] } };
    expect(toCsv(s)).toBe("date,a,b\n2026-01-01,1.5,2\n2026-01-02,,3\n");
    expect(parseSeriesCsv(toCsv(s))).toEqual(s);
    expect(() => parseSeriesCsv("date,a\n2026-01-02,1\n2026-01-01,2\n")).toThrow(/out of order/);
  });

  it("only ever extends a saved file, and never takes an unfinished day", () => {
    const saved: Series = { dates: ["2026-01-01", "2026-01-02"], cols: { v: [1, 2] } };
    const fetched: Series = { dates: ["2026-01-02", "2026-01-03", "2026-01-04"], cols: { v: [99, 3, 4] } };
    const m = mergeSeries(saved, fetched, "2026-01-04");
    expect(m).toEqual({ series: { dates: ["2026-01-01", "2026-01-02", "2026-01-03"], cols: { v: [1, 2, 3] } }, added: 1 });
    expect(saved.dates).toHaveLength(2); // the saved one is not changed
    expect(mergeSeries(null, fetched, "2026-02-01").added).toBe(3);
    expect(mergeSeries(m.series, fetched, "2026-01-04").added).toBe(0);
  });
});

describe("the extra model inputs", () => {
  const series = fake(), from = dayNumber("2025-06-01"), to = dayNumber("2026-01-31");

  it("gives every input a number once each source has enough history", () => {
    const rows = extraFeatures(series, from, to);
    expect(rows.size).toBe(to - from + 1);
    for (const [, row] of rows) { expect(row).toHaveLength(EXTRA.length); expect(row.every(Number.isFinite)).toBe(true); }
    expect(extraFeatures(series, dayNumber("2025-01-10"), dayNumber("2025-01-10")).get(dayNumber("2025-01-10"))!.some(v => !Number.isFinite(v))).toBe(true);
    expect(SOURCES.flatMap(s => extraIndex(s.key)).sort((a, b) => a - b)).toEqual(EXTRA.map((_, i) => i));
  });

  it("never reads anything dated after the day minus the source's lag", () => {
    const full = extraFeatures(series, from, to);
    for (const day of [from, from + 37, to - 5]) {
      // Each source cut off at the last day it may be read on: the row must not change.
      const cut = Object.fromEntries(SOURCES.map(s => [s.key, until(series[s.key], dayStr(day - s.lag))])) as Record<SourceKey, Series>;
      expect(extraFeatures(cut, day, day).get(day)).toEqual(full.get(day));
      // With one more day cut from every source, the same-day inputs do change (so the test above has teeth).
      const less = Object.fromEntries(SOURCES.map(s => [s.key, until(series[s.key], dayStr(day - s.lag - 1))])) as Record<SourceKey, Series>;
      expect(extraFeatures(less, day, day).get(day)![0]).not.toBe(full.get(day)![0]);
    }
  });

  it("measures what it says", () => {
    const d = dates(120, "2026-01-01"), flat = (v: number) => d.map(() => v);
    const s: Partial<Record<SourceKey, Series>> = {
      fng: { dates: d, cols: { value: d.map((_, i) => (i < 115 ? 50 : 75)) } },
      funding: { dates: d, cols: { rate: flat(0.0003) } },
      stable: { dates: d, cols: { usd: d.map((_, i) => 100 * 1.01 ** i) } },
      onchain: { dates: d, cols: { adr: flat(10), tx: flat(10), fee: flat(10), hash: flat(10), mvrv: flat(Math.E) } },
    };
    const day = dayNumber(d[119]), row = extraFeatures(s, day, day).get(day)!, at = (k: string) => row[EXTRA.findIndex(f => f.key === k)];
    expect(at("fng")).toBeCloseTo(0.5); expect(at("fngChg7")).toBeCloseTo(0.5);
    expect(at("fund7")).toBeCloseTo(0.0003); expect(at("fund30")).toBeCloseTo(0.0003);
    expect(at("stab7")).toBeCloseTo(7 * Math.log(1.01)); expect(at("stab30")).toBeCloseTo(30 * Math.log(1.01));
    expect(at("adr")).toBeCloseTo(0); expect(at("mvrv")).toBeCloseTo(1);
    expect(Number.isNaN(at("cmeOi"))).toBe(true); // no CME file: missing, not zero
  });
});

describe("the new-sources test", () => {
  /** A market where the first extra input truly predicts the next week and the model's own inputs are noise. */
  function market(informative: boolean): Sample[] {
    const rs = rng(5), r = rng(11), out: Sample[] = [], extra = new Map<number, number[]>();
    for (let day = 0; day < 420; day++) {
      const signal = rs() - 0.5;
      extra.set(day, EXTRA.map((_, i) => (i === 0 ? signal : rs() - 0.5)));
      for (const coin of ["a", "b", "c", "d", "e", "f"]) {
        const fwd = (informative ? signal * 0.2 : 0) + (r() - 0.5) * 0.1;
        out.push({ coin, day, x: Array.from({ length: P }, () => r() - 0.5), fwd: { 7: fwd, 30: fwd } });
      }
    }
    return widen(out, extra);
  }
  const run = (samples: Sample[]) => {
    const rows: VariantRow[] = [];
    for (let start = 150; start < 420; start += 7) rows.push(...(variantStep(samples, 7, start)?.rows ?? []));
    return rows;
  };

  it("drops a day for every variant when one extra input is missing", () => {
    const s: Sample = { coin: "a", day: 5, x: new Array(P).fill(0), fwd: { 7: 0.1, 30: null } };
    const ok = EXTRA.map(() => 1), bad = EXTRA.map((_, i) => (i === 3 ? NaN : 1));
    expect(widen([s, { ...s, day: 6 }, { ...s, day: 7 }], new Map([[5, ok], [6, bad]]))).toEqual([{ ...s, x: [...s.x, ...ok] }]);
    expect(VARIANTS[0].cols).toHaveLength(P);
    expect(VARIANTS[VARIANTS.length - 1].cols).toHaveLength(P + EXTRA.length);
  });

  it("trains only on outcomes known before the week it forecasts", () => {
    const samples = market(true);
    const a = variantStep(samples, 7, 300)!;
    // Changing every outcome from day 293 on (not yet known on day 300) must not change the forecasts.
    const later = samples.map(s => (s.day + 7 >= 300 ? { ...s, fwd: { 7: -(s.fwd[7] as number), 30: null } } : s));
    const b = variantStep(later, 7, 300)!;
    expect(b.rows.map(r => r.p)).toEqual(a.rows.map(r => r.p));
    expect(a.trainRows).toBe(samples.filter(s => s.day + 7 < 300).length);
  });

  it("finds a source that really helps, and finds nothing in noise", () => {
    const good = sourcePhases(run(market(true)), 7, new Map(), VARIANTS, 300), fng = (p: typeof good) => p[0].variants.find(v => v.key === "fng")!;
    expect(fng(good).vsModel!.hi!).toBeLessThan(0);
    expect(fng(good).vsBaseline.hi!).toBeLessThan(0);
    expect(good[0].variants.find(v => v.key === "stable")!.vsModel!.hi!).toBeGreaterThan(0); // a source of pure noise doesn't
    const noise = sourcePhases(run(market(false)), 7, new Map(), VARIANTS, 300);
    expect(fng(noise).vsModel!.hi!).toBeGreaterThan(0);

    const up: Boot = { mean: 0.05, lo: 0.01, hi: 0.09, below: 0.01, weeks: 40 }, flat: Boot = { mean: 0.01, lo: -0.05, hi: 0.07, below: 0.4, weeks: 40 };
    const pass = sourceVerdicts(good, { fng: up, stable: up });
    expect(pass.find(v => v.key === "fng")).toMatchObject({ betterThanModel: true, beatsBaseline: true, paysAfterCosts: true, pass: true });
    expect(pass.find(v => v.key === "stable")!.pass).toBe(false);
    // Better forecasts that don't pay after costs are not a pass.
    expect(sourceVerdicts(good, { fng: flat }).find(v => v.key === "fng")).toMatchObject({ betterThanModel: true, paysAfterCosts: false, pass: false });
    expect(sourceVerdicts(noise, { fng: up }).every(v => !v.pass)).toBe(true);
  });
});
