/**
 * The new information sources (everything that is NOT a coin's own price or volume): free, public, daily
 * series with years of history, saved in data/signals/<key>.csv and extended every night by scripts/signals.ts.
 * This file is the list of sources and the reading of each one's answer. Pure functions: no network, no files.
 *
 * A saved day is never rewritten. Some providers revise old numbers; keeping what was known at the time is
 * what makes the live record honest.
 */

/** A daily table: one row per UTC day, oldest first; a missing number is NaN. */
export interface Series { dates: string[]; cols: Record<string, number[]> }

export interface Source {
  key: SourceKey;
  name: string;
  /** Where it comes from, in plain words. */
  provider: string;
  url: string;
  columns: string[];
  /** What it measures and why it might matter. */
  what: string;
  /** Known weaknesses, stated up front. */
  limits: string;
  /**
   * Days between a row's date and the first daily close it may be used at. 0 = the number is public before that
   * day's close; 1 = it is only complete after the day has ended, so it is first used a day later.
   */
  lag: number;
}

export type SourceKey = "fng" | "funding" | "stable" | "onchain" | "cme";

export const SOURCES: Source[] = [
  {
    key: "fng", name: "Crypto Fear & Greed index", provider: "alternative.me (free, no key)", url: "https://api.alternative.me/fng/?limit=0&format=json",
    columns: ["value"], lag: 0,
    what: "One number from 0 (extreme fear) to 100 (extreme greed), published every morning since February 2018. It mixes volatility, momentum, social media and Bitcoin's share of the market: a measure of the crowd's mood.",
    limits: "Partly built from price moves, so it isn't fully new information. One provider; the recipe has changed over the years.",
  },
  {
    key: "funding", name: "Bitcoin perpetual funding rate", provider: "Deribit public API (free, no key)", url: "https://www.deribit.com/api/v2/public/get_funding_rate_history",
    columns: ["rate"], lag: 0,
    what: "What traders with borrowed money pay each day to keep a bet on a rising Bitcoin price open (negative: bets on a fall pay). High funding means crowded, leveraged optimism. Daily total since May 2019.",
    limits: "One exchange (Deribit); the bigger ones (Binance, Bybit) refuse requests from the country GitHub's computers are in. Free history of open interest on these markets doesn't exist; the CME source below covers open interest.",
  },
  {
    key: "stable", name: "Stablecoin supply", provider: "DefiLlama (free, no key)", url: "https://stablecoins.llama.fi/stablecoincharts/all",
    columns: ["usd"], lag: 1,
    what: "The total of dollar-pegged stablecoins in circulation, daily since November 2017. Growth means new money arriving on the crypto side, ready to buy; shrinking means money leaving.",
    limits: "DefiLlama adds coins and corrects old numbers afterwards; the saved file keeps what it said at the time. Used a day late.",
  },
  {
    key: "onchain", name: "Bitcoin on-chain activity", provider: "Coin Metrics community data (free, no key)", url: "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics",
    columns: ["adr", "tx", "fee", "hash", "mvrv"], lag: 1,
    what: "What happens on the Bitcoin network itself, daily since 2012: active addresses, transactions, fees paid, mining power, and MVRV (the market value against what all coins last moved at, a rough gauge of holders' average profit).",
    limits: "A day is only complete after it ends, so it is used a day late. The free tier can be withdrawn. MVRV contains the price.",
  },
  {
    key: "cme", name: "CME Bitcoin futures: open interest and positions", provider: "US regulator CFTC, weekly Commitments of Traders report (free, no key)", url: "https://publicreporting.cftc.gov/resource/gpe5-46if.json",
    columns: ["oi", "amLong", "amShort", "levLong", "levShort"], lag: 6,
    what: "Every week since April 2018: how many Bitcoin futures contracts are open on the CME (the regulated US exchange), and how asset managers and hedge funds (\"leveraged funds\") are positioned, long against short.",
    limits: "Weekly, counted on Tuesday and published on Friday, so it is first used the following Monday. Reports delayed by a US government shutdown were published late; the test can't know that.",
  },
];

export const sourceByKey = (k: SourceKey) => SOURCES.find(s => s.key === k)!;

/** Why Bitcoin spot ETF flows, also asked for, are not among the sources. */
export const NOT_INCLUDED = [
  { name: "Bitcoin spot ETF net flows", why: "They only exist since January 2024, under three years: too short for a test per year and market phase. There is also no free, official feed; the free tables on the web are pages meant for people, which break and may not be copied by a program." },
  { name: "Open interest on crypto exchanges", why: "Exchanges give away only the last few weeks; years of history are sold. The CME's weekly open interest from the US regulator is used instead." },
];

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const num = (v: unknown) => { const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN; return Number.isFinite(x) ? x : NaN; };
const empty = (columns: readonly string[]): Series => ({ dates: [], cols: Object.fromEntries(columns.map(c => [c, []])) });

/** Rows sorted by day, one per day (the last one wins), as a Series. */
function build(columns: readonly string[], rows: [string, number[]][]): Series {
  const byDay = new Map(rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r[0]) && r[1].some(Number.isFinite)));
  const out = empty(columns);
  for (const d of [...byDay.keys()].sort()) { out.dates.push(d); columns.forEach((c, k) => out.cols[c].push(byDay.get(d)![k])); }
  return out;
}

/** alternative.me: { data: [{ value: "8", timestamp: "1796515200" }, …] }, newest first. */
export function parseFng(json: unknown): Series {
  const data = (json as { data?: { value?: unknown; timestamp?: unknown }[] })?.data;
  if (!Array.isArray(data)) throw new Error("the Fear & Greed answer has no data list");
  return build(["value"], data.map(r => [iso(num(r.timestamp) * 1000), [num(r.value)]] as [string, number[]]).filter(r => r[1][0] >= 0 && r[1][0] <= 100));
}

/**
 * Deribit: { result: [{ timestamp, interest_1h, … }, …] }, one record an hour. A day's rate is the sum of its
 * hourly payments; a day with fewer than 20 records (the first day, an outage) is left out.
 */
export function parseFunding(json: unknown): Series {
  const rows = (json as { result?: { timestamp?: unknown; interest_1h?: unknown }[] })?.result;
  if (!Array.isArray(rows)) throw new Error("the funding answer has no result list");
  const byDay = new Map<string, Map<number, number>>();
  for (const r of rows) {
    const t = num(r.timestamp), v = num(r.interest_1h);
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    // A record stamped 01:00 covers the hour before it, so the one stamped 00:00 belongs to the day before.
    const d = iso(t - 1);
    let m = byDay.get(d);
    if (!m) byDay.set(d, m = new Map());
    m.set(t, v);
  }
  return build(["rate"], [...byDay].filter(([, m]) => m.size >= 20).map(([d, m]) => [d, [[...m.values()].reduce((s, v) => s + v, 0)]]));
}

/** DefiLlama: [{ date: "1511913600", totalCirculatingUSD: { peggedUSD: 110105, … } }, …]. */
export function parseStable(json: unknown): Series {
  if (!Array.isArray(json)) throw new Error("the stablecoin answer isn't a list");
  return build(["usd"], (json as { date?: unknown; totalCirculatingUSD?: { peggedUSD?: unknown } }[]).map(r => [iso(num(r.date) * 1000), [num(r.totalCirculatingUSD?.peggedUSD)]] as [string, number[]]).filter(r => r[1][0] > 0));
}

/** Coin Metrics: { data: [{ time: "2026-12-05T00:00:00.000000000Z", AdrActCnt: "867809", … }, …] }. */
export function parseOnchain(json: unknown): Series {
  const data = (json as { data?: Record<string, unknown>[] })?.data;
  if (!Array.isArray(data)) throw new Error("the on-chain answer has no data list");
  return build(["adr", "tx", "fee", "hash", "mvrv"], data.map(r => [String(r.time ?? "").slice(0, 10), [num(r.AdrActCnt), num(r.TxCnt), num(r.FeeTotNtv), num(r.HashRate), num(r.CapMVRVCur)]]));
}

/** CFTC: [{ report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", open_interest_all: "16424", … }, …]. */
export function parseCme(json: unknown): Series {
  if (!Array.isArray(json)) throw new Error("the CFTC answer isn't a list");
  return build(["oi", "amLong", "amShort", "levLong", "levShort"], (json as Record<string, unknown>[]).map(r => [String(r.report_date_as_yyyy_mm_dd ?? "").slice(0, 10),
    [num(r.open_interest_all), num(r.asset_mgr_positions_long), num(r.asset_mgr_positions_short), num(r.lev_money_positions_long), num(r.lev_money_positions_short)]] as [string, number[]]).filter(r => r[1][0] > 0));
}

export const PARSERS: Record<SourceKey, (json: unknown) => Series> = { fng: parseFng, funding: parseFunding, stable: parseStable, onchain: parseOnchain, cme: parseCme };

/** The file format: a header line, then `date,number,number…` (an empty field for a missing number). */
export function toCsv(s: Series): string {
  const cols = Object.keys(s.cols);
  return ["date," + cols.join(","), ...s.dates.map((d, i) => d + "," + cols.map(c => (Number.isFinite(s.cols[c][i]) ? String(s.cols[c][i]) : "")).join(","))].join("\n") + "\n";
}

export function parseSeriesCsv(text: string): Series {
  const lines = text.trim().split(/\r?\n/), head = lines[0].split(",");
  if (head[0] !== "date" || head.length < 2) throw new Error("not a signal file (the first line must start with date,)");
  const out = empty(head.slice(1));
  for (const line of lines.slice(1)) {
    const f = line.split(",");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f[0])) throw new Error(`a bad date: ${f[0]}`);
    if (out.dates.length && f[0] <= out.dates[out.dates.length - 1]) throw new Error(`dates out of order at ${f[0]}`);
    out.dates.push(f[0]);
    head.slice(1).forEach((c, k) => out.cols[c].push(f[k + 1] === undefined || f[k + 1] === "" ? NaN : Number(f[k + 1])));
  }
  return out;
}

export interface SeriesMerge { series: Series; added: number }

/**
 * Adds the fetched days that come after the last saved one. Saved days are never changed, and nothing dated
 * `today` (UTC) or later is taken: that day isn't over, so its number can still move.
 */
export function mergeSeries(saved: Series | null, fetched: Series, today: string): SeriesMerge {
  const cols = Object.keys(fetched.cols);
  const out: Series = saved ? { dates: [...saved.dates], cols: Object.fromEntries(cols.map(c => [c, [...(saved.cols[c] ?? saved.dates.map(() => NaN))]])) } : empty(cols);
  const last = out.dates[out.dates.length - 1];
  let added = 0;
  for (let i = 0; i < fetched.dates.length; i++) {
    const d = fetched.dates[i];
    if (d >= today || (last && d <= last)) continue;
    out.dates.push(d);
    for (const c of cols) out.cols[c].push(fetched.cols[c][i]);
    added++;
  }
  return { series: out, added };
}
