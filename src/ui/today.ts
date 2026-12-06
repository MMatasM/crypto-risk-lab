/**
 * The "Today" block at the top of the app: the market regime, what each rule says for Bitcoin and Ethereum,
 * what changed overnight and the paper leaderboard in one line. Everything is read from
 * public/data/today.json, written by the nightly run (scripts/summary.ts, src/alerts/nightly.ts): the same
 * facts the nightly email is built from.
 */
import type { CoinToday, TodayFile } from "../alerts/nightly";
import { cls, esc, eur, pc, pill } from "./format";

const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const TONE = { up: "good", down: "bad", mixed: "warn" } as const;
const SHORT = { up: "Uptrend", down: "Downtrend", mixed: "Mixed" } as const;
const move = (label: string, v: number | null) => (v == null ? "" : `<span>${label} <b class="num ${cls(v)}">${pc(v, 1)}</b></span>`);
const hold = (on: boolean, flipped = false) => `${pill(on ? "good" : "neutral", on ? "Holds" : "Cash", false)}${flipped ? ` <span class="today-new">changed</span>` : ""}`;

function rulesTable(coins: CoinToday[]): string {
  if (!coins.length) return "";
  const rules = coins[0].rules.map(r => r.key);
  const cell = (c: CoinToday, key: string) => { const r = c.rules.find(x => x.key === key); return r ? hold(r.in, r.flipped) : `<span class="muted">—</span>`; };
  const model = coins.some(c => c.model) ? `<tr><td>Model: chance of a rise in 7 days</td>${coins.map(c => `<td>${c.model ? `<span class="num">${(c.model.p * 100).toFixed(0)}%</span> ${hold(c.model.in)}` : `<span class="muted">—</span>`}</td>`).join("")}</tr>` : "";
  return `<div class="tablewrap"><table><tr><th>Rule</th>${coins.map(c => `<th>${esc(c.name)} <span class="num">${eur(c.close)}</span></th>`).join("")}</tr>
    ${rules.map(k => `<tr><td>${esc(coins[0].rules.find(r => r.key === k)!.name)}</td>${coins.map(c => `<td>${cell(c, k)}</td>`).join("")}</tr>`).join("")}${model}</table></div>`;
}

/**
 * Draws the block. `open` shows the details; `now` (a UTC day, YYYY-MM-DD) is used to say when the file is old.
 * Returns nothing to draw (and hides the block) until the first nightly run has written the file.
 */
export function renderToday(t: TodayFile | null, open: boolean, now: string, onToggle: () => void) {
  const el = document.getElementById("today");
  if (!el) return;
  if (!t) { el.hidden = true; return; }
  el.hidden = false;
  const age = Math.round((Date.parse(now) - Date.parse(t.date)) / 864e5);
  const old = age > 2 ? ` <span class="offline">${age} days old: the nightly run hasn't updated it</span>` : "";
  const n = t.changes.length;
  const head = `<div class="today-head"><div><div class="label">Today · daily closes of ${day(t.date)}${old}</div>
      <h2>${pill(TONE[t.regime.key], SHORT[t.regime.key])} ${esc(t.regime.title.replace(/^[A-Za-z]+: /, ""))}</h2></div>
    <button class="btn sm" type="button" id="today-toggle" aria-expanded="${open}" aria-controls="today-more">${open ? "Hide details" : "Show details"}</button></div>
    <div class="today-line"><span>Bitcoin <b class="num">${eur(t.btc.close)}</b></span>${move("day", t.btc.ret1)}${move("week", t.btc.ret7)}${move("month", t.btc.ret30)}<span>from its 1-year high <b class="num ${cls(t.btc.fromHigh)}">${pc(t.btc.fromHigh, 0)}</b></span></div>
    ${t.problems.length ? `<div class="err" style="margin:10px 0 0">${t.problems.map(esc).join("<br>")}</div>` : ""}
    ${open ? "" : `<p class="today-line">${n ? `${n} thing${n === 1 ? "" : "s"} changed overnight` : "A quiet night: nothing changed"}${t.portfolio ? ` · top-5 portfolio ${t.portfolio.invested ? "invested" : "in cash"}` : ""}.</p>`}`;
  const more = !open ? "" : `<div id="today-more"><div class="today-grid">
      <div><h3>What each rule says</h3>${rulesTable(t.coins)}
        ${t.portfolio ? `<p class="note"><b>Top-5 portfolio:</b> ${esc(t.portfolio.text)}</p>` : ""}
        <p class="note">"Holds" means the rule would be in the coin after this close, "Cash" that it would be out. These are rule states, not advice: over seven years none of them beat buying and holding by more than luck (see Signals).</p></div>
      <div><h3>What changed overnight${t.since ? ` <span class="muted">(since ${day(t.since)})</span>` : ""}</h3>
        ${n ? `<ul>${t.changes.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : `<p class="note">A quiet night: no trend rule flipped, no tracked coin moved more than usual, and no paper strategy traded.</p>`}
        <h3 style="margin-top:12px">Paper trading in one line</h3><p class="note">${esc(t.leaderboard)}</p></div></div>
    <p class="note">${esc(t.regime.text)}</p></div>`;
  el.innerHTML = head + more;
  el.querySelector<HTMLButtonElement>("#today-toggle")!.onclick = onToggle;
}
