/**
 * The paper long-term portfolios: each plan in public/data/portfolio/config.json (except the ones marked
 * "reference") with fresh fake money, €100 added on the first trading day of every month, rebalanced once a
 * year. Run by the nightly workflow after `npm run markets`. Safe to run any number of times: a day is never
 * traded twice and missed days are caught up in order. It never touches the other paper-trading files.
 *
 *   npm run allocations
 *
 * The first run arms it: the portfolios start on the first day after it on which the funds trade (never a day
 * that had already closed when it was switched on). Only days that every market has been checked for are
 * traded, so a night on which Yahoo doesn't answer delays the portfolios instead of pricing them wrongly.
 * Writes public/paper/allocations.json and allocations-trades.json.
 */
import { join } from "node:path";
import { advancePlans, DEFAULT_SETTINGS, emptyPlans, planStats, type PlanSettings, type PlansState, type PlanTrade } from "../src/portfolio/engine";
import { ASSETS } from "../src/portfolio/markets";
import { loadJson, report, saveJson, utcToday } from "./lib/io";
import { KINDS, loadMarkets, loadPortfolioConfig } from "./lib/markets";

const DIR = process.env.PAPER_DIR || join("public", "paper");
const today = utcToday();
const eur = (v: number) => "€" + v.toFixed(2);
const pct = (v: number | null) => (v == null ? "—" : (v >= 0 ? "+" : "") + (v * 100).toFixed(2) + "%");
const dayBefore = (d: string) => new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
const round = (v: number) => Number(v.toPrecision(8));

/** The saved file, with `armed`: the day the portfolios were switched on (they start on the first trading day after it). */
type Saved = PlansState & { armed?: string };

async function main(): Promise<number> {
  const config = await loadPortfolioConfig(), { prices, status } = await loadMarkets();
  const plans = config.plans.filter(p => !p.reference);
  const settings: PlanSettings = { ...DEFAULT_SETTINGS, monthly: config.monthly, etfCost: config.etfCost, cryptoFee: config.cryptoFee, cryptoSlippage: config.cryptoSlippage, trendDays: config.trendDays };
  const state = await loadJson<Saved>(join(DIR, "allocations.json"), emptyPlans());
  const log = await loadJson<PlanTrade[]>(join(DIR, "allocations-trades.json"), []);
  const needed = [...new Set(plans.flatMap(p => Object.keys(p.weights)))], notes: string[] = [];
  const missing = needed.filter(a => !prices[a]);
  if (missing.length) { console.error(`No prices yet for: ${missing.join(", ")}. Run \`npm run markets\` first.`); return 1; }
  // The last day every needed market was successfully checked for: the day before the oldest check.
  const checked = needed.map(a => status[ASSETS.find(x => x.key === a)!.ticker]?.checked ?? null);
  if (checked.some(c => !c)) { console.error("data/markets/status.json doesn't say when the markets were last checked. Run `npm run markets` first."); return 1; }
  const through = dayBefore((checked as string[]).sort()[0] > today ? today : (checked as string[]).sort()[0]);
  for (const a of needed) { const p = status[ASSETS.find(x => x.key === a)!.ticker]; if (p?.problem) notes.push(`${a}: last update failed (${p.problem}); trading only up to ${through}.`); }

  const btcLast = prices.bitcoin.dates[prices.bitcoin.dates.length - 1];
  const armed = state.armed ?? (btcLast > through ? through : btcLast);
  const start = new Date(Date.parse(armed + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
  const r = advancePlans(state, prices, plans, KINDS, settings, start, through);
  const next: Saved = { ...r.state, armed };
  for (const p of next.plans) { p.value = p.value.map(round); p.index = p.index.map(round); }
  if (r.days.length || !state.armed) await saveJson(join(DIR, "allocations.json"), next);
  const tidy = (t: PlanTrade): PlanTrade => ({ ...t, price: round(t.price), units: Number(t.units.toPrecision(10)), amount: Number(t.amount.toFixed(4)), cost: Number(t.cost.toFixed(4)) });
  if (r.trades.length) await saveJson(join(DIR, "allocations-trades.json"), [...log, ...r.trades.map(tidy)]);

  const lines = [`## Long-term paper portfolios, run on ${today}`];
  lines.push(r.days.length ? `Traded ${r.days[0]}${r.days.length > 1 ? ` to ${r.days[r.days.length - 1]}` : ""}: ${r.trades.length} trade${r.trades.length === 1 ? "" : "s"}.` : next.startDate ? `Nothing new (last day ${next.lastDate}, markets checked up to ${through}).` : `Switched on ${armed}. The portfolios start with the first €${settings.monthly} on the first day after it on which the funds trade.`);
  for (const n of [...notes, ...r.notes]) lines.push(`- ${n}`);
  if (next.plans.length) {
    lines.push("", "| Portfolio | Since | Put in | Worth | Gain | Worst drop | Trades |", "|---|---|---:|---:|---:|---:|---:|");
    for (const p of next.plans) { const s = planStats(next, p); lines.push(`| ${s.name} | ${s.since} | ${eur(s.contributed)} | ${eur(s.value)} | ${pct(s.gain)} | ${pct(s.mdd)} | ${s.trades} |`); }
  }
  await report(lines.join("\n"));
  for (const n of notes) console.log(`::warning::${n}`);
  return 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
