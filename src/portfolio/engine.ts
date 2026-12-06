/**
 * The long-term portfolios: a fixed mix of funds and crypto, a contribution every month, a rebalance once a
 * year, and optionally a trend rule on the crypto part. Fake money, real daily closes. Pure functions (no
 * network, no files, no clock), so the backtest over past years and the nightly paper portfolios run exactly
 * the same code, one day at a time.
 *
 * How a day works:
 *  1. Trend rule (plans that use it): the crypto part is held only while Bitcoin's close was above its 50-day
 *     average at the close BEFORE this one; otherwise the crypto part waits in cash. Decided after one close,
 *     traded at the next, like every rule in this app.
 *  2. Contribution: on the first day of a month on which every fund in the plan traded, the monthly amount
 *     is added and spent by the plan's weights (the crypto share waits in cash if the rule says so).
 *  3. Rebalance: on the first such day of each new calendar year, everything is brought back to the weights.
 *
 * Costs, taken on every purchase and sale: funds `etfCost` (broker fee plus half the buy/sell spread), crypto
 * `cryptoFee` plus `cryptoSlippage` (the same as paper trading). The funds' own yearly fees are already in
 * their prices. Taxes are not modelled; cash earns nothing.
 */
import { maxDrawdown, sma } from "../analysis/indicators";
import type { Closes } from "../paper/types";

export interface Plan {
  key: string;
  name: string;
  /** Target weights by asset key (see markets.ts), adding up to 1. */
  weights: Record<string, number>;
  /** Hold the crypto part only while Bitcoin is above its trend average. */
  trend: boolean;
}

export interface PlanSettings {
  /** Euros added on the first trading day of each month. */
  monthly: number;
  /** Cost of buying or selling a fund, as a fraction of the amount (0.0015 = 0.15%). */
  etfCost: number;
  cryptoFee: number;
  cryptoSlippage: number;
  /** The trend rule's average, in days. */
  trendDays: number;
}

export const DEFAULT_SETTINGS: PlanSettings = { monthly: 100, etfCost: 0.0015, cryptoFee: 0.0025, cryptoSlippage: 0.001, trendDays: 50 };

/** Which assets are crypto (traded every day, costlier, and subject to the trend rule). */
export type Kinds = Record<string, "etf" | "crypto">;

export interface PlanState {
  key: string;
  name: string;
  weights: Record<string, number>;
  trend: boolean;
  /** Settings locked in when the plan started, so its record stays comparable. */
  settings: PlanSettings;
  /** The first day (its first contribution). */
  startDate: string;
  /** Units held per asset. */
  units: Record<string, number>;
  /** Euros waiting in cash: the crypto part while the trend rule keeps it out. */
  cash: number;
  /** Whether the crypto part is in the market (always true without the trend rule). */
  inCrypto: boolean;
  contributed: number;
  /** Euros lost to trading costs so far. */
  costs: number;
  trades: number;
  /** The month of the last contribution (YYYY-MM) and the year of the last rebalance. */
  lastMonth: string;
  lastYear: number;
  /** After each day from startDate on: the value in euros, and the growth of one euro that was in from the start (1 = no change; contributions don't move it). */
  value: number[];
  index: number[];
}

export interface PlansState {
  version: 1;
  startDate: string | null;
  lastDate: string | null;
  /** Every day so far, oldest first. */
  dates: string[];
  plans: PlanState[];
  /** The newest close of each asset, for showing what is held. */
  marks: Record<string, number>;
}

export interface PlanTrade { date: string; plan: string; asset: string; side: "buy" | "sell"; price: number; units: number; amount: number; cost: number; reason: string }

export const emptyPlans = (): PlansState => ({ version: 1, startDate: null, lastDate: null, dates: [], plans: [], marks: {} });

export function checkPlan(p: Plan, kinds: Kinds): string[] {
  const out: string[] = [], w = Object.entries(p.weights ?? {});
  if (!p.key || !/^[a-z0-9-]+$/.test(p.key)) out.push("a plan's key must be lower-case letters, digits and dashes");
  if (!w.length || w.some(([, v]) => !(v > 0 && v <= 1))) out.push(`${p.key}: weights must be fractions above 0`);
  else if (Math.abs(w.reduce((s, [, v]) => s + v, 0) - 1) > 1e-6) out.push(`${p.key}: weights must add up to 1`);
  for (const [a] of w) if (!kinds[a]) out.push(`${p.key}: unknown asset "${a}"`);
  if (p.trend && !w.some(([a]) => kinds[a] === "crypto")) out.push(`${p.key}: the trend rule needs a crypto part`);
  return out;
}

export interface PlansAdvance { state: PlansState; trades: PlanTrade[]; days: string[]; notes: string[] }

/** The index of the first date after `d` (or, with `orOn`, on or after it). */
const firstAfter = (dates: readonly string[], d: string, orOn = false) => { let lo = 0, hi = dates.length; while (lo < hi) { const m = (lo + hi) >> 1; if (dates[m] < d || (!orOn && dates[m] === d)) lo = m + 1; else hi = m; } return lo; };

/**
 * Runs every day after `state.lastDate` (or from `start` the first time) up to `through`, oldest first.
 * `prices` are daily closes per asset, funds with dividends reinvested; the calendar is Bitcoin's (every day).
 * A plan added to `plans` later starts on its first possible contribution day. Returns a new state.
 */
export function advancePlans(state0: PlansState, prices: Readonly<Record<string, Closes>>, plans: readonly Plan[], kinds: Kinds, settings: PlanSettings, start: string, through: string): PlansAdvance {
  const state: PlansState = structuredClone(state0), trades: PlanTrade[] = [], days: string[] = [], notes: string[] = [];
  const btc = prices.bitcoin;
  if (!btc?.dates.length) return { state, trades, days, notes: ["no Bitcoin prices (they are the calendar)"] };
  const at = Object.fromEntries(Object.entries(prices).map(([a, p]) => [a, new Map(p.dates.map((d, i) => [d, p.closes[i]] as const))]));
  const avg = new Map<number, (number | null)[]>();
  const trendAvg = (n: number) => { let v = avg.get(n); if (!v) avg.set(n, v = sma(btc.closes, n)); return v; };
  const cost = (asset: string, k: PlanSettings) => (kinds[asset] === "crypto" ? 1 - (1 - k.cryptoFee) * (1 - k.cryptoSlippage) : k.etfCost);
  const mark: Record<string, number> = { ...state.marks };

  for (let i = state.lastDate ? firstAfter(btc.dates, state.lastDate) : firstAfter(btc.dates, start, true); i < btc.dates.length; i++) {
    const date = btc.dates[i];
    if (date > through) break;
    const traded = (a: string) => at[a]?.get(date) != null;
    for (const a of Object.keys(prices)) { const v = at[a].get(date); if (v != null) mark[a] = v; }
    const month = date.slice(0, 7), year = Number(date.slice(0, 4));
    let any = false;

    for (const plan of plans) {
      let p = state.plans.find(x => x.key === plan.key);
      const assets = Object.keys((p ?? plan).weights);
      const funds = assets.filter(a => kinds[a] !== "crypto"), crypto = assets.filter(a => kinds[a] === "crypto");
      // A day counts for a plan when every fund it holds traded (a weekday that isn't a holiday) and its crypto has a price.
      const open = funds.every(traded) && crypto.every(traded);
      if (!p) {
        if (!open || assets.some(a => mark[a] == null)) continue;
        p = { key: plan.key, name: plan.name, weights: { ...plan.weights }, trend: plan.trend, settings: { ...settings }, startDate: date, units: {}, cash: 0, inCrypto: true, contributed: 0, costs: 0, trades: 0, lastMonth: "", lastYear: year, value: [], index: [] };
        state.plans.push(p);
      }
      const k = p.settings, w = p.weights;
      const buy = (a: string, eur: number, reason: string) => {
        if (!(eur > 1e-9)) return;
        const c = cost(a, k), units = eur * (1 - c) / mark[a];
        p!.units[a] = (p!.units[a] ?? 0) + units; p!.costs += eur * c; p!.trades++;
        trades.push({ date, plan: p!.key, asset: a, side: "buy", price: mark[a], units, amount: eur, cost: eur * c, reason });
      };
      const sell = (a: string, units: number, reason: string): number => {
        if (!(units > 1e-12)) return 0;
        const c = cost(a, k), gross = units * mark[a];
        p!.units[a] = (p!.units[a] ?? 0) - units; if (p!.units[a] < 1e-12) delete p!.units[a];
        p!.costs += gross * c; p!.trades++;
        trades.push({ date, plan: p!.key, asset: a, side: "sell", price: mark[a], units, amount: gross * (1 - c), cost: gross * c, reason });
        return gross * (1 - c);
      };
      const cryptoWeight = crypto.reduce((s, a) => s + w[a], 0);
      const worth = () => p!.cash + Object.entries(p!.units).reduce((s, [a, u]) => s + u * mark[a], 0);
      const before = p.value.length ? p.value[p.value.length - 1] : 0;
      let added = 0;

      // 1. The trend rule, from the close before this one.
      if (p.trend && crypto.every(traded)) {
        const a = trendAvg(k.trendDays)[i - 1], want = a != null && btc.closes[i - 1] > a;
        const why = a == null ? "Not enough history for the average yet" : `Bitcoin's close was ${want ? "above" : "not above"} its ${k.trendDays}-day average`;
        if (!want && p.inCrypto) { for (const c of crypto) p.cash += sell(c, p.units[c] ?? 0, why); p.inCrypto = false; }
        else if (want && !p.inCrypto) { const pot = p.cash; p.cash = 0; for (const c of crypto) buy(c, pot * w[c] / cryptoWeight, why); p.inCrypto = true; }
      }
      // 2. The monthly contribution.
      if (open && month !== p.lastMonth) {
        added = k.monthly; p.contributed += added; p.lastMonth = month;
        for (const a of assets) { if (kinds[a] === "crypto" && !p.inCrypto) p.cash += added * w[a]; else buy(a, added * w[a], "Monthly contribution"); }
      }
      // 3. The yearly rebalance, back to the weights.
      if (open && year !== p.lastYear) {
        p.lastYear = year;
        const total = worth(), pool: number[] = [0];
        const cur = (a: string) => (p!.units[a] ?? 0) * mark[a];
        // The crypto part as one block while the rule keeps it in cash.
        if (!p.inCrypto && cryptoWeight) { const target = total * cryptoWeight; pool[0] += p.cash - target; p.cash = target; }
        const live = assets.filter(a => p!.inCrypto || kinds[a] !== "crypto");
        for (const a of live) { const over = cur(a) - total * w[a]; if (over > total * 1e-4) pool[0] += sell(a, over / mark[a], "Yearly rebalance"); }
        const short = live.map(a => [a, Math.max(0, total * w[a] - cur(a))] as const), need = short.reduce((s, [, v]) => s + v, 0);
        if (pool[0] > 1e-9 && need > 0) for (const [a, v] of short) buy(a, pool[0] * v / need, "Yearly rebalance");
        else p.cash += pool[0]; // what the sales didn't cover comes out of the cash block; a leftover cent waits in it
      }
      const v = worth();
      p.value.push(v);
      p.index.push(p.index.length ? (before > 0 ? p.index[p.index.length - 1] * (v - added) / before : p.index[p.index.length - 1]) : added > 0 ? v / added : 1);
      any = true;
    }
    if (!any && !state.dates.length) continue; // before the first plan could start
    state.dates.push(date); days.push(date);
    state.lastDate = date;
    if (!state.startDate) state.startDate = date;
  }
  state.marks = mark;
  return { state, trades, days, notes };
}

/** A plan's days: its values belong to the last `value.length` of the state's dates. */
export const planDates = (state: PlansState, p: PlanState) => state.dates.slice(state.dates.length - p.value.length);

export interface PlanStats {
  key: string;
  name: string;
  since: string;
  contributed: number;
  value: number;
  /** Value against money put in (0.2 = 20% more than was contributed). */
  gain: number;
  /** The yearly growth of a euro that was in from the start (time-weighted). */
  cagr: number;
  /** The yearly rate the contributions actually earned (money-weighted): what the saver experienced. */
  irr: number | null;
  /** The worst fall from a high of that euro, as a negative fraction. */
  mdd: number;
  trades: number;
  costs: number;
}

/** The yearly rate at which the monthly contributions grow to the final value (bisection on the daily cash flows). */
export function moneyWeighted(flows: readonly { day: number; eur: number }[], value: number, lastDay: number): number | null {
  if (!flows.length || !(value > 0)) return null;
  const f = (rate: number) => flows.reduce((s, x) => s + x.eur * (1 + rate) ** ((lastDay - x.day) / 365.25), 0) - value;
  let lo = -0.99, hi = 10;
  if (f(lo) > 0 || f(hi) < 0) return null;
  for (let k = 0; k < 80; k++) { const m = (lo + hi) / 2; if (f(m) > 0) hi = m; else lo = m; }
  return (lo + hi) / 2;
}

const dayNo = (d: string) => Math.round(Date.parse(d + "T00:00:00Z") / 864e5);

export function planStats(state: PlansState, p: PlanState): PlanStats {
  const dates = planDates(state, p), n = p.value.length, value = n ? p.value[n - 1] : 0;
  // The contributions are read back from the record: the value jumps by them, the index doesn't.
  const flows: { day: number; eur: number }[] = [];
  for (let t = 0; t < n; t++) {
    const added = t ? p.value[t] - p.value[t - 1] * p.index[t] / p.index[t - 1] : p.settings.monthly;
    if (added > p.settings.monthly / 2) flows.push({ day: dayNo(dates[t]), eur: p.settings.monthly });
  }
  const days = n ? dayNo(dates[n - 1]) - dayNo(dates[0]) + 1 : 0, final = n ? p.index[n - 1] : 1;
  return {
    key: p.key, name: p.name, since: p.startDate, contributed: p.contributed, value, gain: p.contributed ? value / p.contributed - 1 : 0,
    cagr: days > 0 && final > 0 ? final ** (365.25 / days) - 1 : 0, irr: n ? moneyWeighted(flows, value, dayNo(dates[n - 1])) : null,
    mdd: n ? maxDrawdown([1, ...p.index]) : 0, trades: p.trades, costs: p.costs,
  };
}
