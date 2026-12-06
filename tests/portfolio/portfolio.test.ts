import { describe, expect, it } from "vitest";
import { advancePlans, checkPlan, emptyPlans, moneyWeighted, planDates, planStats, type Kinds, type Plan, type PlanSettings } from "../../src/portfolio/engine";
import { dropBadTicks, marketCsv, mergeMarket, parseMarketCsv, parseYahoo, totalReturn, type MarketSeries } from "../../src/portfolio/markets";
import type { Closes } from "../../src/paper/types";
import { dates, randomWalk } from "../helpers";

const KINDS: Kinds = { world: "etf", bonds: "etf", bitcoin: "crypto", ethereum: "crypto" };
const FREE: PlanSettings = { monthly: 100, etfCost: 0, cryptoFee: 0, cryptoSlippage: 0, trendDays: 50 };
const COSTS: PlanSettings = { monthly: 100, etfCost: 0.0015, cryptoFee: 0.0025, cryptoSlippage: 0.001, trendDays: 50 };
const weekday = (d: string) => { const w = new Date(d + "T00:00:00Z").getUTCDay(); return w !== 0 && w !== 6; };
/** Crypto has a close every day; a fund only on weekdays. */
const daily = (d: string[], closes: number[]): Closes => ({ dates: d, closes });
const fund = (d: string[], closes: number[]): Closes => { const keep = d.map((x, i) => (weekday(x) ? i : -1)).filter(i => i >= 0); return { dates: keep.map(i => d[i]), closes: keep.map(i => closes[i]) }; };
const flat = (n: number, v = 100) => new Array<number>(n).fill(v);
const STOCKS: Plan = { key: "stocks", name: "Stocks", weights: { world: 1 }, trend: false };
const MIX: Plan = { key: "mix", name: "Mix", weights: { world: 0.8, bitcoin: 0.2 }, trend: false };
const TREND: Plan = { key: "trend", name: "Mix with trend", weights: { world: 0.8, bitcoin: 0.2 }, trend: true };
const run = (prices: Record<string, Closes>, plans: Plan[], k: PlanSettings, start: string, through: string, state = emptyPlans()) => advancePlans(state, prices, plans, KINDS, k, start, through);

describe("the long-term portfolio engine", () => {
  const D = dates(800, "2024-01-01"), END = D[D.length - 1];

  it("adds the monthly amount on the first day of a month the funds trade, and charges costs", () => {
    const prices = { bitcoin: daily(D, flat(800)), world: fund(D, flat(800)) };
    const r = run(prices, [STOCKS], COSTS, "2024-01-01", "2024-03-31");
    const p = r.state.plans[0];
    expect(p.startDate).toBe("2024-01-01"); // a Monday
    // 1 June 2024 is a Saturday: June's contribution waits for Monday the 3rd.
    const later = run(prices, [STOCKS], COSTS, "2024-01-01", "2024-06-30");
    expect(later.trades.map(t => t.date)).toEqual(["2024-01-01", "2024-02-01", "2024-03-01", "2024-04-01", "2024-05-01", "2024-06-03"]);
    expect(p.contributed).toBe(300);
    expect(p.units.world).toBeCloseTo(3 * 0.9985, 10);
    expect(p.value[p.value.length - 1]).toBeCloseTo(299.55, 8);
    expect(p.costs).toBeCloseTo(0.45, 10);
    // With flat prices the only thing that moves a euro's growth is the cost of investing it.
    expect(p.index[0]).toBeCloseTo(0.9985, 10);
    expect(p.value).toHaveLength(r.state.dates.length);
    expect(planStats(r.state, p)).toMatchObject({ contributed: 300, trades: 3, since: "2024-01-01" });
  });

  it("keeps money and value in step: flat prices and no costs give back exactly what was put in", () => {
    const prices = { bitcoin: daily(D, flat(800, 50000)), world: fund(D, flat(800)) };
    const r = run(prices, [MIX, TREND], FREE, "2024-01-01", END);
    for (const p of r.state.plans) {
      expect(p.value[p.value.length - 1]).toBeCloseTo(p.contributed, 6);
      expect(p.index.every(v => Math.abs(v - 1) < 1e-9)).toBe(true);
      expect(planStats(r.state, p).irr).toBeCloseTo(0, 6);
    }
    // A flat Bitcoin is never above its average, so the trend plan's crypto share waits in cash.
    const t = r.state.plans[1];
    expect(t.inCrypto).toBe(false);
    expect(t.units.bitcoin).toBeUndefined();
    expect(t.cash).toBeCloseTo(t.contributed * 0.2, 6);
  });

  it("brings the mix back to its weights on the first trading day of each year", () => {
    const btc = D.map((_, i) => 50000 * 1.004 ** i); // Bitcoin runs away from the 20% it was given
    const prices = { bitcoin: daily(D, btc), world: fund(D, flat(800)) };
    const r = run(prices, [MIX], FREE, "2024-01-01", "2025-01-01");
    const share = (state: typeof r.state, day: string) => { const p = state.plans[0], i = planDates(state, p).indexOf(day), b = btc[D.indexOf(day)]; return { i, p, btcShare: (p.units.bitcoin ?? 0) * b / p.value[i] }; };
    const before = run(prices, [MIX], FREE, "2024-01-01", "2024-12-31");
    expect(share(before.state, "2024-12-31").btcShare).toBeGreaterThan(0.3);
    expect(share(r.state, "2025-01-01").btcShare).toBeCloseTo(0.2, 6);
    expect(r.trades.filter(t => t.reason === "Yearly rebalance").map(t => `${t.date} ${t.side} ${t.asset}`)).toEqual(["2025-01-01 sell bitcoin", "2025-01-01 buy world"]);
    // Rebalancing moves money around; it doesn't make or lose any (no costs here).
    const v = r.state.plans[0].value, n = v.length, growth = (btc[D.indexOf("2025-01-01")] / btc[D.indexOf("2024-12-31")] - 1) * share(before.state, "2024-12-31").btcShare;
    expect(v[n - 1]).toBeCloseTo(v[n - 2] * (1 + growth) + 100, 4);
  });

  it("the trend rule decides from the close before and trades at the next one", () => {
    // Bitcoin climbs for 300 days, then falls 3% a day.
    const btc = D.map((_, i) => (i < 300 ? 100 * 1.005 ** i : 100 * 1.005 ** 299 * 0.97 ** (i - 299)));
    const prices = { bitcoin: daily(D, btc), world: fund(D, flat(800)) };
    const r = run(prices, [TREND], COSTS, D[100], D[400]);
    const sells = r.trades.filter(t => t.side === "sell" && t.asset === "bitcoin" && !/rebalance/i.test(t.reason));
    expect(sells).toHaveLength(1);
    // The first close below the 50-day average, and the sale one day later at that day's close.
    let cross = 300;
    for (; cross < 400; cross++) { const avg = btc.slice(cross - 49, cross + 1).reduce((s, v) => s + v, 0) / 50; if (btc[cross] <= avg) break; }
    expect(sells[0].date).toBe(D[cross + 1]);
    expect(sells[0].price).toBe(btc[cross + 1]);
    const p = r.state.plans[0];
    expect(p.inCrypto).toBe(false);
    expect(p.cash).toBeGreaterThan(0);
    // Afterwards the crypto share of each contribution waits in cash: no more Bitcoin purchases.
    expect(r.trades.filter(t => t.asset === "bitcoin" && t.side === "buy" && t.date > sells[0].date)).toHaveLength(0);
  });

  it("never looks ahead, and carries on exactly where it stopped", () => {
    const btc = randomWalk(800, 7, 30000, 0.035), world = randomWalk(800, 9, 80, 0.01);
    const prices = { bitcoin: daily(D, btc), world: fund(D, world) }, plans = [STOCKS, MIX, TREND];
    const whole = run(prices, plans, COSTS, D[60], D[700]);
    // Prices cut off at day 400 give the same first 400 days.
    const cut = { bitcoin: daily(D.slice(0, 401), btc.slice(0, 401)), world: fund(D.slice(0, 401), world.slice(0, 401)) };
    const part = run(cut, plans, COSTS, D[60], D[400]);
    for (const p of part.state.plans) expect(whole.state.plans.find(x => x.key === p.key)!.value.slice(0, p.value.length)).toEqual(p.value);
    // Carrying on from the saved state gives the same end as one long run, and running again changes nothing.
    const rest = run(prices, plans, COSTS, D[60], D[700], part.state);
    expect(rest.state).toEqual(whole.state);
    expect([...part.trades, ...rest.trades]).toEqual(whole.trades);
    expect(run(prices, plans, COSTS, D[60], D[700], rest.state).days).toEqual([]);
    // The settings a plan started with stay with it.
    const changed = run(prices, plans, { ...COSTS, monthly: 500 }, D[60], D[700], part.state);
    expect(changed.state.plans[0].contributed).toBe(whole.state.plans[0].contributed);
  });

  it("starts a plan only on a day all its markets trade, and a plan added later starts fresh", () => {
    const prices = { bitcoin: daily(D, flat(800, 50000)), world: fund(D, flat(800)) };
    const sat = "2024-06-01"; // a Saturday
    const r = run(prices, [MIX], FREE, sat, "2024-06-30");
    expect(r.state.startDate).toBe("2024-06-03");
    expect(r.state.dates[0]).toBe("2024-06-03");
    const more = run(prices, [MIX, STOCKS], FREE, sat, "2024-07-31", r.state);
    const late = more.state.plans.find(p => p.key === "stocks")!;
    expect(late.startDate).toBe("2024-07-01");
    expect(late.contributed).toBe(100);
    expect(planDates(more.state, late)[0]).toBe("2024-07-01");
    expect(more.state.plans[0].contributed).toBe(200);
  });

  it("checks a plan's weights", () => {
    expect(checkPlan(MIX, KINDS)).toEqual([]);
    expect(checkPlan({ ...MIX, weights: { world: 0.8, bitcoin: 0.3 } }, KINDS)).toHaveLength(1);
    expect(checkPlan({ ...MIX, weights: { world: 0.5, gold: 0.5 } }, KINDS)[0]).toMatch(/unknown asset/);
    expect(checkPlan({ ...STOCKS, trend: true }, KINDS)[0]).toMatch(/crypto part/);
  });

  it("works out what the saver's own money earned", () => {
    expect(moneyWeighted([{ day: 0, eur: 100 }], 110, 365.25)).toBeCloseTo(0.1, 6);
    expect(moneyWeighted([{ day: 0, eur: 100 }, { day: 365.25, eur: 100 }], 100 * 1.05 ** 2 + 100 * 1.05, 730.5)).toBeCloseTo(0.05, 6);
    expect(moneyWeighted([], 100, 10)).toBeNull();
  });
});

describe("the market files", () => {
  const T = (d: string, h = 8) => Date.parse(`${d}T0${h}:00:00Z`) / 1000;
  const yahoo = (ts: number[], close: (number | null)[], extra: object = {}) => ({ chart: { result: [{ meta: { currency: "EUR", gmtoffset: 3600 }, timestamp: ts, indicators: { quote: [{ close }] }, ...extra }] } });

  it("reads Yahoo's answer: finished days only, gaps skipped, dividends on their day", () => {
    const s = parseYahoo(yahoo([T("2026-12-01"), T("2026-12-02"), T("2026-12-03"), T("2026-12-04")], [65.1, null, 64.900001525, 65.3], { events: { dividends: { a: { amount: 0.42, date: T("2026-12-03") } } } }), "etf", "2026-12-04");
    expect(s).toEqual({ dates: ["2026-12-01", "2026-12-03"], closes: [65.1, 64.9], divs: [0, 0.42] });
    expect(() => parseYahoo({ chart: { result: null, error: { code: "Not Found" } } }, "etf", "2026-12-04")).toThrow();
    expect(() => parseYahoo({ chart: { result: [{ meta: { currency: "USD" }, timestamp: [1], indicators: { quote: [{ close: [1] }] } }] } }, "etf", "2026-12-04")).toThrow(/USD/);
  });

  it("drops a fund's obviously wrong day, but never a crypto day", () => {
    const s: MarketSeries = { dates: dates(5, "2026-01-05"), closes: [100, 101, 60, 100.5, 102], divs: [0, 0, 0, 0, 0] };
    expect(dropBadTicks(s).closes).toEqual([100, 101, 100.5, 102]);
    const fall: MarketSeries = { ...s, closes: [100, 101, 80, 79, 81] }; // a real fall stays
    expect(dropBadTicks(fall).closes).toEqual(fall.closes);
    const ts = s.dates.map(d => T(d, 0));
    expect(parseYahoo(yahoo(ts, s.closes), "crypto", "2027-01-01").closes).toEqual(s.closes);
    expect(parseYahoo(yahoo(ts, s.closes), "etf", "2027-01-01").closes).toEqual([100, 101, 100.5, 102]);
  });

  it("only ever extends a saved file and refuses prices that don't match it", () => {
    const saved: MarketSeries = { dates: ["2026-01-05", "2026-01-06"], closes: [100, 101], divs: [0, 0] };
    const m = mergeMarket(saved, { dates: ["2026-01-06", "2026-01-07"], closes: [101.2, 102], divs: [0, 0.5] });
    expect(m).toEqual({ series: { dates: ["2026-01-05", "2026-01-06", "2026-01-07"], closes: [100, 101, 102], divs: [0, 0, 0.5] }, added: 1, problem: null });
    expect(mergeMarket(saved, { dates: ["2026-01-06", "2026-01-07"], closes: [50.5, 51], divs: [0, 0] })).toMatchObject({ added: 0, series: saved });
    expect(mergeMarket(saved, { dates: ["2026-01-06", "2026-01-07"], closes: [50.5, 51], divs: [0, 0] }).problem).toMatch(/don't match/);
    expect(parseMarketCsv(marketCsv(m.series))).toEqual(m.series);
    expect(marketCsv(m.series)).toBe("date,close,dividend\n2026-01-05,100,\n2026-01-06,101,\n2026-01-07,102,0.5\n");
  });

  it("reinvests dividends", () => {
    // The price falls by the 2 it pays out: with the dividend reinvested the holder has lost nothing.
    const tr = totalReturn({ dates: ["2026-01-05", "2026-01-06", "2026-01-07"], closes: [100, 98, 98], divs: [0, 2, 0] });
    expect(tr.closes[2] / tr.closes[0]).toBeCloseTo(1, 12);
    expect(tr.closes[0]).toBe(100);
    // A day's value never changes when later days are added (a paper portfolio must keep its dividends).
    const longer = totalReturn({ dates: ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"], closes: [100, 98, 98, 95], divs: [0, 2, 0, 3] });
    expect(longer.closes.slice(0, 3)).toEqual(tr.closes);
    expect(longer.closes[3]).toBeCloseTo(100, 10);
    const acc = totalReturn({ dates: ["2026-01-05", "2026-01-06"], closes: [100, 103], divs: [0, 0] });
    expect(acc.closes).toEqual([100, 103]);
  });
});
