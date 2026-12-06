/**
 * The new-sources test: does Fear & Greed, funding, stablecoin supply, on-chain activity or CME positioning
 * add forecasting skill to the model? The long-term test's own walk-forward method on the same Bitvavo history
 * (data/bitvavo/), with the sources in data/signals/ (see `npm run signals`). The rule for "adds real skill"
 * is written at the top of src/research/sources.ts and was fixed before this was run. No network.
 * Research only: the nightly run doesn't call it, and it never touches the paper-trading files.
 *
 *   npm run sourcetest             (logistic regression: about 5 minutes on several CPU cores)
 *   npm run sourcetest -- --trees  (also boosted trees with and without all sources: about 25 minutes)
 *   add --fresh to train again instead of reusing the forecasts saved in .cache/
 *
 * Writes public/data/longtest/sources.json (shown in the app under Signals).
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSamples, dayNumber, dayString, HORIZONS, type Horizon, type Sample } from "../src/model/features";
import { GBT_DEFAULTS } from "../src/model/gbt";
import { MODEL_DEFAULTS, walkForwardStarts } from "../src/model/walkforward";
import { MODEL_THRESHOLD, type Signals } from "../src/paper/trader";
import type { PaperConfig, PriceFile } from "../src/paper/types";
import { btcAboveLong, type Boot } from "../src/research/phases";
import { sourcePhases, sourceVerdicts, variantStep, VARIANTS, widen, type SourcePhase, type VariantKey, type VariantRow } from "../src/research/sources";
import { chain, curveStats, edgeOver, marketYear, runPairs, yearStats, yearWindows, type Curve } from "../src/research/strategies";
import type { SourceStrategyRow, SourceTestFile } from "../src/research/types";
import { EXTRA, extraFeatures } from "../src/signals/features";
import { NOT_INCLUDED, parseSeriesCsv, SOURCES, type Series, type SourceKey } from "../src/signals/sources";
import { loadJson, loadText, report, saveJson } from "./lib/io";
import { loadUniverse } from "./lib/longrun";

const SCRIPT = fileURLToPath(import.meta.url);
const OUT = process.env.LONGTEST_DIR || join("public", "data", "longtest");
const SIGNALS_DIR = process.env.SIGNALS_DIR || join("data", "signals");
const CACHE = process.env.SOURCETEST_CACHE || join(".cache", "sourcetest");
const ROUNDS = 2000;

const pct = (x: number | null, d = 1) => (x == null ? "—" : (x >= 0 ? "+" : "") + (x * 100).toFixed(d) + "%");
const boot = (b: Boot | null, d = 4) => (b == null ? "" : `${b.mean > 0 ? "+" : ""}${b.mean.toFixed(d)} (${b.lo?.toFixed(d) ?? "?"} to ${b.hi?.toFixed(d) ?? "?"})`);
const edge = (b: Boot | null) => (b == null ? "" : `${pct(b.mean)} (${pct(b.lo)} to ${pct(b.hi)})`);
const nextDay = (d: string) => dayString(dayNumber(d) + 1);
function tidy<T>(v: T): T {
  if (typeof v === "number") return (Number.isInteger(v) ? v : Number(v.toPrecision(5))) as T;
  if (Array.isArray(v)) return v.map(tidy) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tidy(x)])) as T;
  return v;
}

async function loadSeries(): Promise<Partial<Record<SourceKey, Series>>> {
  const out: Partial<Record<SourceKey, Series>> = {};
  for (const s of SOURCES) { const text = await loadText(join(SIGNALS_DIR, s.key + ".csv")); if (!text) throw new Error(`data/signals/${s.key}.csv is missing. Run \`npm run signals\` first.`); out[s.key] = parseSeriesCsv(text); }
  return out;
}

/** The test's rows: the long-term test's samples with the extra inputs added, on the days every source has them. */
async function wideSamples(): Promise<{ wide: Sample[]; samples: Sample[]; universe: Awaited<ReturnType<typeof loadUniverse>>["universe"]; series: Partial<Record<SourceKey, Series>> }> {
  const { universe } = await loadUniverse();
  const samples = buildSamples(universe.histories), series = await loadSeries();
  const extra = extraFeatures(series, samples[0].day, samples[samples.length - 1].day);
  return { wide: widen(samples, extra), samples, universe, series };
}

interface Part { start: number; rows: VariantRow[]; trainRows: number }

async function runWorker(h: Horizon, k: number, of: number, out: string, trees: boolean): Promise<void> {
  const { wide } = await wideSamples();
  const labelled = wide.filter(s => s.fwd[h] != null), starts = walkForwardStarts(labelled, h), parts: Part[] = [];
  for (let i = k; i < starts.length; i += of) {
    const step = variantStep(labelled, h, starts[i], MODEL_DEFAULTS, VARIANTS, trees ? {} : null);
    if (step) parts.push({ start: starts[i], rows: step.rows, trainRows: step.trainRows });
  }
  await writeFile(out, JSON.stringify(parts));
}

async function walk(wide: readonly Sample[], h: Horizon, trees: boolean, fresh: boolean): Promise<{ rows: VariantRow[]; folds: number }> {
  await mkdir(CACHE, { recursive: true });
  const labelled = wide.filter(s => s.fwd[h] != null);
  const key = JSON.stringify([labelled.length, labelled[labelled.length - 1]?.day, labelled.reduce((s, x) => s + (x.fwd[h] as number) + x.x[x.x.length - 1], 0), MODEL_DEFAULTS, trees ? GBT_DEFAULTS : null, VARIANTS.map(v => v.cols), EXTRA.map(f => f.key)]);
  const file = join(CACHE, `walk-${h}${trees ? "-trees" : ""}.json`);
  if (!fresh) { try { const saved = JSON.parse(await readFile(file, "utf8")) as { key: string; rows: VariantRow[]; folds: number }; if (saved.key === key) return saved; } catch { /* no cache yet */ } }
  const workers = Math.max(1, Math.min(Number(process.env.LONGTEST_WORKERS) || availableParallelism() - 1, 12)), started = Date.now();
  console.log(`  ${h}-day: ${walkForwardStarts(labelled, h).length} weekly steps on ${labelled.length} coin-days, ${VARIANTS.length} variants${trees ? " and boosted trees" : ""}, ${workers} processes…`);
  const outs = Array.from({ length: workers }, (_, k) => join(CACHE, `part-${h}-${k}.json`));
  await Promise.all(outs.map((out, k) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, SCRIPT, "--worker", String(h), String(k), String(workers), out, trees ? "trees" : "plain"], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", code => (code === 0 ? resolve() : reject(new Error(`worker ${k} stopped with code ${code}`))));
  })));
  const parts: Part[] = [];
  for (const out of outs) parts.push(...JSON.parse(await readFile(out, "utf8")) as Part[]);
  parts.sort((a, b) => a.start - b.start);
  const result = { key, rows: parts.flatMap(p => p.rows), folds: parts.length };
  await writeFile(file, JSON.stringify(result));
  console.log(`  ${h}-day: ${result.rows.length} forecasts in ${result.folds} steps (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  return result;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === "--worker") { await runWorker(Number(args[1]) as Horizon, Number(args[2]), Number(args[3]), args[4], args[5] === "trees"); return 0; }
  const trees = args.includes("--trees"), fresh = args.includes("--fresh"), started = Date.now();
  const { wide, samples, universe, series } = await wideSamples();
  const btc = universe.histories.get("bitcoin");
  if (!btc) { console.error("No Bitcoin history in data/bitvavo/. Run `npm run bitvavo` first."); return 1; }
  const last = btc.dates[btc.dates.length - 1];
  console.log(`New-sources test: ${wide.length} of ${samples.length} coin-days have every extra input (${dayString(wide[0].day)} to ${last}).`);
  const aboveDay = btcAboveLong(btc);

  const horizons: SourceTestFile["horizons"] = {};
  let week: VariantRow[] = [];
  for (const h of HORIZONS) {
    const wf = await walk(wide, h, trees, fresh);
    if (h === 7) week = wf.rows;
    horizons[h] = { folds: wf.folds, phases: sourcePhases(wf.rows, h, aboveDay, VARIANTS, ROUNDS) };
    console.log(`  ${h}-day forecasts scored (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  }

  // After costs: the paper "model" strategy (hold while the 7-day chance is above the threshold), traded by the
  // paper trader's own code on each variant's forecasts. Whole market (fresh every 1 January) and Bitcoin alone.
  const config = await loadJson<PaperConfig>(join("public", "paper", "config.json"));
  const prices: PriceFile = Object.fromEntries([...universe.histories].map(([id, h]) => [id, { dates: h.dates, closes: h.closes }]));
  const signals = VARIANTS.map(() => ({}) as Signals);
  let firstDay = Infinity, lastDay = 0;
  for (const r of week) {
    const d = dayString(r.day);
    if (r.day < firstDay) firstDay = r.day;
    if (r.day > lastDay) lastDay = r.day;
    VARIANTS.forEach((_, k) => { (signals[k][r.coin] ??= {})[d] = r.p[k]; });
  }
  const first = nextDay(dayString(firstDay)), end = nextDay(dayString(lastDay)) > last ? last : nextDay(dayString(lastDay));
  const windows = yearWindows(first, end), years = windows.map(w => w.year);
  const cfg: PaperConfig = { ...config, strategies: ["hold", "model"] };
  const threshold = config.settings.modelThreshold ?? MODEL_THRESHOLD;
  const built = (key: string, name: string, curve: Curve, trades: number) => ({ key, name, ...curveStats(curve), trades, years: yearStats(curve, years).ret, yearMdd: yearStats(curve, years).mdd, curve });
  const finish = (rows: ReturnType<typeof built>[]): SourceStrategyRow[] => {
    const hold = rows.find(r => r.key === "hold")!, model = rows.find(r => r.key === "base")!;
    return rows.map(({ curve, ...r }) => ({ ...r, edgeHold: r.key === "hold" ? null : edgeOver(curve, hold.curve, 4, ROUNDS), edgeModel: r.key === "hold" || r.key === "base" ? null : edgeOver(curve, model.curve, 4, ROUNDS) }));
  };
  const marketRuns = VARIANTS.map((_, k) => windows.map(w => marketYear(prices, signals[k], cfg, w, btc.dates)));
  const coinYears = marketRuns[0].reduce((s, y) => s + y.coins, 0);
  const market = finish([
    built("hold", "Buy and hold every coin (equal weight)", chain(marketRuns[0].map(y => y.curves.get("hold")!)), 0),
    ...VARIANTS.map((v, k) => built(v.key, v.name, chain(marketRuns[k].map(y => y.curves.get("model")!)), marketRuns[k].reduce((s, y) => s + (y.trades.get("model") ?? 0) * y.coins, 0) / coinYears)),
  ]);
  const span = (dayNumber(end) - dayNumber(first) + 1) / 365.25;
  const btcRuns = VARIANTS.map((_, k) => runPairs(prices, signals[k], cfg, ["bitcoin"], first, end).get("bitcoin")!);
  const bitcoin = finish([
    built("hold", "Buy and hold Bitcoin", btcRuns[0].get("hold")!, 0),
    ...VARIANTS.map((v, k) => built(v.key, v.name, btcRuns[k].get("model")!, btcRuns[k].get("model")!.trades / span)),
  ]);
  console.log(`  strategies done (${((Date.now() - started) / 1000).toFixed(0)}s)`);

  const edges = Object.fromEntries(market.filter(r => r.edgeModel).map(r => [r.key, r.edgeModel])) as Partial<Record<VariantKey, Boot | null>>;
  const verdicts = sourceVerdicts(horizons[7].phases, edges);
  const passed = verdicts.filter(v => v.pass && v.key !== "all");
  const treePhase = horizons[7].phases[0].trees;
  const summary = passed.length
    ? `${passed.map(v => v.name).join(" and ")} passed all three checks: better forecasts than the model without it, better than the simple baseline, and a faster-growing strategy after costs.`
    : `None of the five new sources added real forecasting skill. Over ${years.length} calendar years of walk-forward forecasts, no source improved the model by more than luck would explain, beat the simple baseline and paid after costs. The current model stays as it is.`;

  const file: SourceTestFile = {
    generatedAt: new Date().toISOString(), through: last, from: dayString(wide[0].day), coins: universe.coins.filter(c => !c.id.includes("~")).length, samples: wide.length, dropped: samples.length - wide.length,
    bootstrapRounds: ROUNDS, threshold, fee: config.fee, slippage: config.slippage,
    sources: SOURCES.map(s => ({ key: s.key, name: s.name, provider: s.provider, what: s.what, limits: s.limits, lag: s.lag, from: series[s.key]!.dates[0], to: series[s.key]!.dates[series[s.key]!.dates.length - 1], inputs: EXTRA.filter(f => f.source === s.key).map(f => f.name) })),
    notIncluded: NOT_INCLUDED, variants: VARIANTS.map(v => ({ key: v.key, name: v.name })),
    horizons, strategies: { from: first, to: end, years, market, bitcoin }, verdicts, summary, trees: !!treePhase,
  };
  await saveJson(join(OUT, "sources.json"), tidy(file));

  const lines = [`## New-sources test, Bitvavo closes ${file.from} to ${last}`, `${wide.length} coin-days (${file.dropped} left out because a source had no number that day). Bootstrap: ${ROUNDS} resamples of whole weeks.`, "", `**${summary}**`, "", ...verdicts.map(v => `- ${v.text}`)];
  const phaseTable = (h: Horizon, phases: SourcePhase[]) => {
    lines.push("", `### ${h}-day forecasts: Brier score with the source minus without (negative = the source helped), 95% range`, `| Phase | Forecasts | Rose | Baseline Brier | Model Brier | ${VARIANTS.slice(1).map(v => v.key).join(" | ")} |${trees ? " trees: all minus none |" : ""}`, `|---|---:|---:|---:|---:|${VARIANTS.slice(1).map(() => "---").join("|")}|${trees ? "---|" : ""}`);
    for (const p of phases) lines.push(`| ${p.label} | ${p.n} | ${(p.upShare * 100).toFixed(1)}% | ${p.baseline.brier.toFixed(4)} | ${p.variants[0].brier.toFixed(4)} | ${p.variants.slice(1).map(v => boot(v.vsModel)).join(" | ")} |${trees ? ` ${boot(p.trees?.vsModel ?? null)} |` : ""}`);
    lines.push("", `Against the baseline (model minus baseline, negative = better), all years: ${phases[0].variants.map(v => `${v.key} ${boot(v.vsBaseline)}`).join("; ")}${phases[0].trees ? `; trees ${phases[0].trees.brier.toFixed(4)}, trees with all sources ${phases[0].trees.brierAll.toFixed(4)} ${boot(phases[0].trees.vsBaseline)}` : ""}.`);
  };
  for (const h of HORIZONS) phaseTable(h, horizons[h].phases);
  const table = (title: string, rows: SourceStrategyRow[]) => {
    lines.push("", `### ${title}`, `| Strategy | Total | Per year | Worst drop | Trades/yr | ${years.join(" | ")} | Edge vs buy and hold / yr | Edge vs the model as it is / yr |`, `|---|---:|---:|---:|---:|${years.map(() => "---:").join("|")}|---|---|`);
    for (const r of rows) lines.push(`| ${r.name} | ${pct(r.ret, 0)} | ${pct(r.cagr)} | ${pct(r.mdd, 0)} | ${r.trades.toFixed(1)} | ${r.years.map(v => pct(v, 0)).join(" | ")} | ${edge(r.edgeHold)} | ${edge(r.edgeModel)} |`);
  };
  table(`After costs, whole market, ${first} to ${end}: hold a coin while its 7-day chance is above ${(threshold * 100).toFixed(0)}% (fresh money every 1 January)`, market);
  table(`After costs, Bitcoin alone, ${first} to ${end}`, bitcoin);
  lines.push("", `Done in ${((Date.now() - started) / 1000).toFixed(0)}s.`);
  await report(lines.join("\n"));
  return 0;
}

main().then(code => process.exit(code), e => { console.error(e instanceof Error ? e.stack ?? e.message : e); process.exit(1); });
