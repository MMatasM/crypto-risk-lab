/**
 * The other markets: a few broad UCITS funds an EU investor can buy, plus Bitcoin and Ethereum in euros, as
 * daily closes in data/markets/<ticker>.csv. Extended every night by scripts/markets.ts. Pure functions here.
 *
 * Source: Yahoo Finance's chart data (free, no key). Its limits, stated up front:
 *  - it is not an official feed: Yahoo can change or close it without notice, and now and then it has a wrong
 *    or missing day (an obviously wrong single day is dropped, see `dropBadTicks`);
 *  - prices are the close on one exchange in euros, at about 17:35 Central European time; Bitcoin's "close" is
 *    midnight UTC, so the two are a few hours apart on the same date;
 *  - funds that pay dividends are turned into "dividends reinvested" from the dividends Yahoo lists; a
 *    dividend Yahoo misses would understate that fund a little.
 * The fund's own yearly fee is already inside its price. Buying costs and taxes are not: see engine.ts.
 */
import type { Closes } from "../paper/types";

export interface Asset {
  key: string;
  /** Yahoo's ticker: the fund's symbol and its exchange (.AS Amsterdam, .DE Xetra). */
  ticker: string;
  name: string;
  isin: string | null;
  kind: "etf" | "crypto";
  /** What it holds, in plain words. */
  holds: string;
  /** Whether the fund keeps its dividends (accumulating) or pays them out. */
  pays: "keeps dividends" | "pays dividends" | null;
}

export const ASSETS: Asset[] = [
  { key: "world", ticker: "IWDA.AS", name: "iShares Core MSCI World", isin: "IE00B4L5Y983", kind: "etf", holds: "About 1,300 large companies in 23 developed countries (about 70% USA)", pays: "keeps dividends" },
  { key: "allworld", ticker: "VWCE.DE", name: "Vanguard FTSE All-World", isin: "IE00BK5BQT80", kind: "etf", holds: "About 3,600 companies, developed and emerging countries", pays: "keeps dividends" },
  { key: "sp500", ticker: "SXR8.DE", name: "iShares Core S&P 500", isin: "IE00B5BMR087", kind: "etf", holds: "The 500 largest US companies", pays: "keeps dividends" },
  { key: "europe", ticker: "EXSA.DE", name: "iShares STOXX Europe 600", isin: "DE0002635307", kind: "etf", holds: "600 European companies", pays: "pays dividends" },
  { key: "bonds", ticker: "IBGS.AS", name: "iShares € Govt Bond 1-3yr", isin: "IE00B14X4Q57", kind: "etf", holds: "Euro-zone government bonds with 1 to 3 years left: the low-risk part", pays: "pays dividends" },
  { key: "bitcoin", ticker: "BTC-EUR", name: "Bitcoin", isin: null, kind: "crypto", holds: "Bitcoin in euros", pays: null },
  { key: "ethereum", ticker: "ETH-EUR", name: "Ethereum", isin: null, kind: "crypto", holds: "Ethereum in euros", pays: null },
];
export const assetByKey = (k: string) => ASSETS.find(a => a.key === k);

/** One market's days: the close and the dividend paid on that day per share (0 on most days). */
export interface MarketSeries { dates: string[]; closes: number[]; divs: number[] }

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * A fund's close that jumps more than 10% and is back within 5% of where it was the next day is a wrong
 * tick, not a market move, and is dropped. Not applied to crypto, where such days are real.
 */
export function dropBadTicks(s: MarketSeries): MarketSeries {
  const keep = s.dates.map((_, i) => {
    if (i === 0 || i === s.dates.length - 1) return true;
    const a = s.closes[i - 1], b = s.closes[i], c = s.closes[i + 1];
    return !(Math.abs(b / a - 1) > 0.1 && Math.abs(c / a - 1) < 0.05);
  });
  const f = <T>(v: T[]) => v.filter((_, i) => keep[i]);
  return { dates: f(s.dates), closes: f(s.closes), divs: f(s.divs) };
}

/**
 * Yahoo's chart answer as days. Only finished days count (dates before `today`, UTC). The date is the
 * exchange's own calendar day. Throws when the answer isn't a price history.
 */
export function parseYahoo(json: unknown, kind: Asset["kind"], today: string): MarketSeries {
  const r = (json as { chart?: { result?: { meta?: { gmtoffset?: number; currency?: string }; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] }; events?: { dividends?: Record<string, { amount?: number; date?: number }> } }[] } })?.chart?.result?.[0];
  const ts = r?.timestamp, close = r?.indicators?.quote?.[0]?.close;
  if (!r || !Array.isArray(ts) || !Array.isArray(close)) throw new Error("the answer has no price history");
  if (r.meta?.currency && r.meta.currency !== "EUR") throw new Error(`prices are in ${r.meta.currency}, not EUR`);
  const off = (r.meta?.gmtoffset ?? 0) * 1000;
  const divs = new Map<string, number>();
  for (const d of Object.values(r.events?.dividends ?? {})) if (typeof d.date === "number" && typeof d.amount === "number" && d.amount > 0) { const k = iso(d.date * 1000 + off); divs.set(k, (divs.get(k) ?? 0) + d.amount); }
  const out: MarketSeries = { dates: [], closes: [], divs: [] };
  for (let i = 0; i < ts.length; i++) {
    const d = iso(ts[i] * 1000 + off), v = close[i];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || d >= today) continue;
    if (out.dates.length && d <= out.dates[out.dates.length - 1]) continue; // a second bar for the same day
    // Yahoo's numbers carry single-precision noise (129.64999389648438 for 129.65).
    out.dates.push(d); out.closes.push(Number(v.toPrecision(7))); out.divs.push(divs.get(d) ?? 0);
  }
  return kind === "etf" ? dropBadTicks(out) : out;
}

export function marketCsv(s: MarketSeries): string {
  return ["date,close,dividend", ...s.dates.map((d, i) => `${d},${s.closes[i]},${s.divs[i] || ""}`)].join("\n") + "\n";
}

export function parseMarketCsv(text: string): MarketSeries {
  const lines = text.trim().split(/\r?\n/);
  if (lines[0] !== "date,close,dividend") throw new Error("not a market file (the first line must be date,close,dividend)");
  const out: MarketSeries = { dates: [], closes: [], divs: [] };
  for (const line of lines.slice(1)) {
    const [d, c, v] = line.split(",");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !(Number(c) > 0)) throw new Error(`a bad line: ${line}`);
    if (out.dates.length && d <= out.dates[out.dates.length - 1]) throw new Error(`dates out of order at ${d}`);
    out.dates.push(d); out.closes.push(Number(c)); out.divs.push(v ? Number(v) : 0);
  }
  return out;
}

export interface MarketMerge { series: MarketSeries; added: number; problem: string | null }

/**
 * Adds the fetched days that come after the last saved one; saved days are never changed. The fetch is
 * refused when it disagrees with the saved closes it overlaps (a wrong fund, a split, another currency).
 */
export function mergeMarket(saved: MarketSeries | null, fetched: MarketSeries): MarketMerge {
  const base = saved ?? { dates: [], closes: [], divs: [] };
  const at = new Map(base.dates.map((d, i) => [d, base.closes[i]] as const));
  const gaps = fetched.dates.flatMap((d, i) => (at.has(d) ? [Math.abs(fetched.closes[i] / at.get(d)! - 1)] : [])).sort((a, b) => a - b);
  if (gaps.length && gaps[Math.floor(gaps.length / 2)] > 0.03) return { series: base, added: 0, problem: "the prices don't match the saved ones (a split, or another fund or currency?)" };
  const out: MarketSeries = { dates: [...base.dates], closes: [...base.closes], divs: [...base.divs] }, last = base.dates[base.dates.length - 1];
  let added = 0;
  for (let i = 0; i < fetched.dates.length; i++) {
    if (last && fetched.dates[i] <= last) continue;
    out.dates.push(fetched.dates[i]); out.closes.push(fetched.closes[i]); out.divs.push(fetched.divs[i]);
    added++;
  }
  return { series: out, added, problem: null };
}

/**
 * The series with dividends reinvested: each day's growth is (close + dividend) / the close before. It
 * starts at the first close and grows from there, so a day's value never changes when later days (and later
 * dividends) are added: a paper portfolio holding "units" of it keeps its dividends. For a fund that keeps
 * its dividends this is exactly its closes.
 */
export function totalReturn(s: MarketSeries): Closes {
  const n = s.dates.length, tr = new Array<number>(n);
  let f = 1; // one share has grown into f shares by reinvesting each dividend at that day's close
  for (let i = 0; i < n; i++) { if (i > 0 && s.divs[i] > 0) f *= 1 + s.divs[i] / s.closes[i]; tr[i] = s.closes[i] * f; }
  return { dates: [...s.dates], closes: tr };
}
