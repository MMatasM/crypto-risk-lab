/**
 * The long-term portfolio backtest: each plan in public/data/portfolio/config.json (a mix of world stocks,
 * short bonds and crypto, €100 a month, rebalanced once a year, with and without the Bitcoin trend rule) run
 * over as many past years as the saved prices allow, by the same code that runs the paper portfolios.
 * Research only: no network, and it never touches the paper files.
 *
 *   npm run markets       (first, to have the prices in data/markets/)
 *   npm run portfolio
 *
 * Writes public/data/portfolio/backtest.json (shown in the app's Portfolio view).
 */
import { join } from "node:path";
import { maxDrawdown, sma } from "../src/analysis/indicators";
import { advancePlans, DEFAULT_SETTINGS, emptyPlans, planDates, planStats, type PlanSettings } from "../src/portfolio/engine";
import { ASSETS } from "../src/portfolio/markets";
import type { BacktestRow, BacktestTable, PortfolioBacktestFile } from "../src/portfolio/types";
import { edgeOver, yearStats, type Curve } from "../src/research/strategies";
import { report, saveJson } from "./lib/io";
import { KINDS, loadMarkets, loadPortfolioConfig, PORTFOLIO_DIR } from "./lib/markets";

const ROUNDS = 2000;
const pct = (x: number | null, d = 1) => (x == null ? "—" : (x >= 0 ? "+" : "") + (x * 100).toFixed(d) + "%");
const eur = (v: number) => "€" + Math.round(v).toLocaleString("en-IE");
const edge = (b: BacktestRow["edgeStocks"]) => (b == null ? "" : `${pct(b.mean)} (${pct(b.lo)} to ${pct(b.hi)})`);
function tidy<T>(v: T): T {
  if (typeof v === "number") return (Number.isInteger(v) ? v : Number(v.toPrecision(5))) as T;
  if (Array.isArray(v)) return v.map(tidy) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tidy(x)])) as T;
  return v;
}

async function main(): Promise<number> {
  const config = await loadPortfolioConfig(), { raw, prices } = await loadMarkets();
  const btc = prices.bitcoin;
  if (!btc) { console.error("No prices in data/markets/. Run `npm run markets` first."); return 1; }
  const settings: PlanSettings = { ...DEFAULT_SETTINGS, monthly: config.monthly, etfCost: config.etfCost, cryptoFee: config.cryptoFee, cryptoSlippage: config.cryptoSlippage, trendDays: config.trendDays };
  // Stop at the last day every market has reached (funds have no weekend closes; a day or two is nothing here).
  const through = Object.values(prices).map(p => p.dates[p.dates.length - 1]).sort()[0];
  const avg = sma(btc.closes, settings.trendDays);

  const tests: BacktestTable[] = [];
  for (const t of config.backtests) {
    // Only plans whose every market has a price by the first day, so all rows cover the same years.
    const plans = config.plans.filter(p => Object.keys(p.weights).every(a => prices[a] && prices[a].dates[0] <= t.from));
    const r = advancePlans(emptyPlans(), prices, plans, KINDS, settings, t.from, through).state;
    if (!r.plans.length) continue;
    const years: number[] = [];
    for (let y = Number(r.dates[0].slice(0, 4)); y <= Number(through.slice(0, 4)); y++) years.push(y);
    const curves = new Map<string, Curve>(r.plans.map(p => [p.key, { dates: planDates(r, p), eq: p.index }]));
    // Share of days Bitcoin's close the day before was not above its average: the crypto part of a trend plan is in cash then.
    const days = r.dates.map(d => btc.dates.indexOf(d)), out = days.filter(i => { const a = avg[i - 1]; return !(a != null && btc.closes[i - 1] > a); }).length / days.length;
    const rows: BacktestRow[] = r.plans.map(p => {
      const cfg = config.plans.find(x => x.key === p.key)!, curve = curves.get(p.key)!, ys = yearStats(curve, years);
      const twin = p.trend ? curves.get(config.plans.find(x => !x.trend && JSON.stringify(x.weights) === JSON.stringify(cfg.weights))?.key ?? "") : undefined;
      return {
        ...planStats(r, p), weights: p.weights, trend: p.trend, reference: !!cfg.reference, years: ys.ret, yearMdd: ys.mdd, cashShare: p.trend ? out : null,
        edgeStocks: p.key === "stocks" || !curves.has("stocks") ? null : edgeOver(curve, curves.get("stocks")!, 4, ROUNDS),
        edgeTwin: twin ? edgeOver(curve, twin, 4, ROUNDS) : null,
      };
    });
    const keep = r.dates.map((_, i) => i).filter(i => i === r.dates.length - 1 || r.dates[i].slice(0, 7) !== r.dates[i + 1].slice(0, 7));
    tests.push({
      key: t.key, title: t.title, from: r.dates[0], to: r.lastDate!, years, rows,
      chart: { dates: keep.map(i => r.dates[i]), series: r.plans.map(p => ({ key: p.key, name: p.name, eq: keep.map(i => Number(p.index[i - (r.dates.length - p.index.length)]?.toPrecision(4) ?? 1)) })) },
    });
  }
  if (!tests.length) { console.error("No plan could be run: check the prices in data/markets/."); return 1; }

  // Each market on its own, over the first backtest's period (or since its first day when it is younger).
  const first = tests[0].from;
  const assets: PortfolioBacktestFile["assets"] = ASSETS.filter(a => prices[a.key]).map(a => {
    const p = prices[a.key], i0 = p.dates.findIndex(d => d >= first), i1 = p.dates.findIndex(d => d > through), c = p.closes.slice(i0, i1 < 0 ? undefined : i1), d = p.dates.slice(i0, i1 < 0 ? undefined : i1);
    const span = c.length > 1 ? (Date.parse(d[d.length - 1]) - Date.parse(d[0])) / 864e5 / 365.25 : 0;
    return { key: a.key, ticker: a.ticker, name: a.name, isin: a.isin, kind: a.kind, holds: a.holds, pays: a.pays, from: raw[a.key].dates[0], to: p.dates[p.dates.length - 1], since: d[0] ?? null, cagr: span > 0.5 ? (c[c.length - 1] / c[0]) ** (1 / span) - 1 : null, mdd: c.length > 1 ? maxDrawdown(c) : null };
  });

  const file: PortfolioBacktestFile = { generatedAt: new Date().toISOString(), through, source: "Yahoo Finance daily closes in EUR, dividends reinvested", settings, assets, tests };
  await saveJson(join(PORTFOLIO_DIR, "backtest.json"), tidy(file));

  const lines = [`## Long-term portfolio backtest, closes to ${through}`, `€${settings.monthly} a month, yearly rebalance. Costs per trade: funds ${(settings.etfCost * 100).toFixed(2)}%, crypto ${((settings.cryptoFee + settings.cryptoSlippage) * 100).toFixed(2)}%. Trend rule: the crypto part is held only while Bitcoin is above its ${settings.trendDays}-day average.`];
  lines.push("", "| Market | Ticker | History from | Per year | Worst drop | Since |", "|---|---|---|---:|---:|---|", ...assets.map(a => `| ${a.name} | ${a.ticker} | ${a.from} | ${pct(a.cagr)} | ${pct(a.mdd, 0)} | ${a.since ?? ""} |`));
  for (const t of tests) {
    lines.push("", `### ${t.title} (${t.from} to ${t.to})`, `| Plan | Put in | Worth | Per year (a euro in from the start) | Per year (the saver's own) | Worst drop | Trades | Costs | Crypto in cash | ${t.years.join(" | ")} | vs 100% stocks / yr (95% range) | vs no trend rule / yr |`, `|---|---:|---:|---:|---:|---:|---:|---:|---:|${t.years.map(() => "---:").join("|")}|---|---|`);
    for (const r of t.rows) lines.push(`| ${r.name} | ${eur(r.contributed)} | ${eur(r.value)} | ${pct(r.cagr)} | ${pct(r.irr)} | ${pct(r.mdd, 0)} | ${r.trades} | ${eur(r.costs)} | ${r.cashShare == null ? "" : (r.cashShare * 100).toFixed(0) + "%"} | ${r.years.map(v => pct(v, 0)).join(" | ")} | ${edge(r.edgeStocks)} | ${edge(r.edgeTwin)} |`);
    lines.push("", "Worst drop within each year:", "", `| Plan | ${t.years.join(" | ")} |`, `|---|${t.years.map(() => "---:").join("|")}|`, ...t.rows.map(r => `| ${r.name} | ${r.yearMdd.map(v => pct(v, 0)).join(" | ")} |`));
  }
  await report(lines.join("\n"));
  return 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.stack ?? e.message : e); process.exit(1); });
