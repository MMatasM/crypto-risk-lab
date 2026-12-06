/**
 * The other markets (src/portfolio/markets.ts): fetches the newest daily closes of a few broad UCITS funds and
 * of Bitcoin and Ethereum in euros from Yahoo Finance's chart data (free, no key) and adds them to
 * data/markets/<ticker>.csv. Run by the nightly workflow before the long-term portfolios.
 *
 *   npm run markets       (the first run downloads the whole history)
 *
 * A ticker that fails is skipped with a warning and caught up on a later night; saved days are never changed.
 * data/markets/status.json records the last day each ticker was successfully checked: the portfolios only
 * trade days that every market they hold has been checked for. Exit code 1 only when every ticker failed.
 */
import { join } from "node:path";
import { ASSETS, marketCsv, mergeMarket, parseMarketCsv, parseYahoo, type MarketSeries } from "../src/portfolio/markets";
import { loadJson, loadText, report, saveJson, saveText, utcToday } from "./lib/io";

export const MARKETS_DIR = process.env.MARKETS_DIR || join("data", "markets");
const today = utcToday();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export type MarketStatus = Record<string, { from: string | null; to: string | null; days: number; checked: string | null; problem: string | null }>;

async function yahoo(ticker: string, from: string): Promise<unknown> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${Math.floor(Date.parse(from) / 1000)}&period2=${Math.floor(Date.parse(today) / 1000) + 86400}&interval=1d&events=div%2Csplit`;
  let last = "";
  for (let k = 0; k < 4; k++) {
    if (k) await sleep(3000 * k);
    try {
      // Yahoo turns away requests that don't look like a browser's.
      const res = await fetch(url.replace("query1", k % 2 ? "query2" : "query1"), { headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" }, signal: AbortSignal.timeout(45000) });
      if (res.ok) return await res.json();
      last = `error ${res.status}`;
      if (res.status === 404) break;
    } catch (e) { last = (e as Error).message; }
  }
  throw new Error(`Yahoo Finance: ${last}`);
}

async function main(): Promise<number> {
  console.log(`Other markets, closes before ${today} (UTC).`);
  const status = await loadJson<MarketStatus>(join(MARKETS_DIR, "status.json"), {});
  const lines = [`## Other markets, run on ${today}`, "", "| Market | Ticker | Days saved | From | To | New |", "|---|---|---:|---|---|---:|"];
  let failed = 0;
  for (const a of ASSETS) {
    const file = join(MARKETS_DIR, a.ticker + ".csv");
    let saved: MarketSeries | null = null;
    try {
      const text = await loadText(file);
      saved = text ? parseMarketCsv(text) : null;
      // Three weeks of overlap with the saved closes, to check the new ones against them; everything the first time.
      const from = saved?.dates.length ? new Date(Date.parse(saved.dates[saved.dates.length - 1]) - 21 * 864e5).toISOString().slice(0, 10) : "2000-01-01";
      const m = mergeMarket(saved, parseYahoo(await yahoo(a.ticker, from), a.kind, today));
      if (m.problem) throw new Error(m.problem);
      if (!m.series.dates.length) throw new Error("no usable days in the answer");
      if (m.added) await saveText(file, marketCsv(m.series));
      saved = m.series;
      status[a.ticker] = { from: saved.dates[0], to: saved.dates[saved.dates.length - 1], days: saved.dates.length, checked: today, problem: null };
      lines.push(`| ${a.name} | ${a.ticker} | ${saved.dates.length} | ${saved.dates[0]} | ${saved.dates[saved.dates.length - 1]} | ${m.added} |`);
    } catch (e) {
      failed++;
      const why = e instanceof Error ? e.message : String(e);
      status[a.ticker] = { from: saved?.dates[0] ?? status[a.ticker]?.from ?? null, to: saved?.dates[saved.dates.length - 1] ?? status[a.ticker]?.to ?? null, days: saved?.dates.length ?? status[a.ticker]?.days ?? 0, checked: status[a.ticker]?.checked ?? null, problem: why };
      lines.push(`| ${a.name} | ${a.ticker} | ${saved?.dates.length ?? 0} | ${saved?.dates[0] ?? "—"} | ${saved?.dates[saved.dates.length - 1] ?? "—"} | failed: ${why} |`);
      console.log(`::warning::${a.name} (${a.ticker}): skipped tonight, ${why}`);
    }
    await sleep(400);
  }
  await saveJson(join(MARKETS_DIR, "status.json"), status);
  await report(lines.join("\n"));
  return failed === ASSETS.length ? 1 : 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
