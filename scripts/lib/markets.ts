/** Loading the market files (data/markets/) for the long-term portfolios. */
import { join } from "node:path";
import type { Kinds, Plan } from "../../src/portfolio/engine";
import { checkPlan } from "../../src/portfolio/engine";
import { ASSETS, parseMarketCsv, totalReturn, type MarketSeries } from "../../src/portfolio/markets";
import type { PortfolioConfig } from "../../src/portfolio/types";
import type { Closes } from "../../src/paper/types";
import { loadJson, loadText } from "./io";

export const MARKETS_DIR = process.env.MARKETS_DIR || join("data", "markets");
export const PORTFOLIO_DIR = process.env.PORTFOLIO_DIR || join("public", "data", "portfolio");
export const KINDS: Kinds = Object.fromEntries(ASSETS.map(a => [a.key, a.kind]));

export type MarketStatus = Record<string, { from: string | null; to: string | null; days: number; checked: string | null; problem: string | null }>;

/** Every market's saved days by asset key: as saved, and with dividends reinvested (what the portfolios trade on). */
export async function loadMarkets(): Promise<{ raw: Record<string, MarketSeries>; prices: Record<string, Closes>; status: MarketStatus }> {
  const raw: Record<string, MarketSeries> = {}, prices: Record<string, Closes> = {};
  for (const a of ASSETS) {
    const text = await loadText(join(MARKETS_DIR, a.ticker + ".csv"));
    if (!text) continue;
    raw[a.key] = parseMarketCsv(text);
    prices[a.key] = totalReturn(raw[a.key]);
  }
  return { raw, prices, status: await loadJson<MarketStatus>(join(MARKETS_DIR, "status.json"), {}) };
}

export async function loadPortfolioConfig(): Promise<PortfolioConfig> {
  const c = await loadJson<PortfolioConfig>(join(PORTFOLIO_DIR, "config.json"));
  const bad: string[] = [];
  if (!(c.monthly > 0)) bad.push("monthly must be an amount above 0");
  for (const k of ["etfCost", "cryptoFee", "cryptoSlippage"] as const) if (!(c[k] >= 0 && c[k] <= 0.05)) bad.push(`${k} must be a fraction between 0 and 0.05`);
  if (!Number.isInteger(c.trendDays) || c.trendDays < 2 || c.trendDays > 400) bad.push("trendDays must be a whole number from 2 to 400");
  if (!Array.isArray(c.plans) || !c.plans.length) bad.push("plans are missing");
  else { for (const p of c.plans as Plan[]) bad.push(...checkPlan(p, KINDS)); if (new Set(c.plans.map(p => p.key)).size !== c.plans.length) bad.push("two plans have the same key"); }
  if (bad.length) throw new Error("public/data/portfolio/config.json has problems:\n- " + bad.join("\n- "));
  return c;
}
