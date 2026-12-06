/**
 * The new-sources test, shown under Signals: do Fear & Greed, funding, stablecoin supply, on-chain activity
 * or CME positioning add anything to the forecasts? Everything shown is read from
 * public/data/longtest/sources.json (written by `npm run sourcetest`), so the words follow the numbers.
 */
import type { Boot } from "../research/phases";
import type { SourcePhase, SourceVerdict } from "../research/sources";
import type { SourceStrategyRow, SourceTestFile } from "../research/types";
import { cls, esc, pc, pcu, pill } from "./format";

const day = (d: string | null | undefined) => (d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—");
const signed = (v: number, d = 4) => (v > 0 ? "+" : "") + v.toFixed(d);
const sure = (b: Boot | null | undefined) => (b?.lo == null || b.hi == null ? 0 : b.lo > 0 ? 1 : b.hi < 0 ? -1 : 0);
/** A Brier-score difference: green only when the whole range is below zero (better), red when it is all above. */
const diff = (b: Boot | null | undefined) => (b == null ? `<span class="muted">—</span>` : `<span class="num ${sure(b) < 0 ? "up" : sure(b) > 0 ? "down" : ""}" title="95% range ${b.lo == null ? "?" : signed(b.lo)} to ${b.hi == null ? "?" : signed(b.hi)}">${signed(b.mean)}</span>`);
const edge = (b: Boot | null) => (b == null ? `<span class="muted">—</span>` : `<span class="${sure(b) > 0 ? "up" : sure(b) < 0 ? "down" : ""}">${pc(b.mean, 0)}</span> <span class="muted band">${b.lo == null || b.hi == null ? "" : `${pc(b.lo, 0)} to ${pc(b.hi, 0)}`}</span>`);
const ret = (v: number | null) => (v == null ? `<span class="muted">—</span>` : `<span class="${cls(v)}">${pc(v, 0)}</span>`);
const check = (v: boolean | null) => (v == null ? `<span class="muted">?</span>` : v ? `<span class="up">yes</span>` : `<span class="muted">no</span>`);
const SHORT: Record<string, string> = { fng: "Fear & Greed", funding: "Funding", stable: "Stablecoins", onchain: "On-chain", cme: "CME positions", all: "All five" };

/** Remembered while the page is open, so a redraw doesn't close the block. */
let open = false;

function verdictRow(v: SourceVerdict): string {
  return `<tr><td>${v.key === "all" ? esc(v.name) : `<b>${esc(v.name)}</b>`}</td><td>${v.pass ? pill("good", "Adds skill", false) : pill("neutral", "No real edge", false)}</td>
    <td class="r">${check(v.betterThanModel)}</td><td class="r">${check(v.beatsBaseline)}</td><td class="r">${check(v.paysAfterCosts)}</td><td class="r num">${v.yearsBetter} of ${v.years}</td></tr>`;
}

function phaseTable(t: SourceTestFile, h: string): string {
  const phases: SourcePhase[] = t.horizons[h]?.phases ?? [], keys = t.variants.slice(1).map(v => v.key);
  if (!phases.length) return "";
  const trees = phases.some(p => p.trees);
  return `<div class="tablewrap"><table><tr><th>${h}-day forecasts</th><th class="r">Forecasts</th><th class="r">Rose</th><th class="r" title="The share of rises seen so far, used as the forecast">Baseline</th><th class="r" title="The model as it is: prices and volumes only">Model</th>${keys.map(k => `<th class="r">+ ${esc(SHORT[k] ?? k)}</th>`).join("")}${trees ? `<th class="r" title="Boosted trees with all five sources, against boosted trees without">Trees + all</th>` : ""}</tr>
    ${phases.map(p => `<tr><td>${esc(p.label)}</td><td class="r num">${p.n.toLocaleString("en-IE")}</td><td class="r num">${pcu(p.upShare, 0)}</td><td class="r num">${p.baseline.brier.toFixed(4)}</td><td class="r num">${p.variants[0].brier.toFixed(4)}</td>${keys.map(k => `<td class="r">${diff(p.variants.find(v => v.key === k)?.vsModel)}</td>`).join("")}${trees ? `<td class="r">${diff(p.trees?.vsModel)}</td>` : ""}</tr>`).join("")}</table></div>`;
}

function strategyTable(title: string, rows: SourceStrategyRow[], years: number[]): string {
  return `<h4>${esc(title)}</h4><div class="tablewrap"><table><tr><th>Strategy</th><th class="r">Per year</th><th class="r">Worst drop</th><th class="r">Trades / yr</th>${years.map(y => `<th class="r">${y}</th>`).join("")}<th class="r" title="How much faster it grew per year than the same strategy on the model without the source, with the 95% range">vs the model as it is</th></tr>
    ${rows.map(r => `<tr><td style="white-space:nowrap">${r.key === "hold" || r.key === "base" ? `<b>${esc(r.name)}</b>` : esc(r.name)}</td><td class="r num">${ret(r.cagr)}</td><td class="r num">${pc(r.mdd, 0)}</td><td class="r num">${r.trades.toFixed(1)}</td>${r.years.map(v => `<td class="r num">${ret(v)}</td>`).join("")}<td class="r num" style="white-space:nowrap">${edge(r.edgeModel)}</td></tr>`).join("")}</table></div>`;
}

export function sourcesBlock(t: SourceTestFile | null | undefined): string {
  if (!t) return "";
  const passed = t.verdicts.filter(v => v.pass && v.key !== "all"), all7 = t.horizons["7"]?.phases[0];
  const model = all7?.variants[0];
  const verdict = `<div class="verdict v-${passed.length ? "good" : "neutral"}"><div class="label">New information sources · same walk-forward test, ${t.coins} coins, ${day(t.from)} to ${day(t.through)}</div>
    <h3>${passed.length ? `${esc(passed.map(v => v.name).join(" and "))} added real forecasting skill` : "None of the five new data sources added a real edge"}</h3>
    <p>${esc(t.summary)}</p>
    ${model && all7 ? `<p>For scale: the model on prices alone scored ${model.brier.toFixed(4)} on 7-day forecasts, the simple baseline ${all7.baseline.brier.toFixed(4)} (lower is better, a coin flip is 0.2500). Adding all five sources gave ${all7.variants[all7.variants.length - 1].brier.toFixed(4)}: more inputs, worse forecasts.</p>` : ""}</div>`;
  const details = `<details class="more" id="src"${open ? " open" : ""}><summary>New data sources: what was tested and what each one did</summary>
    <div class="section"><h3>The verdict per source</h3>
      <p class="note">A source passes only if all three hold for 7-day forecasts, each by more than luck would explain (the whole 95% range on the right side): the forecasts are better with it than without it, the model then beats the simple baseline, and the paper strategy grows faster after costs. The rule was written down before the test was run.</p>
      <div class="tablewrap"><table><tr><th>Source</th><th>Verdict</th><th class="r">Better forecasts?</th><th class="r">Beats the baseline?</th><th class="r">Pays after costs?</th><th class="r" title="Calendar years in which the forecasts were better with the source than without">Years it helped</th></tr>${t.verdicts.map(verdictRow).join("")}</table></div></div>
    <div class="section"><h3>The sources</h3>
      ${t.sources.map(s => `<p class="note"><b>${esc(s.name)}</b> · ${esc(s.provider)} · ${day(s.from)} to ${day(s.to)}${s.lag ? ` · used ${s.lag} day${s.lag === 1 ? "" : "s"} late` : ""}<br>${esc(s.what)} <i>Limits:</i> ${esc(s.limits)}<br><span class="muted">Inputs: ${esc(s.inputs.join("; "))}.</span></p>`).join("")}
      ${t.notIncluded.map(s => `<p class="note"><b>Not included: ${esc(s.name)}.</b> ${esc(s.why)}</p>`).join("")}</div>
    <div class="section"><h3>Forecast quality with each source added</h3>
      <p class="note">Each "+" column is the Brier score with that source's inputs added, minus the model's own (negative would mean the source helped). Green or red only when the 95% range is entirely on one side of zero; hover for the range. Every variant was trained and tested on exactly the same ${t.samples.toLocaleString("en-IE")} coin-days, week by week, only ever on outcomes already known.${t.trees ? " The last column repeats the comparison for boosted trees, which could pick up \"only when\" patterns." : ""}</p>
      ${phaseTable(t, "7")}${phaseTable(t, "30")}
      <p class="note">These sources describe the whole market, so they give every coin the same push on a given day: they can only help with timing, not with picking coins.</p></div>
    <div class="section"><h3>After costs</h3>
      <p class="note">The paper "model" strategy (hold a coin while its 7-day chance of a rise is above ${(t.threshold * 100).toFixed(0)}%, otherwise cash) traded on each variant's forecasts by the paper trader's own code, ${day(t.strategies.from)} to ${day(t.strategies.to)}, with ${(t.fee * 100).toFixed(2)}% fee and ${(t.slippage * 100).toFixed(2)}% slippage per trade.</p>
      ${strategyTable("Whole market: equal money in every coin, fresh every 1 January", t.strategies.market, t.strategies.years)}
      ${strategyTable("Bitcoin alone", t.strategies.bitcoin, t.strategies.years)}
      <p class="note">A different total on its own means little: with ${t.strategies.years.length} years, one good or bad stretch decides it. The last column says whether the gap to the model without the source is more than luck; a range that includes zero is not.</p></div></details>`;
  return verdict + details;
}

/** Call after the Signals view is drawn. */
export function wireSources(el: HTMLElement) {
  const d = el.querySelector<HTMLDetailsElement>("#src");
  if (d) d.ontoggle = () => { open = d.open; };
}
