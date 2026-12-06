/**
 * The nightly summary (see src/alerts/nightly.ts). Run by the nightly workflow after paper trading.
 *
 *   npm run summary        (locally it only prints the note; nothing is posted)
 *
 * 1. Always writes public/data/today.json, which the app shows under "Today".
 * 2. When something meaningful happened, posts a short note as a comment on ONE GitHub issue called
 *    "Nightly summary" (created and pinned the first time). GitHub emails comments on your own repository,
 *    so that is the alert; no secrets or outside services are involved. A night is reported once.
 *
 * On GitHub it uses the workflow's own token (GITHUB_TOKEN), which can only touch this repository.
 */
import { join } from "node:path";
import { buildNightly } from "../src/alerts/nightly";
import type { PortfolioState, PortfolioTrade } from "../src/paper/portfolio";
import type { PaperConfig, PaperState, PriceFile, TradeRecord } from "../src/paper/types";
import type { ScanConfig, ScanFile } from "../src/scan/types";
import { loadLog, loadModelConfig } from "./lib/data";
import { loadJson, saveJson } from "./lib/io";

const PAPER = process.env.PAPER_DIR || join("public", "paper");
const SCAN = process.env.SCAN_DIR || join("public", "data", "scan");
const TODAY = join(process.env.TODAY_DIR || join("public", "data"), "today.json");
const STATE = join("data", "summary.json");
const TOKEN = (process.env.GITHUB_TOKEN ?? "").trim(), REPO = (process.env.GITHUB_REPOSITORY ?? "").trim();
export const ISSUE_TITLE = "Nightly summary";

interface SummaryState { lastDate: string | null; issue: number | null }

const STEPS: [string, string][] = [
  ["STEP_TEST", "The tests failed, so nothing was scanned or traded tonight."],
  ["STEP_SCAN", "The market scan failed."],
  ["STEP_FORECAST", "The forecast failed."],
  ["STEP_SIGNALS", "The new-data update (signals) failed."],
  ["STEP_PAPER", "Paper trading failed."],
  ["STEP_MARKETS", "The fund prices for the long-term portfolios could not be fetched."],
  ["STEP_ALLOCATIONS", "The long-term portfolios update failed."],
];

async function github(path: string, method = "GET", body?: unknown): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(path.startsWith("http") ? path : `https://api.github.com${path}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", "user-agent": "crypto-risk-lab-nightly" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

/** The number of the "Nightly summary" issue: the saved one, else an open issue with that title, else a new one (pinned). */
async function findIssue(saved: number | null): Promise<number> {
  if (saved) { const r = await github(`/repos/${REPO}/issues/${saved}`); if (r.ok && !r.json.pull_request) return saved; }
  const list = await github(`/repos/${REPO}/issues?state=open&per_page=100`);
  if (!list.ok) throw new Error(`GitHub wouldn't list the issues (${list.status}). The workflow needs "issues: write" permission.`);
  const found = (list.json as { number: number; title: string; pull_request?: unknown }[]).find(i => i.title === ISSUE_TITLE && !i.pull_request);
  if (found) return found.number;
  const made = await github(`/repos/${REPO}/issues`, "POST", {
    title: ISSUE_TITLE,
    body: "The nightly run adds a short comment here when something meaningful happened: a paper strategy traded, a trend rule flipped for Bitcoin or Ethereum, a tracked coin moved more than twice its usual daily move, or the run failed. Quiet nights add nothing.\n\nGitHub emails each comment to the repository's owner. To stop the emails, press **Unsubscribe** on the right of this page. Please leave this issue open.",
  });
  if (!made.ok) throw new Error(`GitHub wouldn't create the issue (${made.status}: ${made.json?.message ?? "no reason given"}).`);
  // Pinning is a nicety; the summary works without it.
  const pin = await github("/graphql", "POST", { query: "mutation($id: ID!) { pinIssue(input: { issueId: $id }) { issue { number } } }", variables: { id: made.json.node_id } });
  if (!pin.ok || pin.json?.errors) console.log(`::notice::Issue #${made.json.number} was created but couldn't be pinned automatically; pin it by hand (open it, "Pin issue" on the right).`);
  return made.json.number;
}

async function main(): Promise<number> {
  const config = await loadJson<PaperConfig | null>(join(PAPER, "config.json"), null);
  if (!config) { console.error("public/paper/config.json is missing."); return 1; }
  const prices = await loadJson<PriceFile>(join(PAPER, "prices.json"), {});
  const state = await loadJson<PaperState | null>(join(PAPER, "state.json"), null);
  const trades = await loadJson<TradeRecord[]>(join(PAPER, "trades.json"), []);
  const portfolio = await loadJson<PortfolioState | null>(join(PAPER, "portfolio.json"), null);
  const portfolioTrades = await loadJson<PortfolioTrade[]>(join(PAPER, "portfolio-trades.json"), []);
  const scan = await loadJson<ScanFile | null>(join(SCAN, "latest.json"), null);
  const scanConfig = await loadJson<ScanConfig | null>(join(SCAN, "config.json"), null);
  const saved = await loadJson<SummaryState>(STATE, { lastDate: null, issue: null });
  const date = prices.bitcoin?.dates[prices.bitcoin.dates.length - 1] ?? null;

  let chance: Record<string, number> | null = null;
  if (date) {
    try { const primary = (await loadModelConfig()).primary; for (const r of await loadLog()) if (r.h === 7 && r.date === date) (chance ??= {})[r.coin] = r[primary]; }
    catch (e) { console.log(`::warning::The forecast log can't be read: ${(e as Error).message}`); }
  }
  const problems = STEPS.filter(([k]) => process.env[k] === "failure").map(([, text]) => text);
  const repo = REPO.split("/");
  const nightly = buildNightly({
    prices, config, state, trades, portfolio, portfolioTrades,
    scan: scan && scan.date === date ? scan : null,
    tracked: scanConfig?.watchlist ?? [], chance, reported: saved.lastDate, problems,
    link: repo.length === 2 ? `https://${repo[0].toLowerCase()}.github.io/${repo[1]}/` : undefined,
    mention: process.env.GITHUB_REPOSITORY_OWNER || undefined,
  });
  if (nightly.today) await saveJson(TODAY, nightly.today);

  const already = !!date && !!saved.lastDate && date <= saved.lastDate;
  if (!nightly.comment || (already && !problems.length)) {
    console.log(already ? `The night of ${date} was already reported.` : `Nothing worth a note for the night of ${date ?? "?"}.`);
    if (date && !already) await saveJson(STATE, { ...saved, lastDate: date });
    return 0;
  }
  // A night already reported, re-run by hand, with a failed step: only the problems are news.
  const text = already ? ["**The nightly run had problems** (re-run by hand)", ...problems.map(p => `- ${p}`), ...(process.env.GITHUB_REPOSITORY_OWNER ? ["", `cc @${process.env.GITHUB_REPOSITORY_OWNER}`] : [])].join("\n") : nightly.comment;
  console.log(text);
  if (!TOKEN || repo.length !== 2) { console.log("\n(Not running on GitHub, so nothing was posted.)"); return 0; }
  const issue = await findIssue(saved.issue);
  const posted = await github(`/repos/${REPO}/issues/${issue}/comments`, "POST", { body: text });
  if (!posted.ok) { console.error(`GitHub refused the comment (${posted.status}: ${posted.json?.message ?? "no reason given"}).`); return 1; }
  await saveJson(STATE, { lastDate: date && !already ? date : saved.lastDate, issue });
  console.log(`\nPosted to issue #${issue} (${nightly.events} item${nightly.events === 1 ? "" : "s"}).`);
  return 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
