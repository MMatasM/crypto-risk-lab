/**
 * The new information sources (src/signals/sources.ts): fetches the newest days of each free, public series
 * and adds them to data/signals/<key>.csv. No keys, no accounts. Run by the nightly workflow.
 *
 *   npm run signals       (the first run downloads the whole history, about two minutes)
 *
 * A source that fails is skipped with a warning and caught up on a later night; the saved files are only ever
 * extended. Exit code 1 only when every source failed.
 */
import { join } from "node:path";
import { mergeSeries, parseSeriesCsv, PARSERS, SOURCES, toCsv, type Series, type SourceKey } from "../src/signals/sources";
import { loadText, report, saveJson, saveText, utcToday } from "./lib/io";

export const SIGNALS_DIR = process.env.SIGNALS_DIR || join("data", "signals");
const today = utcToday();
const DAY = 864e5;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function getJson(url: string, tries = 3): Promise<unknown> {
  let last = "";
  for (let k = 0; k < tries; k++) {
    if (k) await sleep(2000 * k);
    try {
      const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "crypto-risk-lab (github.com; nightly research job)" }, signal: AbortSignal.timeout(60000) });
      if (res.ok) return await res.json();
      last = `error ${res.status}`;
      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 451) break; // refused: waiting won't help
    } catch (e) { last = (e as Error).message; }
  }
  throw new Error(`${new URL(url).hostname}: ${last}`);
}

/** The first day to ask for: a week before the last saved day (so a late correction of the newest day is seen), or the start of the history. */
const from = (saved: Series | null, start: string) => (saved?.dates.length ? new Date(Date.parse(saved.dates[saved.dates.length - 1]) - 7 * DAY).toISOString().slice(0, 10) : start);

const FETCH: Record<SourceKey, (saved: Series | null) => Promise<Series>> = {
  fng: async saved => PARSERS.fng(await getJson(`https://api.alternative.me/fng/?limit=${saved?.dates.length ? 30 + Math.ceil((Date.parse(today) - Date.parse(saved.dates[saved.dates.length - 1])) / DAY) : 0}&format=json`)),
  // Deribit answers with at most 744 hourly records (31 days), so the history is fetched a month at a time.
  funding: async saved => {
    const result: unknown[] = [];
    for (let t = Date.parse(from(saved, "2019-05-01")); t < Date.parse(today) + DAY; t += 30 * DAY) {
      const j = await getJson(`https://www.deribit.com/api/v2/public/get_funding_rate_history?instrument_name=BTC-PERPETUAL&start_timestamp=${t}&end_timestamp=${t + 30 * DAY}`) as { result?: unknown[] };
      if (!Array.isArray(j.result)) throw new Error("deribit: no result list");
      result.push(...j.result);
      await sleep(150);
    }
    return PARSERS.funding({ result });
  },
  stable: async () => PARSERS.stable(await getJson("https://stablecoins.llama.fi/stablecoincharts/all")),
  onchain: async saved => {
    const data: unknown[] = [];
    let url: string | undefined = `https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=AdrActCnt,TxCnt,FeeTotNtv,HashRate,CapMVRVCur&frequency=1d&start_time=${from(saved, "2012-01-01")}&page_size=10000`;
    for (let page = 0; url && page < 20; page++) { const j = await getJson(url) as { data?: unknown[]; next_page_url?: string }; data.push(...(j.data ?? [])); url = j.next_page_url; }
    return PARSERS.onchain({ data });
  },
  cme: async saved => PARSERS.cme(await getJson(`https://publicreporting.cftc.gov/resource/gpe5-46if.json?cftc_contract_market_code=133741&$limit=5000&$order=report_date_as_yyyy_mm_dd&$where=${encodeURIComponent(`report_date_as_yyyy_mm_dd >= '${from(saved, "2018-01-01")}T00:00:00.000'`)}`)),
};

async function main(): Promise<number> {
  console.log(`New-information sources, days before ${today} (UTC).`);
  const lines = [`## New-information sources, run on ${today}`, "", "| Source | Days saved | From | To | New |", "|---|---:|---|---|---:|"];
  const status: Record<string, { from: string | null; to: string | null; days: number; checked: string; problem: string | null }> = {};
  let failed = 0;
  for (const src of SOURCES) {
    const file = join(SIGNALS_DIR, src.key + ".csv");
    let saved: Series | null = null;
    try {
      const text = await loadText(file);
      saved = text ? parseSeriesCsv(text) : null;
      const m = mergeSeries(saved, await FETCH[src.key](saved), today);
      if (!m.series.dates.length) throw new Error("no usable rows in the answer");
      if (m.added) await saveText(file, toCsv(m.series));
      saved = m.series;
      status[src.key] = { from: saved.dates[0], to: saved.dates[saved.dates.length - 1], days: saved.dates.length, checked: today, problem: null };
      lines.push(`| ${src.name} | ${saved.dates.length} | ${saved.dates[0]} | ${saved.dates[saved.dates.length - 1]} | ${m.added} |`);
    } catch (e) {
      failed++;
      const why = e instanceof Error ? e.message : String(e);
      status[src.key] = { from: saved?.dates[0] ?? null, to: saved?.dates[saved.dates.length - 1] ?? null, days: saved?.dates.length ?? 0, checked: today, problem: why };
      lines.push(`| ${src.name} | ${saved?.dates.length ?? 0} | ${saved?.dates[0] ?? "—"} | ${saved?.dates[saved.dates.length - 1] ?? "—"} | failed: ${why} |`);
      console.log(`::warning::${src.name}: skipped tonight, ${why}`);
    }
  }
  await saveJson(join(SIGNALS_DIR, "status.json"), status);
  await report(lines.join("\n"));
  return failed === SOURCES.length ? 1 : 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
