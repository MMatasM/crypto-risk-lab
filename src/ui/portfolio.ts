/**
 * The Portfolio view: how much crypto next to ordinary index funds? Simple mixes with €100 added every month,
 * on past years (public/data/portfolio/backtest.json, written by `npm run portfolio`) and as paper portfolios
 * that started fresh (public/paper/allocations.json, advanced every night). The words in the verdict are
 * built from the numbers in those files, so they can't drift apart.
 */
import { planDates, planStats, type PlansState, type PlanTrade } from "../portfolio/engine";
import type { BacktestRow, BacktestTable, PortfolioBacktestFile, PortfolioConfig } from "../portfolio/types";
import type { Boot } from "../research/phases";
import { equityChart, growthChart } from "./charts";
import { cls, esc, pc, stamp } from "./format";
import type { Actions, AppState } from "./state";

/** The files behind the view. `paper.armed` is the day the paper portfolios were switched on. */
export interface PortfolioData { backtest: PortfolioBacktestFile | null; config: PortfolioConfig | null; paper: (PlansState & { armed?: string }) | null; trades: PlanTrade[] }

const COLORS: Record<string, string> = { stocks: "var(--muted)", "s90-btc10": "var(--c1)", "s80-btc20": "var(--accent)", "s80-btc14-eth6": "var(--c2)", "s60-b30-btc10": "var(--c3)", bitcoin: "var(--warn)" };
const base = (key: string) => key.replace(/-trend$/, "");
const color = (key: string) => COLORS[base(key)] ?? "var(--ink)";
const ASSET_NAMES: Record<string, string> = { world: "World stocks", allworld: "All-World stocks", sp500: "S&P 500", europe: "Europe 600", bonds: "Short euro bonds", bitcoin: "Bitcoin", ethereum: "Ethereum" };

const money = (v: number) => "€" + Math.round(v).toLocaleString("en-IE");
const money2 = (v: number) => "€" + v.toLocaleString("en-IE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (d: string | null | undefined) => (d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—");
const monthYear = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const sure = (b: Boot | null | undefined) => (b?.lo == null || b.hi == null ? 0 : b.lo > 0 ? 1 : b.hi < 0 ? -1 : 0);
const pts = (v: number) => (v > 0 ? "+" : v < 0 ? "-" : "") + Math.abs(v * 100).toFixed(1);
const range = (b: Boot) => (b.lo == null || b.hi == null ? "" : `${pts(b.lo)} to ${pts(b.hi)}`);
const edge = (b: Boot | null) => (b == null ? `<span class="muted">—</span>` : `<span class="${sure(b) > 0 ? "up" : sure(b) < 0 ? "down" : ""}">${pts(b.mean)}</span> <span class="muted band">${range(b)}</span>`);
const ret = (v: number | null) => (v == null ? `<span class="muted">—</span>` : `<span class="${cls(v)}">${pc(v, 0)}</span>`);
const swatch = (key: string) => `<span class="swatch" style="background:${color(key)}"></span>`;

/** Remembered while the page is open, so a redraw doesn't close the block. */
let yearsOpen = false;

/** What the past shows, in sentences built from the two backtests. */
function verdict(f: PortfolioBacktestFile): string {
  const long = f.tests[0], later = f.tests[1] ?? null;
  const row = (t: BacktestTable | null, key: string) => t?.rows.find(r => r.key === key) ?? null;
  const s = row(long, "stocks"), a = row(long, "s90-btc10"), b = row(long, "s80-btc20"), btc = row(long, "bitcoin");
  if (!s || !a) return "";
  const a2 = row(later, "s90-btc10"), s2 = row(later, "stocks");
  const won = sure(a.edgeStocks) > 0, won2 = a2 ? sure(a2.edgeStocks) > 0 : null;
  const title = won && won2 === false ? `A small Bitcoin share raised past returns, but since ${later!.from.slice(0, 4)} the gain is within luck`
    : won ? "A small Bitcoin share raised past returns" : "Adding Bitcoin made no difference beyond luck";
  const p1 = `Saving €${f.settings.monthly} a month since ${monthYear(long.from)} (${money(s.contributed)} put in): world stocks alone grew to ${money(s.value)}, with 10% in Bitcoin to ${money(a.value)}${b ? `, with 20% to ${money(b.value)}` : ""}.${a.edgeStocks ? ` Per year the 90/10 mix grew ${Math.abs(a.edgeStocks.mean * 100).toFixed(1)} points ${a.edgeStocks.mean >= 0 ? "faster" : "slower"} than stocks alone (95% range ${range(a.edgeStocks)}).` : ""}`;
  const p2 = a2 && s2 && a2.edgeStocks ? `Started in ${later!.from.slice(0, 4)} instead, the same mix reached ${money(a2.value)} against ${money(s2.value)} for stocks alone: ${pts(a2.edgeStocks.mean)} points a year (range ${range(a2.edgeStocks)}), ${won2 ? "still more than luck would explain" : "which luck alone could explain"}. Most of the long-run gain came from Bitcoin's early years, and those can't be bought again.` : "";
  const p3 = `The worst drop hardly moved: ${pc(s.mdd, 0)} for stocks alone, ${pc(a.mdd, 0)} with 10% Bitcoin${b ? `, ${pc(b.mdd, 0)} with 20%` : ""}${btc ? ` (Bitcoin alone: ${pc(btc.mdd, 0)})` : ""}. With a small share, a Bitcoin crash costs a few points; the big drops came from stocks.`;
  // The trend rule: every trend plan against its twin, in both tests.
  const pairs = f.tests.flatMap(t => t.rows.filter(r => r.trend && !r.reference && r.edgeTwin).map(r => ({ r, twin: t.rows.find(x => x.key === base(r.key)) })).filter((x): x is { r: BacktestRow; twin: BacktestRow } => !!x.twin));
  let p4 = "";
  if (pairs.length) {
    const drop = pairs.map(x => (x.r.mdd - x.twin.mdd) * 100), cost = pairs.map(x => x.r.edgeTwin!.mean * 100);
    const real = pairs.filter(x => sure(x.r.edgeTwin) !== 0).length;
    const span = (v: number[], d = 0) => { const lo = Math.min(...v.map(Math.abs)), hi = Math.max(...v.map(Math.abs)); return lo.toFixed(d) === hi.toFixed(d) ? lo.toFixed(d) : `${lo.toFixed(d)} to ${hi.toFixed(d)}`; };
    const cheaper = cost.every(v => v <= 0), smaller = drop.every(v => v >= 0);
    p4 = `The trend rule (hold the crypto part only while Bitcoin is above its ${f.settings.trendDays}-day average) ${smaller ? `made the worst drop ${span(drop)} points smaller` : "didn't reliably make the worst drop smaller"} and ${cheaper ? `cost ${span(cost, 1)} points of growth a year` : "changed yearly growth by a little, in either direction"}; ${real ? `${real} of ${pairs.length} of those differences in growth are beyond luck` : "none of those differences in growth is beyond luck"}. It also trades several times a year, and taxes on those sales are not counted here.`;
  }
  const p5 = "What this supports: a broad, cheap stock fund did the steady work, and a small crypto share was a bet that has paid so far, sized so that losing most of it would cost little. It doesn't support a bigger share, or a timing rule, as a way to be safer. Past years are one history, not a forecast, and nothing here is advice.";
  return `<div class="verdict v-neutral"><div class="label">Backtest on real prices · ${day(long.from)} to ${day(long.to)} · after costs</div><h3>${esc(title)}</h3>${[p1, p2, p3, p4, p5].filter(Boolean).map(p => `<p>${esc(p)}</p>`).join("")}</div>`;
}

function testBlock(t: BacktestTable, f: PortfolioBacktestFile, trend: boolean): string {
  const shown = t.rows.filter(r => !r.reference || r.key === "bitcoin" || trend).filter(r => trend || !r.trend);
  const put = t.rows[0]?.contributed ?? 0;
  const table = `<div class="tablewrap"><table><tr><th>Portfolio</th><th class="r" title="What ${money(put)} of monthly savings had become on the last day">Worth at the end</th><th class="r" title="The yearly growth of a euro that was in from the first day">Per year</th><th class="r" title="The biggest fall from a high along the way">Worst drop</th><th class="r" title="How much faster it grew per year than 100% world stocks, in percentage points, with the 95% range (weeks reshuffled)">vs stocks alone</th>${trend ? `<th class="r" title="Against the same mix without the trend rule, in percentage points a year, with the 95% range">Rule vs no rule</th><th class="r" title="Share of days the crypto part waited in cash">Crypto in cash</th>` : ""}</tr>
    ${shown.map(r => `<tr><td>${swatch(r.key)}${r.key === "stocks" ? `<b>${esc(r.name)}</b>` : esc(r.name)}</td><td class="r num">${money(r.value)}</td><td class="r num">${ret(r.cagr)}</td><td class="r num">${pc(r.mdd, 0)}</td><td class="r num" style="white-space:nowrap">${edge(r.edgeStocks)}</td>${trend ? `<td class="r num" style="white-space:nowrap">${edge(r.edgeTwin)}</td><td class="r num">${r.cashShare == null ? `<span class="muted">—</span>` : (r.cashShare * 100).toFixed(0) + "%"}</td>` : ""}</tr>`).join("")}</table></div>`;
  const lines = t.chart.series.filter(s => base(s.key) !== "bitcoin" && (trend || !/-trend$/.test(s.key)));
  const chart = `<div class="chart">${growthChart(lines.map(s => ({ eq: s.eq, color: color(s.key), w: s.key === "stocks" ? 2.2 : 1.6, dash: /-trend$/.test(s.key) ? "5 3" : undefined })), t.chart.dates)}</div>
    <div class="legend">${lines.filter(s => !/-trend$/.test(s.key)).map(s => `<span><i style="background:${color(s.key)}"></i>${esc(s.name)}</span>`).join("")}${trend ? `<span class="muted">dashed: with the trend rule</span>` : ""}</div>`;
  const years = `<details class="more" id="pf-years"${yearsOpen ? " open" : ""}><summary>Year by year</summary>
    <h4>Growth in each calendar year</h4><div class="tablewrap"><table><tr><th>Portfolio</th>${t.years.map(y => `<th class="r">${y}</th>`).join("")}</tr>
      ${shown.map(r => `<tr><td style="white-space:nowrap">${swatch(r.key)}${esc(r.name)}</td>${r.years.map(v => `<td class="r num">${ret(v)}</td>`).join("")}</tr>`).join("")}</table></div>
    <h4>Worst drop within each year</h4><div class="tablewrap"><table><tr><th>Portfolio</th>${t.years.map(y => `<th class="r">${y}</th>`).join("")}</tr>
      ${shown.map(r => `<tr><td style="white-space:nowrap">${swatch(r.key)}${esc(r.name)}</td>${r.yearMdd.map(v => `<td class="r num">${v == null ? `<span class="muted">—</span>` : pc(v, 0)}</td>`).join("")}</tr>`).join("")}</table></div>
    <p class="note">The first and last years are part years. A year's growth is that of money already in the portfolio on 1 January; the monthly €${f.settings.monthly} doesn't count as growth.</p></details>`;
  return `<p class="note" style="margin:0 0 6px">€${f.settings.monthly} added on the first trading day of every month from ${day(t.from)} to ${day(t.to)} (${money(put)} in all), split by the weights; once a year, on the first trading day of January, the mix is brought back to its weights. "Per year" is the growth of a euro that was in from the start. Green or red in the last column${trend ? "s" : ""} only when the whole 95% range is on one side of zero.</p>
    ${table}<h4 style="margin:14px 0 4px">Growth of a euro that was in from the start (each step up the scale is the same percentage)</h4>${chart}${years}`;
}

function paperBlock(d: PortfolioData, monthly: number): string {
  const p = d.paper;
  const intro = `Fake money, real prices: the same mixes started fresh, with €${monthly} added on the first trading day of each month, updated by the nightly job. Nothing was backdated, so this record is short and stays honest.`;
  if (!p?.startDate) return `<div class="section"><h3>Paper portfolios (started fresh)</h3><p class="note">${intro}</p><p class="note">${p?.armed ? `Switched on ${day(p.armed)}. Each portfolio gets its first €${monthly} at the close of the first day after that on which the funds trade, and shows up here the night after.` : "Not switched on yet: the first nightly run starts them."}</p></div>`;
  const stats = p.plans.map(x => planStats(p, x)), n = p.dates.length;
  const table = `<div class="tablewrap"><table><tr><th>Portfolio</th><th class="r">Put in</th><th class="r">Worth</th><th class="r" title="Worth against the money put in">Gain</th><th class="r" title="The biggest fall from a high of a euro that was in from the start">Worst drop</th><th class="r">Trades</th><th class="r">Costs</th></tr>
    ${stats.map(s => `<tr><td>${swatch(s.key)}${s.key === "stocks" ? `<b>${esc(s.name)}</b>` : esc(s.name)}</td><td class="r num">${money2(s.contributed)}</td><td class="r num">${money2(s.value)}</td><td class="r num ${cls(s.gain)}">${pc(s.gain, 2)}</td><td class="r num">${pc(s.mdd, 1)}</td><td class="r num">${s.trades}</td><td class="r num">${money2(s.costs)}</td></tr>`).join("")}</table></div>`;
  const chart = n < 2 ? `<p class="note">The chart appears after the second day.</p>` : `<div class="chart">${equityChart(p.plans.map(x => ({ eq: x.index.map(v => v * 100), from: p.dates.indexOf(planDates(p, x)[0]), color: color(x.key), w: x.key === "stocks" ? 2.2 : 1.5, dash: x.trend ? "5 3" : undefined })), p.dates, 100)}</div>
    <p class="note">€100 that was in from the first day (the monthly additions don't move this line). Dashed: with the trend rule.</p>`;
  const waiting = p.plans.filter(x => x.trend && !x.inCrypto).length, trendPlans = p.plans.filter(x => x.trend).length;
  const now = trendPlans ? `<p class="note">Trend rule now: ${waiting === trendPlans ? "the crypto part of every trend-rule portfolio is waiting in cash (Bitcoin closed below its average)." : waiting ? `${waiting} of ${trendPlans} trend-rule portfolios have their crypto part in cash.` : "the crypto part is invested (Bitcoin closed above its average)."}</p>` : "";
  const log = d.trades.slice().reverse().slice(0, 40), names = Object.fromEntries(p.plans.map(x => [x.key, x.name]));
  const trades = log.length ? `<details class="more"><summary>Latest trades (${d.trades.length} so far)</summary><div class="tablewrap"><table class="log"><tr><th>Date</th><th>Portfolio</th><th>What</th><th>Side</th><th class="r">Amount</th><th class="r">Cost</th><th>Reason</th></tr>
    ${log.map(t => `<tr><td class="num" style="white-space:nowrap">${t.date}</td><td>${esc(names[t.plan] ?? t.plan)}</td><td style="white-space:nowrap">${esc(ASSET_NAMES[t.asset] ?? t.asset)}</td><td><span class="side ${t.side}">${t.side === "buy" ? "Buy" : "Sell"}</span></td><td class="r num">${money2(t.amount)}</td><td class="r num">${money2(t.cost)}</td><td class="reason">${esc(t.reason)}</td></tr>`).join("")}</table></div></details>` : "";
  return `<div class="section"><h3>Paper portfolios (started fresh)</h3><p class="note" style="margin:0 0 6px">${intro} Started ${day(p.startDate)}, ${n} day${n === 1 ? "" : "s"} so far, last close ${day(p.lastDate)}.${n < 250 ? " Far too short to say anything yet: watch that it behaves as described, and judge it in years." : ""}</p>${table}${chart}${now}${trades}</div>`;
}

function fundsBlock(f: PortfolioBacktestFile): string {
  const since = f.assets.find(a => a.since)?.since ?? f.tests[0]?.from;
  return `<div class="section"><h3>The markets behind it</h3>
    <div class="tablewrap"><table><tr><th>Fund or coin</th><th>What it holds</th><th>Prices from</th><th class="r" title="Growth per year over the period shown, dividends reinvested">Per year</th><th class="r">Worst drop</th></tr>
    ${f.assets.map(a => `<tr><td><b>${esc(a.name)}</b><br><span class="muted">${esc(a.ticker)}${a.isin ? " · " + esc(a.isin) : ""}${a.pays ? " · " + esc(a.pays) : ""}</span></td><td class="reason">${esc(a.holds)}</td><td class="num" style="white-space:nowrap">${day(a.from)}</td><td class="r num">${ret(a.cagr)}${a.since && a.since !== since ? `<br><span class="muted">since ${a.since.slice(0, 4)}</span>` : ""}</td><td class="r num">${a.mdd == null ? "—" : pc(a.mdd, 0)}</td></tr>`).join("")}</table></div>
    <p class="note">"Per year" and "worst drop" cover ${day(since)} to ${day(f.through)} unless a later start is shown, so funds with different starts can't be compared directly. The mixes above use the MSCI World fund for stocks (the longest history); the others are here to compare. All are UCITS funds sold to European savers, priced in euros.</p>
    <p class="note"><b>Where the prices come from, and the limits.</b> ${esc(f.source)}. It's free and needs no key, but it's unofficial: there's no guarantee it stays available, and now and then a day is wrong or missing. A fund's obviously wrong day is dropped, saved days are never rewritten, and a night without an answer just delays the paper portfolios. Fund prices are closing prices in Amsterdam or on Xetra; Bitcoin and Ethereum are daily closes in euros.</p>
    <p class="note"><b>Costs counted:</b> ${(f.settings.etfCost * 100).toFixed(2)}% of every fund purchase or sale (spread and a low-cost broker; a fixed fee per order would weigh more on €${f.settings.monthly}), and ${(f.settings.cryptoFee * 100).toFixed(2)}% fee plus ${(f.settings.cryptoSlippage * 100).toFixed(2)}% slippage for crypto. The funds' own yearly charges are already inside their prices. <b>Not counted:</b> taxes (sales made by the yearly rebalance or the trend rule can be taxable), and interest on cash, which is assumed to be zero.</p>
    <p class="note">The trend rule decides after a daily close and trades at the next one, and it switches the whole crypto part at once. The backtest was run once with these settings; none of them were tuned to look good.</p></div>`;
}

export function renderPortfolio(st: AppState, act: Actions) {
  const el = document.getElementById("portfolio")!;
  const v = st.portfolio, d = v.data;
  const head = `<div class="disc-head"><div><h2>Long-term portfolio${v.stale && v.at ? ` <span class="offline">Offline copy from ${stamp(v.at)}</span>` : ""}</h2>
    <div class="note">A different question from the rest of the app: not which coin, but how much crypto next to ordinary index funds, for someone saving a fixed amount every month. Simple mixes, tested on as many past years as the data allows and then followed with fake money.</div></div></div>`;
  const err = v.err ? `<div class="err">${esc(v.err)}</div>` : "";
  if (!d?.backtest) { el.innerHTML = head + err + `<div class="empty">${v.loading ? "Loading the portfolio results…" : "No portfolio results yet."}</div>`; return; }
  const f = d.backtest, t = f.tests.find(x => x.key === v.test) ?? f.tests[0];
  const chips = `<div class="chipbar" id="pf-test">${f.tests.map(x => `<button type="button" data-test="${esc(x.key)}" aria-pressed="${x.key === t.key}">${esc(x.title)}</button>`).join("")}<button type="button" id="pf-trend" aria-pressed="${v.trend}" title="Also show each mix with the Bitcoin trend rule on its crypto part">With the trend rule</button></div>`;
  el.innerHTML = head + err + verdict(f) + `<div class="section"><h3>The past: ${esc(t.title)}</h3>${chips}${testBlock(t, f, v.trend)}</div>` + paperBlock(d, d.config?.monthly ?? f.settings.monthly) + fundsBlock(f)
    + `<p class="note" style="margin-top:14px">Backtest through ${day(f.through)}; rerun with <code>npm run portfolio</code>.${v.at && !v.stale ? ` Loaded ${stamp(v.at)}.` : ""}</p>`;
  el.querySelectorAll<HTMLButtonElement>("[data-test]").forEach(b => (b.onclick = () => act.setPortfolio({ test: b.dataset.test! })));
  el.querySelector<HTMLButtonElement>("#pf-trend")!.onclick = () => act.setPortfolio({ trend: !v.trend });
  const y = el.querySelector<HTMLDetailsElement>("#pf-years");
  if (y) y.ontoggle = () => { yearsOpen = y.open; };
}
