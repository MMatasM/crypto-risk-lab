/**
 * The nightly summary: what the app shows under "Today" (public/data/today.json) and the short note posted to
 * the pinned GitHub issue "Nightly summary", which GitHub then emails. Pure function: no network, no files, no clock.
 *
 * A note is only posted when something meaningful happened:
 *  - a paper strategy traded (the weekly DCA buys are on a timetable and don't count),
 *  - a trend rule flipped for Bitcoin or Ethereum (close against its 50-day average, 20/50 crossover, MACD),
 *  - a tracked coin moved more than twice its usual daily move,
 *  - a step of the nightly run failed.
 */
import { rule, type Strategy } from "../analysis/backtest";
import { sma } from "../analysis/indicators";
import { BOOK_NAMES, portfolioBoard, type PortfolioState, type PortfolioTrade } from "../paper/portfolio";
import { board, curves, strategyName } from "../paper/summary";
import { MODEL_THRESHOLD, optionsFor } from "../paper/trader";
import type { Closes, PaperConfig, PaperState, PaperStrategy, PriceFile, TradeRecord } from "../paper/types";
import type { ScanFile } from "../scan/types";

/** The trend rules reported for the main coins, in this order. */
export const TREND_RULES: Exclude<Strategy, "dca" | "hold" | "rsi">[] = ["sma", "cross", "macd"];
/** The coins whose trend rules are reported. */
export const MAIN_COINS = ["bitcoin", "ethereum"];

export interface RuleToday {
  key: PaperStrategy;
  name: string;
  /** Whether the rule holds the coin after the newest close. */
  in: boolean;
  /** Whether that is different from the close it is compared with. */
  flipped: boolean;
}

export interface CoinToday {
  id: string;
  name: string;
  close: number;
  /** One-day return, as a fraction. */
  ret1: number | null;
  rules: RuleToday[];
  /** The model's 7-day chance of a rise and whether the paper "model" strategy holds on it (null without a forecast). */
  model: { p: number; in: boolean } | null;
}

export interface TodayFile {
  /** The daily close everything is from (UTC day). */
  date: string;
  /** The close it is compared with: normally the day before. */
  since: string | null;
  regime: {
    /** up = Bitcoin above its 50- and 200-day averages, down = below both, mixed = between them. */
    key: "up" | "down" | "mixed";
    title: string;
    text: string;
  };
  btc: { close: number; ret1: number | null; ret7: number | null; ret30: number | null; sma50: number | null; sma200: number | null; fromHigh: number };
  coins: CoinToday[];
  /** The weekly top-k portfolio: in the market or in cash. */
  portfolio: { invested: boolean; text: string } | null;
  /** What changed overnight, in plain words (empty on a quiet night). */
  changes: string[];
  /** The paper leaderboard in one line. */
  leaderboard: string;
  /** Steps of the nightly run that failed. */
  problems: string[];
}

export interface NightlyInput {
  /** Daily closes per coin (public/paper/prices.json): finished days only. */
  prices: PriceFile;
  config: PaperConfig;
  state: PaperState | null;
  trades: TradeRecord[];
  portfolio: PortfolioState | null;
  portfolioTrades: PortfolioTrade[];
  /** Tonight's scan (null when it failed or is older than the prices). */
  scan: ScanFile | null;
  /** The coins whose big moves are reported: the watchlist in public/data/scan/config.json. */
  tracked: string[];
  /** The model's 7-day chance of a rise per coin, made from the newest close (null when there is no forecast). */
  chance: Record<string, number> | null;
  /** The last close already reported (null the first time): trades and flips after it are new. */
  reported: string | null;
  /** Steps of the run that failed, in plain words. */
  problems: string[];
  /** Coin names, for coins the scan doesn't know. */
  names?: Record<string, string>;
  /** A link to the app, added at the end of the note. */
  link?: string;
  /** A GitHub login to mention, so the note is emailed whatever the watch settings are. */
  mention?: string;
}

export interface Nightly {
  today: TodayFile | null;
  /** The note for the GitHub issue (Markdown), or null when nothing meaningful happened. */
  comment: string | null;
  events: number;
}

const KNOWN: Record<string, string> = { bitcoin: "Bitcoin", ethereum: "Ethereum", ripple: "XRP", solana: "Solana", monero: "Monero" };
const title = (id: string) => id.replace(/(^|-)([a-z])/g, (_, a, b) => (a ? " " : "") + b.toUpperCase());
const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const money = (v: number) => "€" + (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-IE") : Math.abs(v) >= 1 ? v.toFixed(2) : v.toPrecision(4));
const pct = (v: number, d = 1) => { const s = (v * 100).toFixed(d); return (Number(s) > 0 ? "+" : "") + (Number(s) === 0 ? (0).toFixed(d) : s).replace("-", "−") + "%"; };
const ret = (c: readonly number[], i: number, n: number) => (i - n >= 0 && c[i - n] > 0 ? c[i] / c[i - n] - 1 : null);
/** Lower-cases the first letter, unless the word is an abbreviation (MACD, RSI). */
const lower = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const sig = (v: number | null) => (v == null ? null : Number(v.toPrecision(6)));

/** Whether each trend rule holds the coin after the close at index `i` (the decision it would trade on the next day). */
function ruleStates(p: Closes, i: number, config: PaperConfig): Record<string, boolean> {
  const c = p.closes.slice(0, i + 1), opt = optionsFor({ fee: config.fee, slippage: config.slippage, settings: config.settings }, 0);
  return Object.fromEntries(TREND_RULES.map(s => [s, rule(c, s, opt).want(c.length, false)]));
}

/** A flip in plain words: [now holds, now in cash]. */
const flipText = (k: PaperConfig["settings"]): Record<string, [string, string]> => ({
  sma: [`closed back above its ${k.smaLength}-day average (the rule holds it again)`, `closed below its ${k.smaLength}-day average (the rule goes to cash)`],
  cross: [`${k.fast}-day average crossed above the ${k.slow}-day (the rule holds it again)`, `${k.fast}-day average fell below the ${k.slow}-day (the rule goes to cash)`],
  macd: ["MACD rose above its signal line (the rule holds it again)", "MACD fell below its signal line (the rule goes to cash)"],
});

export function buildNightly(a: NightlyInput): Nightly {
  const btc = a.prices.bitcoin;
  if (!btc?.dates.length) {
    const comment = a.problems.length ? ["**The nightly run had problems**", ...a.problems.map(p => `- ${p}`), ...(a.mention ? ["", `cc @${a.mention}`] : [])].join("\n") : null;
    return { today: null, comment, events: a.problems.length };
  }
  const scanNames = new Map((a.scan?.coins ?? []).map(c => [c.id, c.name] as const));
  const name = (id: string) => scanNames.get(id) ?? a.names?.[id] ?? KNOWN[id] ?? title(id);
  const n = btc.dates.length - 1, date = btc.dates[n];
  // What tonight is compared with: the last close reported, or simply the day before.
  const since = a.reported && a.reported < date && btc.dates.includes(a.reported) ? a.reported : btc.dates[n - 1] ?? null;
  const settings = a.config.settings, threshold = settings.modelThreshold ?? MODEL_THRESHOLD;

  // The main coins and their trend rules.
  const coins: CoinToday[] = [], flips: string[] = [];
  for (const id of MAIN_COINS) {
    const p = a.prices[id];
    const i = p ? p.dates.indexOf(date) : -1;
    if (!p || i < 0) continue;
    const now = ruleStates(p, i, a.config), j = since ? p.dates.indexOf(since) : -1, was = j >= 0 ? ruleStates(p, j, a.config) : null;
    const rules: RuleToday[] = TREND_RULES.map(s => ({ key: s, name: strategyName(s, settings), in: now[s], flipped: !!was && was[s] !== now[s] }));
    for (const r of rules) if (r.flipped) flips.push(`${name(id)}: ${flipText(settings)[r.key][r.in ? 0 : 1]}`);
    const chance = a.chance?.[id];
    coins.push({ id, name: name(id), close: sig(p.closes[i])!, ret1: sig(ret(p.closes, i, 1)), rules, model: chance == null ? null : { p: chance, in: chance > threshold } });
  }

  // The market regime, from Bitcoin's two averages.
  const c = btc.closes, s50 = sma(c, 50)[n] ?? null, s200 = sma(c, 200)[n] ?? null;
  const above50 = s50 != null && c[n] > s50, above200 = s200 != null && c[n] > s200;
  const key: TodayFile["regime"]["key"] = s50 == null || s200 == null ? "mixed" : above50 && above200 ? "up" : !above50 && !above200 ? "down" : "mixed";
  const high = Math.max(...c.slice(Math.max(0, n - 364)));
  const gap = (avg: number | null) => (avg == null ? "too little history for" : `${(Math.abs(c[n] / avg - 1) * 100).toFixed(1)}% ${c[n] > avg ? "above" : "below"}`);
  const regime: TodayFile["regime"] = {
    key,
    title: key === "up" ? "Uptrend: Bitcoin is above its 50- and 200-day averages" : key === "down" ? "Downtrend: Bitcoin is below its 50- and 200-day averages" : `Mixed: Bitcoin is ${above50 ? "above" : "below"} its 50-day average and ${above200 ? "above" : "below"} its 200-day average`,
    text: `Bitcoin closed at ${money(c[n])}: ${gap(s50)} its 50-day average, ${gap(s200)} its 200-day average, ${pct(c[n] / high - 1, 0)} from its 1-year high.`,
  };

  // Paper trades since the last report. The weekly DCA buys are on a timetable, so they aren't news.
  const fresh = <T extends { date: string }>(list: readonly T[]) => list.filter(t => t.date <= date && (since ? t.date > since : t.date === date));
  const tradeLines: string[] = [];
  const mine = fresh(a.trades).filter(t => t.strategy !== "dca");
  for (const id of [...new Set(mine.map(t => t.coin))]) {
    const parts = (["sell", "buy"] as const).flatMap(side => {
      const list = [...new Set(mine.filter(t => t.coin === id && t.side === side).map(t => lower(strategyName(t.strategy, settings)).replace(/^model: .*/, "model")))];
      return list.length ? [`${side === "sell" ? "sold" : "bought"} (${list.join(", ")})`] : [];
    });
    tradeLines.push(`${name(id)}: ${parts.join("; ")}`);
  }
  const pf = fresh(a.portfolioTrades).filter(t => t.book === "topk");
  if (pf.length) {
    const list = (side: "buy" | "sell") => [...new Set(pf.filter(t => t.side === side).map(t => name(t.coin)))].join(", ");
    const bought = list("buy"), sold = list("sell");
    tradeLines.push(`Top-${a.config.portfolio?.k ?? "k"} portfolio: ${[sold && "sold " + sold, bought && "bought " + bought].filter(Boolean).join("; ")}`);
  }

  // Tracked coins that moved more than twice their usual daily move (the scan's own test).
  const tracked = new Set(a.tracked);
  const moves = a.scan?.date === date ? a.scan.changes.filter(ch => ch.kind === "move" && tracked.has(ch.id)).map(ch => `${ch.name}: ${lower(ch.text)}`) : [];

  // The leaderboard in one line.
  let leaderboard = "Paper trading hasn't started yet.";
  if (a.state?.startDate) {
    const strategies = [...new Set([...a.config.strategies, ...Object.values(a.state.coins).flatMap(cs => Object.keys(cs.pairs) as PaperStrategy[])])];
    const rows = board(curves(a.state, null, strategies)), hold = rows.find(r => r.strategy === "hold"), best = rows[0];
    const parts: string[] = [];
    if (best) parts.push(`best ${lower(best.name)} ${pct(best.ret)}`);
    if (hold && hold !== best) parts.push(`buy and hold ${pct(hold.ret)}`);
    if (a.portfolio?.startDate) { const pr = portfolioBoard(a.portfolio), top = pr.find(r => r.book === "topk"), b = pr.find(r => r.book === "btc"); if (top && b) parts.push(`top-${a.portfolio.settings.k} portfolio ${pct(top.ret)} against ${lower(BOOK_NAMES.btc)} ${pct(b.ret)}`); }
    leaderboard = `Paper trading since ${day(a.state.startDate)}: ${parts.join(", ")}.`;
  }

  let portfolio: TodayFile["portfolio"] = null;
  if (a.portfolio?.startDate) {
    const held = Object.keys(a.portfolio.books.topk.units);
    portfolio = { invested: held.length > 0, text: held.length ? `Holding ${held.map(name).join(", ")}.` : a.portfolio.decision?.note ?? "In cash." };
  }

  const changes = [...flips, ...moves, ...tradeLines.map(t => `Paper trade, ${t}`)];
  const today: TodayFile = {
    date, since, regime,
    btc: { close: sig(c[n])!, ret1: sig(ret(c, n, 1)), ret7: sig(ret(c, n, 7)), ret30: sig(ret(c, n, 30)), sma50: sig(s50), sma200: sig(s200), fromHigh: sig(c[n] / high - 1)! },
    coins, portfolio, changes, leaderboard, problems: a.problems,
  };

  const events = flips.length + moves.length + tradeLines.length + a.problems.length;
  if (!events) return { today, comment: null, events: 0 };
  const r1 = ret(c, n, 1);
  const out = [`**Closes of ${day(date)}** · Bitcoin ${money(c[n])}${r1 == null ? "" : ` (${pct(r1)})`} · ${key === "up" ? "uptrend" : key === "down" ? "downtrend" : "mixed trend"}`];
  const section = (head: string, lines: string[]) => { if (lines.length) out.push("", `**${head}**`, ...lines.map(l => `- ${l}`)); };
  section("The nightly run had problems", a.problems);
  section("Trend rules flipped", flips);
  section("Bigger moves than usual", moves);
  section("Paper trades (fake money)", tradeLines);
  out.push("", leaderboard);
  const tail = [a.link && `[Open the app](${a.link})`, a.mention && `cc @${a.mention}`].filter(Boolean).join(" · ");
  if (tail) out.push("", tail);
  return { today, comment: out.join("\n"), events };
}
