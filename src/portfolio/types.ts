/**
 * The long-term portfolio files.
 * - public/data/portfolio/config.json    the plans (mixes), the monthly amount and the costs (edited by hand)
 * - public/data/portfolio/backtest.json  the plans on past years, written by `npm run portfolio`
 * - public/paper/allocations.json        the paper portfolios (fresh money, €100 a month), advanced every night
 * - public/paper/allocations-trades.json every paper trade they made
 * - data/markets/<ticker>.csv            the daily closes behind both (see markets.ts)
 */
import type { Boot } from "../research/phases";
import type { Plan, PlanSettings, PlanStats } from "./engine";

export interface PortfolioConfig extends PlanSettings {
  plans: (Plan & { /** Shown only in the backtest, for comparison; not run as a paper portfolio. */ reference?: boolean })[];
  /** The first day of each backtest: [key, title, first day]. */
  backtests: { key: string; title: string; from: string }[];
}

export interface BacktestRow extends PlanStats {
  weights: Record<string, number>;
  trend: boolean;
  reference: boolean;
  /** Each calendar year's growth of a euro that was in all year, and the worst drop within it (null for a year not covered). */
  years: (number | null)[];
  yearMdd: (number | null)[];
  /** Share of days the crypto part sat in cash (trend plans). */
  cashShare: number | null;
  /** How much faster it grew per year than 100% stocks, and than the same mix without the trend rule (95% range by weekly bootstrap). */
  edgeStocks: Boot | null;
  edgeTwin: Boot | null;
}

export interface BacktestTable {
  key: string;
  title: string;
  from: string;
  to: string;
  years: number[];
  rows: BacktestRow[];
  /** Month-end points of each plan's growth (1 = the start), for the chart. */
  chart: { dates: string[]; series: { key: string; name: string; eq: number[] }[] };
}

export interface PortfolioBacktestFile {
  generatedAt: string;
  /** The last daily close used. */
  through: string;
  source: string;
  settings: PlanSettings;
  /** Each market on its own over the first backtest's period. */
  assets: { key: string; ticker: string; name: string; isin: string | null; kind: string; holds: string; pays: string | null; from: string; to: string; cagr: number | null; mdd: number | null; since: string | null }[];
  tests: BacktestTable[];
}
