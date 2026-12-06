import { describe, expect, it } from "vitest";
import { buildNightly, type NightlyInput } from "../../src/alerts/nightly";
import type { PortfolioTrade } from "../../src/paper/portfolio";
import type { PaperConfig, PaperStrategy, TradeRecord } from "../../src/paper/types";
import type { Change, ScanCoin, ScanFile } from "../../src/scan/types";
import { dates } from "../helpers";

const config: PaperConfig = {
  coins: ["bitcoin", "ethereum"], strategies: ["hold", "dca", "sma", "cross", "macd", "rsi", "model"], fee: 0.0025, slippage: 0.001,
  settings: { smaLength: 50, fast: 20, slow: 50, rsiBuyBelow: 30, rsiSellAbove: 70, dcaWeeks: 52, modelThreshold: 0.55 },
  portfolio: { k: 5, universe: 50, maxWeight: 0.4, rebalanceDays: 7, trendDays: 50 },
};
const N = 260, DAYS = dates(N, "2026-01-01"), LAST = DAYS[N - 1], BEFORE = DAYS[N - 2];
/** A steady climb of 0.3% a day, so every trend rule holds the coin. */
const climb = (n = N, start = 100) => Array.from({ length: n }, (_, i) => start * 1.003 ** i);
const prices = (btc: number[], eth = climb()) => ({ bitcoin: { dates: DAYS.slice(0, btc.length), closes: btc }, ethereum: { dates: DAYS.slice(0, eth.length), closes: eth } });
const trade = (coin: string, strategy: PaperStrategy, side: "buy" | "sell", date = LAST): TradeRecord => ({ date, coin, strategy, side, close: 1, price: 1, units: 1, amount: 1, fee: 0, slippage: 0, reason: "" });
const pfTrade = (book: PortfolioTrade["book"], coin: string, side: "buy" | "sell"): PortfolioTrade => ({ date: LAST, book, coin, side, close: 1, price: 1, units: 1, amount: 1, fee: 0, slippage: 0, reason: "" });
const change = (id: string, name: string, kind: Change["kind"], text: string): Change => ({ id, name, kind, text, k: "bad", watch: true });
const scan = (changes: Change[]): ScanFile => ({ date: LAST, previousDate: BEFORE, generatedAt: "", coins: [{ id: "ripple", name: "XRP" } as ScanCoin], skipped: [], changes });
const base: NightlyInput = { prices: prices(climb()), config, state: null, trades: [], portfolio: null, portfolioTrades: [], scan: scan([]), tracked: ["bitcoin", "ripple"], chance: null, reported: BEFORE, problems: [] };

describe("the nightly summary", () => {
  it("posts nothing on a quiet night, and still describes today", () => {
    // Weekly DCA buys are on a timetable; changes to coins that aren't tracked, or of another kind, aren't news either.
    const quiet = buildNightly({ ...base, trades: [trade("bitcoin", "dca", "buy")], portfolioTrades: [pfTrade("btc", "bitcoin", "buy")],
      scan: scan([change("dogecoin", "Dogecoin", "move", "Fell 30% in a day"), change("bitcoin", "Bitcoin", "rank", "Rank 3 → 20"), change("bitcoin", "Bitcoin", "cls", "Classification: A → B")]) });
    expect(quiet.comment).toBeNull();
    expect(quiet.events).toBe(0);
    expect(quiet.today?.date).toBe(LAST);
    expect(quiet.today?.since).toBe(BEFORE);
    expect(quiet.today?.regime.key).toBe("up");
    expect(quiet.today?.changes).toEqual([]);
    expect(quiet.today?.coins.map(c => c.id)).toEqual(["bitcoin", "ethereum"]);
    expect(quiet.today?.coins[0].rules.map(r => [r.key, r.in, r.flipped])).toEqual([["sma", true, false], ["cross", true, false], ["macd", true, false]]);
  });

  it("reports a trend rule that flipped for Bitcoin, once", () => {
    const c = climb();
    c[N - 1] = c[N - 2] * 0.8; // a crash through the 50-day average on the last day
    const a = buildNightly({ ...base, prices: prices(c) });
    expect(a.today?.coins[0].rules.find(r => r.key === "sma")).toMatchObject({ in: false, flipped: true });
    expect(a.today?.regime.key).toBe("mixed"); // below the 50-day average, still above the 200-day
    expect(a.comment).toContain("**Trend rules flipped**");
    expect(a.comment).toContain("- Bitcoin: closed below its 50-day average (the rule goes to cash)");
    expect(a.comment).not.toContain("Ethereum:");
    expect(a.comment).toMatch(/^\*\*Closes of 17 Sept? 2026\*\* · Bitcoin €\d+\.\d\d \(−20\.0%\) · mixed trend/);
    // The night after, with the price still below the average, nothing has flipped any more.
    const next = buildNightly({ ...base, prices: prices([...c.slice(1), c[N - 1]]) });
    expect(next.comment).toBeNull();
  });

  it("compares with the last close reported when nights were missed", () => {
    const c = climb();
    c[N - 2] = c[N - 3] * 0.8; c[N - 1] = c[N - 2]; // the crash was the night before last
    expect(buildNightly({ ...base, prices: prices(c) }).comment).toBeNull();
    const late = buildNightly({ ...base, prices: prices(c), reported: DAYS[N - 3], trades: [trade("bitcoin", "sma", "sell", BEFORE)] });
    expect(late.today?.since).toBe(DAYS[N - 3]);
    expect(late.comment).toContain("- Bitcoin: closed below its 50-day average (the rule goes to cash)");
    expect(late.comment).toContain("- Bitcoin: sold (above 50-day average)");
  });

  it("groups paper trades by coin and lists big moves of tracked coins only", () => {
    const a = buildNightly({
      ...base, link: "https://example.github.io/app/", mention: "someone",
      trades: [trade("bitcoin", "sma", "sell"), trade("bitcoin", "macd", "sell"), trade("bitcoin", "rsi", "buy"), trade("ethereum", "model", "buy"), trade("ethereum", "dca", "buy"), trade("bitcoin", "cross", "sell", BEFORE)],
      portfolioTrades: [pfTrade("topk", "ripple", "buy"), pfTrade("topk", "bitcoin", "sell"), pfTrade("equal", "dogecoin", "buy")],
      scan: scan([change("ripple", "XRP", "move", "Fell 9.1% in a day, 2.4 times its usual daily move"), change("dogecoin", "Dogecoin", "move", "Rose 20% in a day")]),
    });
    expect(a.events).toBe(4);
    expect(a.comment!.split("\n").slice(2)).toEqual([
      "**Bigger moves than usual**",
      "- XRP: fell 9.1% in a day, 2.4 times its usual daily move", "",
      "**Paper trades (fake money)**",
      "- Bitcoin: sold (above 50-day average, MACD above signal); bought (RSI 30/70)",
      "- Ethereum: bought (model)",
      "- Top-5 portfolio: sold Bitcoin; bought XRP", "",
      "Paper trading hasn't started yet.", "",
      "[Open the app](https://example.github.io/app/) · cc @someone",
    ]);
    expect(a.today?.changes).toHaveLength(4);
  });

  it("reports a failed step even when nothing else happened, and even without prices", () => {
    const a = buildNightly({ ...base, problems: ["The market scan failed."] });
    expect(a.events).toBe(1);
    expect(a.comment).toContain("**The nightly run had problems**\n- The market scan failed.");
    expect(a.today?.problems).toEqual(["The market scan failed."]);
    const none = buildNightly({ ...base, prices: {}, problems: ["Paper trading failed."], mention: "someone" });
    expect(none.today).toBeNull();
    expect(none.comment).toBe("**The nightly run had problems**\n- Paper trading failed.\n\ncc @someone");
    expect(buildNightly({ ...base, prices: {} })).toEqual({ today: null, comment: null, events: 0 });
  });

  it("ignores a scan that is older than the prices", () => {
    const old: ScanFile = { ...scan([change("ripple", "XRP", "move", "Fell 9.1% in a day")]), date: BEFORE };
    expect(buildNightly({ ...base, scan: old }).comment).toBeNull();
  });
});
