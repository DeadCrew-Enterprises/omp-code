import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionAssociations } from "./associations";
import { isWithin, normPath } from "./config";
import type { MemoryMonitor } from "./memory";
import type { SessionGroups } from "./sessionGroups";
import type { SessionIndex, SessionInfo } from "./sessions";
import type { SessionState, StartingSession, TerminalTracker } from "./tracker";
import { providerViews, refreshMinutes, showPace, type UsageService, usageGroups } from "./usage";
import { type SessionWarning, sessionWarnings, warnLimits } from "./warnings";
import { worktreeFolders } from "./worktrees";

// One webview holds both sections. Separate VS Code views split the sidebar height
// between them and cannot size to content; here usage takes its natural height and
// the session list fills and scrolls in the rest.
const CSS = `
:root { color-scheme: light dark; --inset: 8px; --lane: 10px; }
html, body { height: 100%; }
/* VS Code's default webview style pads the body 20px; sections and the list reach the sidebar edges, as in native views. */
body { margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
.muted { color: var(--vscode-descriptionForeground); }
.error { color: var(--vscode-errorForeground); margin: 6px 0; }
.link { display: block; padding: 0; margin: 6px 0; color: var(--vscode-textLink-foreground); }
.link:hover { text-decoration: underline; }
.link:focus-visible { outline: 1px solid var(--vscode-focusBorder); }

section { display: flex; flex-direction: column; min-height: 0; }
section + section { border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, transparent)); }
#usage { flex: none; }
#sessions { flex: 1 1 auto; }
section.collapsed { flex: none; }
section.collapsed .body { display: none; }
.head { display: flex; align-items: center; gap: 2px; width: 100%; height: 22px; padding: 0 8px 0 2px; font-size: 11px; font-weight: 700; text-transform: uppercase; text-align: left; color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground)); }
.head:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.chev { flex: none; transition: transform .1s; }
section.collapsed .chev { transform: rotate(-90deg); }
/* Content ends where the list's scrollbar lane begins, so everything shares one right edge. */
.body { padding: 0 var(--lane) 10px var(--inset); }
#sessions .body { display: flex; flex-direction: column; flex: 1; min-height: 0; padding-bottom: 0; }
section.collapsed#sessions .body { display: none; }

.provider, .group { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
.provider { display: flex; align-items: center; gap: 2px; width: 100%; margin: 8px 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; }
.provider:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.provider .dot { margin-right: 4px; }
.provider .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.provider.collapsed .chev { transform: rotate(-90deg); }
.limit { margin: 0 0 12px; }
.limit:last-child { margin-bottom: 2px; }
/* Folded limits stand like the rows of a list. */
.limit.folded { margin-bottom: 0; }
.limit.folded .row { padding: 2px 0; margin-bottom: 0; }
.limit.folded + .limit:not(.folded) { margin-top: 4px; }
.dim { opacity: .65; }
/* One line: when it gets narrow the account's name gives way first, then the note. */
.row { display: flex; align-items: baseline; margin-bottom: 5px; white-space: nowrap; }
.row span, .rows span, .saved span, .reset span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button.row { width: 100%; padding: 0; text-align: left; }
button.row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; border-radius: 1px; }
/* After the label, so labels stay in line with the bars. Its place is always kept, so nothing moves when it shows. */
.row .chev { visibility: hidden; order: 1; align-self: center; margin: 0 -7px 0 -1px; color: var(--vscode-descriptionForeground); }
.row .note, .row .can, .row .percent { order: 2; }
.row:hover .chev, .row:focus-visible .chev, .folded .chev { visibility: visible; }
.folded .chev { transform: rotate(-90deg); }
.row .what { flex: none; max-width: 60%; }
.row .who { flex-shrink: 1000000; font-size: 11px; margin-left: 8px; }
.row .note { font-size: 11px; margin-left: auto; padding-left: 8px; }
.row .can { flex: none; align-self: center; margin-left: 4px; }
.row .percent { flex: none; margin-left: 6px; }
.warn { color: var(--vscode-editorWarning-foreground); }
.full { color: var(--vscode-errorForeground); }
.bar { position: relative; height: 4px; border-radius: 2px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; }
.fill { height: 100%; background: var(--vscode-descriptionForeground); }
.fill.warn { background: var(--vscode-editorWarning-foreground); }
.fill.full { background: var(--vscode-errorForeground); }
/* Where usage would be at an even pace through the window. The sidebar-colored edges keep it visible on any fill color. */
.mark { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--vscode-foreground); box-shadow: 0 0 0 1px var(--vscode-sideBar-background, var(--vscode-editor-background)); }
.reset { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; margin-top: 4px; }
/* omp-usage says "reset due"; here it starts a line. */
.reset span:first-child::first-letter { text-transform: uppercase; }
/* The local time keeps its right-hand place when the countdown is hidden. */
.reset .at { flex: none; margin-left: auto; }
/* The accounts of a limit. All rows share the columns, and a column without content takes no space. */
.rows { display: grid; grid-template-columns: fit-content(35%) minmax(20px, 1fr) repeat(4, auto); font-size: 11px; }
.acct { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; margin-top: 6px; }
.acct .name { min-width: 52px; margin-right: 6px; }
.acct .name .dot { display: inline-block; margin-right: 5px; vertical-align: 1px; }
.acct .percent, .acct .pace, .acct .in, .acct .at, .acct .state { padding-left: 6px; text-align: right; }
.acct .percent { min-width: 30px; }
.acct .pace { grid-column: 4; }
.acct .in { grid-column: 5; min-width: 42px; }
.acct .at { grid-column: 6; min-width: 62px; }
.acct .state { grid-column: 4 / -1; }
.dot.on { background: var(--vscode-foreground); }
.saved { display: grid; grid-template-columns: auto fit-content(35%) minmax(0, 1fr) auto; column-gap: 6px; row-gap: 4px; font-size: 11px; }
.saved .what { grid-column: 1 / -1; font-size: var(--vscode-font-size); }
.saved .one { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; color: var(--vscode-descriptionForeground); }
.saved .one.soon { color: var(--vscode-foreground); }
.saved .icon { display: flex; align-items: center; gap: 3px; }
.saved .clears { grid-column-end: 4; }
.saved .icon + .clears { grid-column-start: 2; }
.saved .expires { text-align: right; }
/* Below 280px of content the countdown goes, then the small bars and the word "expires". */
@media (max-width: 275px) { .rows.both .in { display: none; } }
@media (max-width: 249px) { .row .who { display: none; } }
@media (max-width: 229px) { .acct .bar, .saved .wide { display: none; } .acct .percent { grid-column: 3; } .acct .name { grid-column: 1 / 3; } }

.new { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 4px; margin: 4px 0 8px; border-radius: 4px; text-align: left; }
.new:hover, .session-row:hover { background: var(--vscode-list-hoverBackground); }
.new svg { flex: none; }
.search { display: flex; align-items: center; gap: 6px; padding: 4px 6px; margin-bottom: 8px; border: 1px solid var(--vscode-input-border, transparent); background: var(--vscode-input-background); border-radius: 4px; }
.search:focus-within { border-color: var(--vscode-focusBorder); }
.search input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--vscode-input-foreground); font: inherit; }
/* The list reaches the right edge so its scrollbar sits there, as in native lists. The stable
   gutter is the lane width, so rows end on the same edge as the search box and the meters,
   whether or not the list scrolls. */
#list { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; margin-right: calc(-1 * var(--lane)); padding-bottom: 12px; }
/* Native list scrollbars: 10px, square, no arrows or track, thumb shown while the list is hovered
   or scrolling. VS Code's default webview style sets scrollbar-color, which makes Chromium ignore these. */
html { scrollbar-color: auto; }
::-webkit-scrollbar { width: var(--lane); height: var(--lane); }
/* Chromium repaints a scrollbar only when its element's own style changes, so hover and scrolling
   set a variable on the list instead of matching the thumb. */
::-webkit-scrollbar-thumb { background-color: var(--thumb, transparent); }
#list:hover, #list.scrolling { --thumb: var(--vscode-scrollbarSlider-background); }
#list::-webkit-scrollbar-thumb:hover { background-color: var(--vscode-scrollbarSlider-hoverBackground); }
#list::-webkit-scrollbar-thumb:active { background-color: var(--vscode-scrollbarSlider-activeBackground); }
.session-row { display: flex; align-items: center; border-radius: 4px; }
.item { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; padding: 5px 4px; border-radius: 4px; text-align: left; }
.item:focus-visible, .cancel-launch:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.cancel-launch { flex: none; width: 22px; height: 22px; margin-right: 2px; padding: 0; border-radius: 3px; font-size: 17px; line-height: 1; }
.cancel-launch:hover { background: var(--vscode-toolbar-hoverBackground); }
.title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.detail { display: block; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.time { flex: none; font-size: 11px; font-variant-numeric: tabular-nums; }
.dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: transparent; }
.dot.idle { background: var(--vscode-testing-iconPassed, #3fb950); }
/* Processing fades green, a question to the operator blue, a wait on subagents orange. */
.dot.working { background: var(--vscode-testing-iconPassed, #3fb950); animation: pulse 1.2s ease-in-out infinite; }
.dot.waiting { background: var(--vscode-terminal-ansiBlue, #2472c8); animation: pulse 1.2s ease-in-out infinite; }
.dot.subagents { background: var(--vscode-charts-orange, #d18616); animation: pulse 1.2s ease-in-out infinite; }
/* Resumed, and omp has not reported yet: it can take several seconds to boot and paint. */
.dot.launching { box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); animation: pulse 1.2s ease-in-out infinite; }
.dot.queued { box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); }
@keyframes pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .dot.working, .dot.waiting, .dot.subagents, .dot.launching { animation: none; } }
.group { display: flex; align-items: center; margin: 10px 0 4px; }
.group:first-child { margin-top: 0; }
/* Archived repeats the closed list's folder or date split one level in. */
.nest { padding-left: 12px; }
.gtoggle { display: flex; align-items: center; gap: 2px; flex: 1; min-width: 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; white-space: nowrap; }
.gtoggle:focus-visible, .gnew:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.group.collapsed .chev { transform: rotate(-90deg); }
.label { display: flex; min-width: 0; }
/* A long folder path gives way before its last segment, which tells groups apart and ellipsizes only when it alone is too wide. */
.label span { overflow: hidden; text-overflow: ellipsis; }
.label span:last-child { flex: none; max-width: 100%; }
.count { margin-left: auto; padding-left: 8px; font-weight: 400; }
/* New session in this folder; shown while the header is hovered or the button has focus. */
.gnew { flex: none; display: flex; padding: 1px; border-radius: 3px; opacity: 0; }
.group:hover .gnew, .gnew:focus-visible { opacity: 1; }
.gnew:hover { background: var(--vscode-toolbar-hoverBackground); }
/* Group actions on a named group's header; shown while the header is hovered or focused. */
.gmenu { flex: none; display: flex; padding: 1px; border-radius: 3px; opacity: 0; }
.group:hover .gmenu, .gmenu:focus-visible { opacity: 1; }
.gmenu:hover { background: var(--vscode-toolbar-hoverBackground); }
/* Memory or session file over its limit; always shown, and opens the session's details. */
.rowwarn { flex: none; display: flex; padding: 1px; border-radius: 3px; color: var(--vscode-editorWarning-foreground); }
.rowwarn:hover { background: var(--vscode-toolbar-hoverBackground); }
/* Session groups: a colour dot on the header and a chip on coloured rows; --gcolor carries the theme colour. */
/* Colour markers are squares, so they cannot read as the round session-state dot. */
.gdot { flex: none; width: 8px; height: 8px; border-radius: 1px; margin-right: 4px; background: var(--gcolor, var(--vscode-descriptionForeground)); }
.cd { flex: none; width: 6px; height: 6px; border-radius: 1px; background: var(--gcolor, transparent); }
.group.dropover, .dropend.dropover, .item.dropover { outline: 1px dashed var(--vscode-focusBorder); outline-offset: 1px; border-radius: 3px; }
/* Reordering inside a group: a line marks where the row lands, so it does not look like a replacement. */
.item.dropbefore { box-shadow: inset 0 2px 0 0 var(--vscode-focusBorder); }
.item.dropafter { box-shadow: inset 0 -2px 0 0 var(--vscode-focusBorder); }
/* Blank space below the last group: dropping a session here ungroups it. */
.dropend { height: 16px; margin: 2px 0; }
`;

const CHEVRON_SVG = `<svg class="chev" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7.976 10.072l4.357-4.357.62.618L8.284 11h-.618L3 6.333l.619-.618 4.357 4.357z"/></svg>`;
const PLUS_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg>`;
const MORE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M4 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm5 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0zm5 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0z"/></svg>`;
const WARN_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M7.56 1h.88l6.54 12.26-.44.74H1.44L1 13.26 7.56 1zM8 2.28 2.28 13H13.7L8 2.28zM8.62 12v-1H7.38v1h1.24zM7.38 10V6h1.24v4H7.38z"/></svg>`;
const RESET_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3.67 2.4V6h3.6M3.67 6a5 5 0 1 1-.59 3.4"/></svg>`;
const SEARCH_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" class="muted"><path d="M15.25 14.19l-4.07-4.07a5.5 5.5 0 1 0-1.06 1.06l4.07 4.07 1.06-1.06zM6.5 11a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z"/></svg>`;

const BODY = `
<section id="usage">
	<button class="head" data-section="usage" aria-expanded="true">${CHEVRON_SVG}<span>Account &amp; Usage</span></button>
	<div class="body" id="usage-body"></div>
</section>
<section id="sessions">
	<button class="head" data-section="sessions" aria-expanded="true">${CHEVRON_SVG}<span>Session Manager</span></button>
	<div class="body">
		<button class="new" id="new">${PLUS_SVG}<span>New session</span></button>
		<div class="search">${SEARCH_SVG}<input id="q" placeholder="Search sessions" aria-label="Search sessions"></div>
		<div id="list"></div>
	</div>
</section>`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const CHEVRON = ${JSON.stringify(CHEVRON_SVG)}, RESET = ${JSON.stringify(RESET_SVG)}, PLUS = ${JSON.stringify(PLUS_SVG.replace('width="16" height="16"', 'width="14" height="14"'))}, MORE = ${JSON.stringify(MORE_SVG)}, WARN = ${JSON.stringify(WARN_SVG)};
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
/** Theme colour id to its webview CSS variable, e.g. terminal.ansiBlue → --vscode-terminal-ansiBlue. */
function colorVar(id) { return "--vscode-" + id.replace(/\\./g, "-"); }
function ago(ms) {
	const s = Math.max(0, (Date.now() - ms) / 1000);
	if (s < 60) return "now";
	if (s < 3600) return Math.floor(s / 60) + "m";
	if (s < 86400) return Math.floor(s / 3600) + "h";
	if (s < 604800) return Math.floor(s / 86400) + "d";
	return new Date(ms).toLocaleDateString();
}

// Collapse state survives the webview being hidden and restored.
const state = vscode.getState() || { collapsed: {} };
function applyCollapsed() {
	for (const head of document.querySelectorAll(".head")) {
		const id = head.dataset.section, collapsed = !!state.collapsed[id];
		document.getElementById(id).classList.toggle("collapsed", collapsed);
		head.setAttribute("aria-expanded", String(!collapsed));
	}
}
for (const head of document.querySelectorAll(".head")) {
	head.addEventListener("click", () => {
		state.collapsed[head.dataset.section] = !state.collapsed[head.dataset.section];
		vscode.setState(state);
		applyCollapsed();
	});
}
applyCollapsed();

const usageBody = document.getElementById("usage-body");
// The host sends every text ready to draw: see usageGroups in usage.ts.
let usage;
function span(cls, text) { return text === undefined ? "" : '<span class="' + cls + '">' + esc(text) + '</span>'; }
function tip(text) { return text === undefined ? "" : ' title="' + esc(text) + '"'; }
// A collapsible heading. A collapsed one still shows its highest usage.
function headingHtml(g, collapsed) {
	return '<button class="provider' + (collapsed ? " collapsed" : "") + '" data-fold="providers" data-key="' + esc(g.key) + '" aria-expanded="' + !collapsed + '">' + CHEVRON
		+ (g.inUse ? '<span class="dot on" title="In use"></span>' : "") + span("name", g.name) + (collapsed ? span("count", g.top) : "") + '</button>';
}
function barHtml(m) {
	return '<div class="bar"><div class="fill ' + m.tone + '" style="width:' + m.used + '%"></div>'
		+ (m.elapsed === undefined ? "" : '<div class="mark" style="left:' + m.elapsed + '%"></div>') + '</div>';
}
function accountHtml(a) {
	return '<div class="acct' + (a.dim ? " dim" : "") + '"' + tip(a.tip) + '>'
		+ '<span class="name muted" title="' + esc(a.account) + (a.inUse ? ", in use" : "") + '"><span class="dot' + (a.inUse ? " on" : "") + '"></span>' + esc(a.account) + '</span>'
		+ barHtml(a) + span("percent " + a.tone, a.percent) + span("pace " + (a.runsOut ? "warn" : "muted"), a.pace) + span("in muted", a.countdown) + span("at muted", a.clock) + span("state muted", a.state) + '</div>';
}
function limitHtml(l) {
	const under = span("", l.state === undefined ? l.countdown : l.state) + span("at", l.clock);
	const both = l.rows.some(a => a.countdown !== undefined && a.clock !== undefined);
	const folded = l.key !== undefined && !!state.limits[l.key];
	const note = folded ? l.foldedNote : l.note;
	return '<div class="limit' + (folded ? " folded" : "") + '"><div' + (l.dim ? ' class="dim"' : "") + tip(l.tip) + '>'
		+ (l.key === undefined ? '<div class="row">' : '<button class="row" data-fold="limits" data-key="' + esc(l.key) + '" aria-expanded="' + !folded + '">' + CHEVRON) + span("what", l.label) + span("who muted", l.account)
		+ '<span class="note ' + (l.tone === "normal" || l.note === undefined ? "muted" : l.tone) + '">' + (note === undefined ? "" : esc(note)) + '</span>'
		+ (l.canReset ? '<span class="can ' + l.tone + '" title="A saved reset would empty this limit">' + RESET + '</span>' : "")
		+ span("percent", l.percent) + (l.key === undefined ? '</div>' : '</button>') + (folded ? '</div></div>' : barHtml(l) + (under ? '<div class="reset muted">' + under + '</div>' : "") + '</div>'
		+ (l.rows.length ? '<div class="rows' + (both ? " both" : "") + '">' + l.rows.map(accountHtml).join("") + '</div>' : "") + '</div>');
}
function savedHtml(resets) {
	return '<div class="limit saved"><span class="what">Saved resets</span>' + resets.map(r =>
		'<div class="one' + (r.soon ? " soon" : "") + '"><span class="icon">' + RESET + (r.count === undefined ? "" : r.count + "×") + '</span>'
		+ span("", r.account) + '<span class="clears">' + esc(r.clears || "") + '</span>'
		+ '<span class="expires">' + (r.expires === undefined ? "" : '<span class="wide">expires </span>' + esc(r.expires)) + '</span></div>').join("") + '</div>';
}
function renderUsage() {
	if (!usage || !usage.groups) { usageBody.innerHTML = '<div class="muted">Loading usage…</div>'; return; }
	let html = usage.error ? '<div class="error">' + esc(usage.error) + '</div>' : "";
	if (usage.missing) html += '<button class="link" data-setting="omp.executable">Open the omp.executable setting</button>';
	if (!usage.groups.length && !usage.error) html += '<div class="muted">No usage data. Log in with omp first.</div>';
	for (const g of usage.groups) {
		const collapsed = !!state.providers[g.key];
		html += headingHtml(g, collapsed);
		if (!collapsed) html += g.limits.map(limitHtml).join("") + (g.resets.length ? savedHtml(g.resets) : "");
	}
	// A redraw comes at least once a minute; keep keyboard focus on the same heading or limit.
	const { fold, key } = document.activeElement && document.activeElement.dataset || {};
	usageBody.innerHTML = html;
	if (fold) for (const h of usageBody.querySelectorAll("[data-fold]")) if (h.dataset.fold === fold && h.dataset.key === key) h.focus({ preventScroll: true });
}
// Collapsed headings and folded limits by key: two accounts can share a heading.
state.providers = state.providers || {};
state.limits = state.limits || {};
usageBody.addEventListener("click", e => {
	const link = e.target.closest("[data-setting]");
	if (link) { vscode.postMessage({ type: "setting", id: link.dataset.setting }); return; }
	const head = e.target.closest("[data-fold]");
	if (!head) return;
	const key = head.dataset.key, collapsed = state[head.dataset.fold];
	if (collapsed[key]) delete collapsed[key];
	else collapsed[key] = true;
	vscode.setState(state);
	renderUsage();
});

const list = document.getElementById("list");
const q = document.getElementById("q");
let items = null, groupBy, groups = [];
function group(ms) {
	const now = new Date();
	const day = 86400000, start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (ms >= start) return "Today";
	if (ms >= start - day) return "Yesterday";
	if (ms >= start - 6 * day) return "This week";
	return "Older";
}
const STATE_LABEL = { queued: "queued for restore", launching: "open, starting", idle: "open, idle", working: "open, working", subagents: "open, on subagents", waiting: "open, needs input" };
function launchTime(startedAt) {
	const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	if (seconds < 60) return seconds + "s";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
	return Math.floor(minutes / 60) + "h " + String(minutes % 60).padStart(2, "0") + "m";
}
function updateLaunchTimes() {
	for (const time of list.querySelectorAll("[data-started-at]")) time.textContent = "Starting " + launchTime(Number(time.dataset.startedAt));
}
// Collapsed groups by key; ignored while searching so every match shows.
state.groups = state.groups || {};
function headHtml(key, label, count, collapsed, cwd) {
	if (groupBy === "none") return "";
	const cut = Math.max(0, label.lastIndexOf("/"), label.lastIndexOf("\\\\"));
	return '<div class="group' + (collapsed ? " collapsed" : "") + '">'
		+ '<button class="gtoggle" tabindex="-1" data-group="' + esc(key) + '" aria-expanded="' + !collapsed + '" title="' + esc(label) + '">' + CHEVRON
		+ '<span class="label"><span>' + esc(label.slice(0, cut)) + '</span><span>' + esc(label.slice(cut)) + '</span></span>'
		+ '<span class="count">' + count + '</span></button>'
		+ (cwd ? '<button class="gnew" data-cwd="' + esc(cwd) + '" title="New session in ' + esc(label) + '" aria-label="New session in ' + esc(label) + '">' + PLUS + '</button>' : "")
		+ '</div>';
}
function groupHtml(key, label, members, detail, cwd) {
	const collapsed = !searching && !!state.groups[key];
	return headHtml(key, label, members.length, collapsed, cwd) + (collapsed ? "" : members.map(s => rowHtml(s, detail(s))).join(""));
}
/** The folder or date bucket of a closed session for omp.sessions.groupBy; "" for none. */
function bucketOf(s) { return groupBy === "none" ? "" : groupBy === "folder" ? s.folder : group(s.time); }
/** Closed sessions by bucket, in list order. */
function buckets(sessions) {
	const out = new Map();
	for (const s of sessions) {
		const key = bucketOf(s);
		const members = out.get(key);
		if (members) members.push(s);
		else out.set(key, [s]);
	}
	return out;
}
/**
 * Headers and rows for closed sessions, split by bucket. The prefix keeps a section's collapse
 * state apart from another's buckets of the same name; newHere offers the folder's + button.
 */
function bucketsHtml(sessions, prefix, newHere) {
	let html = "";
	// A folder header already names the folder each row's detail would repeat, and can start a session there.
	for (const [label, members] of buckets(sessions)) {
		html += groupBy === "folder"
			? groupHtml(prefix + "folder:" + label, label, members, () => "", newHere ? members[0].cwd : undefined)
			: groupHtml(prefix + groupBy + ":" + label, label, members, s => s.detail);
	}
	return html;
}
let searching = false;
const WARN_LABEL = { memory: "omp uses a lot of memory", file: "the session file is very large" };
function warnText(warn) { const text = warn.map(w => WARN_LABEL[w]).join(" and "); return text[0].toUpperCase() + text.slice(1) + ". Click for details and cleanup."; }
function rowHtml(s, detail) {
	const ctx = { webviewSection: "session", file: s.file, id: s.id, group: s.groupId || "", sessionOpen: !!s.state && s.state !== "queued", archived: !!s.archived, preventDefaultContextMenuItems: true };
	const key = s.file || s.launch.key;
	return '<div class="session-row"><button class="item" tabindex="-1" data-row-key="' + esc(key) + '"'
		+ (s.file ? ' data-file="' + esc(s.file) + '" data-cwd="' + esc(s.cwd) + '"' : '')
		+ (s.id ? ' data-id="' + esc(s.id) + '" draggable="true" data-vscode-context="' + esc(JSON.stringify(ctx)) + '"' : '')
		+ (s.launch ? ' data-launch-key="' + esc(s.launch.key) + '"' : '')
		+ (s.state === "queued" ? ' aria-disabled="true"' : '')
		+ ' title="' + esc(s.title) + (s.state ? " (" + STATE_LABEL[s.state] + ")" : "") + '">'
		+ '<span class="dot' + (s.state ? " " + s.state : "") + '" aria-hidden="true"></span>'
		+ '<span class="title">' + esc(s.title) + (detail ? '<span class="detail muted">' + esc(detail) + '</span>' : "") + '</span>'
		+ (s.color ? '<span class="cd" style="--gcolor: var(' + colorVar(s.color) + ')"></span>' : "")
		+ (s.warn ? '<span class="rowwarn" title="' + esc(warnText(s.warn)) + '" aria-label="' + esc(warnText(s.warn)) + '">' + WARN + '</span>' : "")
		+ (s.launch
			? '<span class="time muted" data-started-at="' + esc(s.launch.startedAt) + '">Starting ' + launchTime(s.launch.startedAt) + '</span>'
			: '<span class="time muted">' + (s.state === "queued" ? "Queued" : ago(s.time)) + '</span>')
		+ '</button>' + (s.launch ? '<button class="cancel-launch" data-launch-key="' + esc(s.launch.key) + '" title="Cancel startup" aria-label="Cancel startup for ' + esc(s.title) + '">×</button>' : '')
		+ '</div>';
}
// A named group: its own colour, a drop target for sessions, and a drag handle for reordering.
function namedHeadHtml(g, count) {
	const key = "sg:" + g.id;
	const collapsed = !searching && !!state.groups[key];
	const ctx = { webviewSection: "group", group: g.id, groupName: g.name, preventDefaultContextMenuItems: true };
	return '<div class="group named' + (collapsed ? " collapsed" : "") + '" draggable="true" data-group-id="' + esc(g.id) + '" data-drop-group="' + esc(g.id) + '"'
		+ ' data-vscode-context="' + esc(JSON.stringify(ctx)) + '"' + (g.color ? ' style="--gcolor: var(' + colorVar(g.color) + ')"' : "") + '>'
		+ '<button class="gtoggle" tabindex="-1" data-group="' + esc(key) + '" aria-expanded="' + !collapsed + '" title="' + esc(g.name) + '">' + CHEVRON
		+ (g.color ? '<span class="gdot"></span>' : '') + '<span class="label"><span>' + esc(g.name) + '</span></span><span class="count">' + count + '</span></button>'
		+ '<span class="gmenu" title="Group actions…" aria-label="Group actions">' + MORE + '</span></div>';
}
function renderSessions() {
	if (items === null) { list.innerHTML = '<div class="muted">Loading…</div>'; return; }
	const needle = q.value.trim().toLowerCase();
	searching = !!needle;
	const matched = needle ? items.filter(s => (s.title + " " + s.detail).toLowerCase().includes(needle)) : items;
	if (!matched.length) { list.innerHTML = '<div class="muted">' + (items.length ? "No matching sessions" : "No sessions yet") + '</div>'; return; }
	// Named groups hold their members whether open or closed; everything else keeps the
	// old layout: open sessions first, then the configured date or folder grouping.
	const open = [];
	const named = new Map(groups.map(g => [g.id, []]));
	const rest = [];
	const archived = [];
	for (const s of matched) {
		if (s.archived) { archived.push(s); continue; }
		if (s.groupId && named.has(s.groupId)) { named.get(s.groupId).push(s); continue; }
		if (s.state) { open.push(s); continue; }
		rest.push(s);
	}
	// Live sessions re-render this list about once a second; keep keyboard focus on the same row or header.
	const active = document.activeElement;
	const activeCancel = active?.classList.contains("cancel-launch") ? active : null;
	const activeRow = activeCancel ? activeCancel.previousElementSibling : active;
	const focused = activeRow?.dataset.rowKey ? "f:" + activeRow.dataset.rowKey : activeRow?.classList.contains("gtoggle") ? "g:" + activeRow.dataset.group : null;
	const openCollapsed = !searching && !!state.groups.open;
	// Named groups come first, in their manual order; Open and the date/folder groups follow.
	let html = "";
	for (const g of groups) {
		const members = named.get(g.id) || [];
		if (!members.length) continue;
		html += namedHeadHtml(g, members.length) + (searching || !state.groups["sg:" + g.id] ? members.map(s => rowHtml(s, s.detail)).join("") : "");
	}
	if (open.length || groups.length) {
		html += '<div class="group' + (openCollapsed ? " collapsed" : "") + '" data-drop-group="open">'
			+ '<button class="gtoggle" tabindex="-1" data-group="open" aria-expanded="' + !openCollapsed + '" title="Open">' + CHEVRON
			+ '<span class="label"><span>Open</span></span><span class="count">' + open.length + '</span></button></div>'
			+ (openCollapsed ? "" : open.map(s => rowHtml(s, s.detail)).join(""));
	}
	html += bucketsHtml(rest, "", true);
	// Archived sessions go last, split the same way, and start collapsed: its key in state.groups marks it expanded, not collapsed.
	if (archived.length) {
		const archivedCollapsed = !searching && !state.groups["archived-shown"];
		html += '<div class="group">'
			+ '<button class="gtoggle" tabindex="-1" data-group="archived-shown" aria-expanded="' + !archivedCollapsed + '" title="Archived">' + CHEVRON
			+ '<span class="label"><span>Archived</span></span><span class="count">' + archived.length + '</span></button></div>'
			+ (archivedCollapsed ? "" : '<div class="nest">' + bucketsHtml(archived, "archived:", false) + '</div>');
	}
	html += '<div class="dropend" data-drop-group="open" title="Drop a session here to remove it from its group"></div>';
	list.innerHTML = html;
	const rows = navRows();
	const again = focused === null ? undefined : rows.find(r => (r.classList.contains("item") ? "f:" + r.dataset.rowKey : "g:" + r.dataset.group) === focused);
	// One row is tabbable (roving tabindex); arrows move between rows and group headers.
	if (rows.length) (again || rows[0]).tabIndex = 0;
	const cancel = again?.nextElementSibling;
	if (again) (activeCancel && cancel?.dataset.launchKey === activeCancel.dataset.launchKey ? cancel : again).focus({ preventScroll: true });
}
function navRows() { return [...list.querySelectorAll(".item, .gtoggle")]; }
function focusRow(row) {
	for (const r of list.querySelectorAll('.item[tabindex="0"], .gtoggle[tabindex="0"]')) r.tabIndex = -1;
	row.tabIndex = 0;
	row.focus();
}
document.getElementById("new").addEventListener("click", () => vscode.postMessage({ type: "new" }));
list.addEventListener("click", e => {
	const cancel = e.target.closest(".cancel-launch");
	if (cancel) { vscode.postMessage({ type: "cancel-launch", key: cancel.dataset.launchKey }); return; }
	const add = e.target.closest(".gnew");
	if (add) { vscode.postMessage({ type: "new", cwd: add.dataset.cwd }); return; }
	const menu = e.target.closest(".gmenu");
	if (menu) {
		const head = menu.closest("[data-group-id]");
		if (head) vscode.postMessage({ type: "group-actions", group: head.dataset.groupId });
		return;
	}
	const toggle = e.target.closest(".gtoggle");
	if (toggle) {
		// Collapse only applies outside a search.
		if (searching) return;
		const key = toggle.dataset.group;
		if (state.groups[key]) delete state.groups[key];
		else state.groups[key] = true;
		vscode.setState(state);
		renderSessions();
		return;
	}
	const warn = e.target.closest(".rowwarn");
	if (warn) {
		vscode.postMessage({ type: "details", file: warn.closest(".item").dataset.file });
		return;
	}
	const el = e.target.closest(".item");
	if (el?.getAttribute("aria-disabled") === "true") return;
	if (el?.dataset.launchKey) vscode.postMessage({ type: "focus-launch", key: el.dataset.launchKey });
	else if (el?.dataset.file) vscode.postMessage({ type: "open", file: el.dataset.file, cwd: el.dataset.cwd });
});
list.addEventListener("keydown", e => {
	const rows = navRows();
	const i = rows.indexOf(document.activeElement);
	if (i < 0) return;
	let next;
	if (e.key === "ArrowDown") next = rows[i + 1];
	else if (e.key === "ArrowUp") next = i > 0 ? rows[i - 1] : q;
	else if (e.key === "Home") next = rows[0];
	else if (e.key === "End") next = rows[rows.length - 1];
	else if (e.key === "Escape") next = q;
	else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && rows[i].classList.contains("gtoggle")) {
		// Like a tree: left collapses a header, right expands it.
		if ((rows[i].getAttribute("aria-expanded") === "true") === (e.key === "ArrowLeft")) rows[i].click();
		e.preventDefault();
		return;
	}
	else return;
	e.preventDefault();
	if (next === q) q.focus();
	else if (next) focusRow(next);
});
q.addEventListener("keydown", e => {
	if (!list.querySelector(".item, .gtoggle")) return;
	if (e.key === "ArrowDown") { e.preventDefault(); focusRow(navRows()[0]); }
	else if (e.key === "Enter" && list.querySelector(".item")) { e.preventDefault(); list.querySelector(".item").click(); }
});
q.addEventListener("input", renderSessions);
// Drag and drop: rows move between groups (or out of them), group headers reorder.
let dragging = null;
function clearDrop() { for (const el of list.querySelectorAll(".dropover, .dropbefore, .dropafter")) el.classList.remove("dropover", "dropbefore", "dropafter"); }
/** What is under the pointer: the row (reorder or assign), or the header/footer (assign, ungroup, group reorder). */
function dropSpot(e) {
	const row = e.target.closest(".item");
	const target = e.target.closest("[data-drop-group], .dropend");
	const dragged = dragging && dragging.kind === "session" && items ? items.find(s => s.id === dragging.id) : undefined;
	const over = row && items ? items.find(s => s.id === row.dataset.id) : undefined;
	// Same group: the row lands between rows, so the feedback is a line, not an outline.
	const reorder = !!(dragged && over && over.id !== dragged.id && over.groupId && over.groupId === dragged.groupId);
	const box = row ? row.getBoundingClientRect() : undefined;
	return { row, target, reorder, after: !!box && e.clientY > box.top + box.height / 2 };
}
list.addEventListener("dragstart", e => {
	// Rows sit inside their group's element, so the row wins over the enclosing header.
	const row = e.target.closest(".item");
	const head = row ? null : e.target.closest(".group[draggable]");
	if (head) { dragging = { kind: "group", id: head.dataset.groupId }; }
	else {
		if (!row) return;
		dragging = { kind: "session", id: row.dataset.id };
	}
	e.dataTransfer.effectAllowed = "move";
	e.dataTransfer.setData("text/plain", dragging.id);
});
list.addEventListener("dragend", () => { dragging = null; clearDrop(); });
list.addEventListener("dragover", e => {
	const { row, target, reorder, after } = dropSpot(e);
	const over = row || target;
	if (!over || !dragging) return;
	if (dragging.kind === "group" && (!target || target.dataset.dropGroup === "open")) return;
	e.preventDefault();
	e.dataTransfer.dropEffect = "move";
	clearDrop();
	// Hovering the row being dragged says nothing about where it would land.
	if (dragging.kind === "session" && row && row.dataset.id === dragging.id) return;
	if (reorder) row.classList.add(after ? "dropafter" : "dropbefore");
	else over.classList.add("dropover");
});
list.addEventListener("dragleave", e => {
	const over = e.target.closest(".item, [data-drop-group], .dropend");
	if (over) over.classList.remove("dropover", "dropbefore", "dropafter");
});
list.addEventListener("drop", e => {
	const { row, target, reorder, after } = dropSpot(e);
	if ((!target && !row) || !dragging) return;
	e.preventDefault();
	clearDrop();
	const into = target ? target.dataset.dropGroup : undefined;
	if (dragging.kind === "session") {
		const over = row && items ? items.find(s => s.id === row.dataset.id) : undefined;
		if (reorder && over) {
			const ids = items.filter(s => s.groupId === over.groupId).map(s => s.id);
			const from = ids.indexOf(dragging.id);
			if (from >= 0) {
				ids.splice(from, 1);
				ids.splice(ids.indexOf(over.id) + (after ? 1 : 0), 0, dragging.id);
				if (ids.indexOf(dragging.id) !== from) vscode.postMessage({ type: "group-order", group: over.groupId, ids });
			}
		} else if (over && over.groupId) {
			vscode.postMessage({ type: "session-group", id: dragging.id, group: over.groupId });
		} else if (!into || into === "open") vscode.postMessage({ type: "session-ungroup", id: dragging.id });
		else vscode.postMessage({ type: "session-group", id: dragging.id, group: into });
	} else if (dragging.kind === "group" && target && into && into !== "open" && into !== dragging.id) {
		vscode.postMessage({ type: "group-move", id: dragging.id, over: into, after });
	}
	dragging = null;
});
// Like native lists, the scrollbar thumb shows while the list is hovered or scrolling.
let scrollEnd;
list.addEventListener("scroll", () => {
	list.classList.add("scrolling");
	clearTimeout(scrollEnd);
	scrollEnd = setTimeout(() => list.classList.remove("scrolling"), 800);
});

window.addEventListener("message", e => {
	if (e.data.type === "usage") { usage = e.data; renderUsage(); }
	else if (e.data.type === "sessions") { ({ items, groupBy, groups } = e.data); renderSessions(); }
});
setInterval(() => { renderUsage(); renderSessions(); }, 60000);
setInterval(updateLaunchTimes, 1000);
renderUsage();
renderSessions();
vscode.postMessage({ type: "ready" });
`;

interface SessionItem {
	file?: string;
	id?: string;
	title: string;
	detail: string;
	/** Modified or created time, per `omp.sessions.sortBy`: the row shows it and date groups use it. */
	time: number;
	/** Group label when grouping by folder. */
	folder?: string;
	/** Where the session ran; a folder group's new-session button starts there. */
	cwd: string;
	/** Set for sessions being restored or already open in a terminal. */
	state?: SessionState | "launching" | "queued";
	launch?: Pick<StartingSession, "key" | "startedAt">;
	/** The session group this session belongs to, if any. */
	groupId?: string;
	/** Effective tab colour: the session's own, else its group's. */
	color?: string;
	/** Archived and not open: listed under Archived, in no group. */
	archived?: boolean;
	/** Over its limits. Without the figures, which change all the time and would repost the list. */
	warn?: SessionWarning[];
}

/** A workspace root goes by its name; anything else by the path its row shows as detail. */
function folderLabel(folder: vscode.WorkspaceFolder | undefined, rel: string, roots: number): string {
	if (!folder) return rel;
	if (!rel) return folder.name;
	// Each root can have a subfolder of the same name.
	return roots > 1 ? path.join(folder.name, rel) : rel;
}

/** The folders whose sessions the index reads first; none when every session is listed. */
export function listedFolders(): string[] {
	if (vscode.workspace.getConfiguration("omp").get<string>("sessions.scope", "workspace") === "all") return [];
	return vscode.workspace.workspaceFolders?.flatMap((f) => worktreeFolders(f.uri.fsPath)) ?? [];
}

/**
 * Sessions associated with the open workspace folders or their repositories' other git
 * worktrees, plus any previously opened in this workspace even after omp moved their home
 * directory elsewhere. Every session is in this list when no folder is open.
 */
export function workspaceMemberSessions(index: SessionIndex, associated: ReadonlySet<string> = new Set()): SessionInfo[] {
	const folders = vscode.workspace.workspaceFolders?.flatMap((f) => worktreeFolders(f.uri.fsPath)) ?? [];
	return index.list().filter(
		(s) =>
			!folders.length ||
			folders.some((f) => isWithin(s.cwd, f)) ||
			associated.has(s.id) ||
			(!!s.continuationOf && index.predecessors(s.file).some((id) => associated.has(id))),
	);
}

/** Patterns in `omp.sessions.hidePrompts`; invalid regular expressions are skipped. */
function hiddenPromptPatterns(): RegExp[] {
	const hide: RegExp[] = [];
	for (const pattern of vscode.workspace.getConfiguration("omp").get<string[]>("sessions.hidePrompts", [])) {
		try {
			hide.push(new RegExp(pattern));
		} catch {
			// Not a regular expression: skipped, as the setting's description says.
		}
	}
	return hide;
}

/**
 * The sessions to list: those associated with the workspace (every session with scope "all"),
 * empty ones only with showEmpty, and prompts matching hidePrompts hidden unless open. Newest
 * first by sortBy.
 */
export function workspaceSessions(
	index: SessionIndex,
	associated: ReadonlySet<string> = new Set(),
	open: ReadonlyMap<string, unknown> = new Map(),
): SessionInfo[] {
	const config = vscode.workspace.getConfiguration("omp");
	const all = config.get<string>("sessions.scope", "workspace") === "all";
	const showEmpty = config.get<boolean>("sessions.showEmpty", false);
	const hide = hiddenPromptPatterns();
	const sessions = (all ? index.list() : workspaceMemberSessions(index, associated)).filter(
		({ prompt, empty, file }) =>
			open.has(normPath(file)) ||
			((showEmpty || !empty) && (prompt === undefined || !hide.some((re) => re.test(prompt)))),
	);
	// The index lists by modified time already.
	if (config.get<string>("sessions.sortBy", "modified") === "created") sessions.sort((a, b) => b.created - a.created);
	return sessions;
}

export class OmpViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	private view: vscode.WebviewView | undefined;
	private historyScan: Promise<void> | undefined;
	private historyReady = false;
	/** The last posted session list, minus its times: live sessions rewrite those every second. */
	private lastSessions: string | undefined;
	private usageTimer: NodeJS.Timeout | undefined;
	// Countdowns, verdicts and ages change between refreshes.
	private tickTimer: NodeJS.Timeout | undefined;
	private readonly subs: vscode.Disposable[] = [];

	constructor(
		private readonly index: SessionIndex,
		private readonly tracker: TerminalTracker,
		private readonly usage: UsageService,
		private readonly groups: SessionGroups,
		private readonly associations: SessionAssociations,
		/** `cwd`: set when started from a folder group's header. */
		private readonly onNew: (cwd?: string) => void,
		/** Rename, colour, or delete a group, from its header's actions button. */
		private readonly onGroupActions: (id: string) => void,
		private readonly memory: Pick<MemoryMonitor, "of" | "onDidChange" | "refresh">,
		/** Opens the session's details, from the row's warning icon. */
		private readonly onDetails: (file: string) => void,
	) {
		this.subs.push(
			usage.onDidChange(() => this.postUsage()),
			index.onDidChange(() => this.refreshSessions()),
			tracker.onDidChange(() => this.refreshSessions()),
			groups.onDidChange(() => this.refreshSessions()),
			memory.onDidChange(() => this.refreshSessions()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshSessions()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.usage.refreshMinutes")) this.scheduleUsage();
				if (e.affectsConfiguration("omp.usage")) this.postUsage();
				if (e.affectsConfiguration("omp.sessions")) this.refreshSessions();
			}),
		);
	}

	/** Whether the sidebar is on screen, and so needs memory figures. */
	get visible(): boolean {
		return !!this.view?.visible;
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.lastSessions = undefined;
		const nonce = crypto.randomBytes(16).toString("base64");
		view.webview.options = { enableScripts: true };
		view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}</style></head><body>${BODY}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
		view.webview.onDidReceiveMessage((m) => {
			if (m?.type === "ready") {
				// Hiding the view reloads the webview, which starts empty again: post even when nothing changed.
				this.lastSessions = undefined;
				this.postUsage();
				this.refreshSessions(true);
				void this.memory.refresh();
			} else if (m?.type === "new") this.onNew(typeof m.cwd === "string" ? m.cwd : undefined);
			else if (m?.type === "setting" && typeof m.id === "string") void vscode.commands.executeCommand("workbench.action.openSettings", m.id);
			else if (m?.type === "open" && typeof m.file === "string") this.open(m.file, typeof m.cwd === "string" ? m.cwd : undefined);
			else if (m?.type === "focus-launch" && typeof m.key === "string") this.tracker.focusLaunch(m.key);
			else if (m?.type === "cancel-launch" && typeof m.key === "string") this.tracker.cancelLaunch(m.key);
			else if (m?.type === "details" && typeof m.file === "string") this.onDetails(m.file);
			else if (m?.type === "group-actions" && typeof m.group === "string") this.onGroupActions(m.group);
			else if (m?.type === "group-order" && typeof m.group === "string" && Array.isArray(m.ids)) this.groups.reorderInGroup(m.group, m.ids.filter((id: unknown) => typeof id === "string"));
			else if (m?.type === "session-group" && typeof m.id === "string" && typeof m.group === "string") this.groups.assign(m.id, m.group);
			else if (m?.type === "session-ungroup" && typeof m.id === "string") this.groups.unassign(m.id);
			else if (m?.type === "group-move" && typeof m.id === "string" && typeof m.over === "string" && typeof m.after === "boolean") this.moveGroup(m.id, m.over, m.after);
		});
		view.onDidChangeVisibility(() => {
			this.scheduleUsage();
			if (!view.visible) return;
			// VS Code drops the webview's DOM while the view is hidden, and the list starts at
			// "Loading...": post it again even when no session changed in the meantime.
			this.lastSessions = undefined;
			this.refreshSessions();
		});
		view.onDidDispose(() => {
			this.view = undefined;
			this.lastSessions = undefined;
			this.scheduleUsage();
		});
		this.scheduleUsage();
	}

	/** Polls usage only while the view is visible; refreshes on reveal when stale. */
	private scheduleUsage(): void {
		clearInterval(this.usageTimer);
		clearInterval(this.tickTimer);
		this.usageTimer = this.tickTimer = undefined;
		if (!this.view?.visible) return;
		const minutes = refreshMinutes();
		const age = Date.now() - (this.usage.current?.fetchedAt ?? 0);
		if (age > 60_000) void this.usage.refresh();
		this.usageTimer = setInterval(() => void this.usage.refresh(), minutes * 60_000);
		this.tickTimer = setInterval(() => this.postUsage(), 60_000);
	}

	private postUsage(): void {
		if (!this.view) return;
		const snapshot = this.usage.current;
		const now = Date.now();
		const config = vscode.workspace.getConfiguration("omp.usage");
		void this.view.webview.postMessage({
			type: "usage",
			groups:
				snapshot &&
				usageGroups(providerViews(snapshot.facts, now), now, {
					layout: config.get<string>("layout", "limits"),
					showPace: showPace(),
					resetDisplay: config.get<string>("resetDisplay", "both"),
				}),
			error: snapshot?.error,
			missing: snapshot?.missing,
		});
	}

	refreshSessions(force = false): void {
		if (!this.view || (!this.view.visible && !force)) return;
		this.postSessions();
		this.historyScan ??= this.index.ready().then(() => {
			this.historyReady = true;
			if (force || this.view?.visible) this.postSessions();
		}).catch((err: unknown) => {
			this.tracker.log.error(`Could not load session history: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	private postSessions(): void {
		if (!this.view) return;
		const open = this.tracker.openSessions();
		const queued = this.tracker.queuedSessions();
		const starting = new Map(this.tracker.startingSessions().map((s) => [s.key, s]));
		if (!this.historyReady && !this.lastSessions && !open.size && !queued.size && !starting.size) return;

		// Live and queued sessions can be listed directly while the full history is still scanning.
		const config = vscode.workspace.getConfiguration("omp");
		const allSessions = config.get<string>("sessions.scope", "workspace") === "all";
		const sessions = new Map<string, Omit<SessionInfo, "id"> & { id?: string }>();
		const associated: (string | undefined)[] = [];
		const hasFolders = !!vscode.workspace.workspaceFolders?.length;
		if (this.historyReady) {
			for (const session of workspaceSessions(this.index, this.associations.all(), open)) {
				sessions.set(normPath(session.file), session);
				if (!allSessions && hasFolders) associated.push(session.id);
			}
		}
		for (const { sessionFile, cwd } of [...queued.values(), ...open.values()]) {
			const key = normPath(sessionFile);
			if (sessions.has(key)) continue;
			const live = open.get(key);
			const info = this.index.find(sessionFile);
			const session = info ?? {
				file: sessionFile,
				...(live?.sessionId ? { id: live.sessionId } : {}),
				cwd: live?.cwd || cwd,
				title: live?.sessionId ? `Session ${live.sessionId.slice(0, 8)}` : "Session file unavailable",
				empty: false,
				created: live?.launchedAt ?? Date.now(),
				modified: live?.launchedAt ?? Date.now(),
				size: 0,
			};
			sessions.set(key, session);
			associated.push(session.id);
		}
		this.associations.track(associated);
		const max = Math.max(1, config.get<number>("sessions.maxShown", 300));
		const groupBy = config.get<string>("sessions.groupBy", "date");
		const sortBy = config.get<string>("sessions.sortBy", "modified") === "created" ? "created" : "modified";
		const folders = vscode.workspace.workspaceFolders ?? [];
		const limits = warnLimits();
		const items: SessionItem[] = [];
		for (const [key, s] of sessions) {
			const live = open.get(key);
			const waiting = queued.has(key);
			// Open and queued sessions always show, however old.
			if (items.length >= max && !live && !waiting) continue;
			// Sessions from a subfolder (worktrees, scratch dirs) show where they ran.
			const folder = folders.find((f) => isWithin(s.cwd, f.uri.fsPath));
			const rel = folder ? path.relative(folder.uri.fsPath, s.cwd) : s.cwd;
			const state = live ? (live.launching ? "launching" : (live.state ?? "idle")) : waiting ? "queued" : undefined;
			const group = s.id ? this.groups.groupOf(s.id) : undefined;
			// With several roots, the row names its root, so sessions at two roots do not look alike.
			const detail = folders.length > 1 ? folderLabel(folder, rel, folders.length) : rel;
			const item: SessionItem = { file: s.file, id: s.id, title: s.title, detail, time: s[sortBy], cwd: s.cwd, state };
			const launch = live && starting.get(live.key);
			if (launch) {
				item.launch = { key: launch.key, startedAt: launch.startedAt };
				starting.delete(launch.key);
			}
			if (groupBy === "folder") item.folder = folderLabel(folder, rel, folders.length);
			if (group) item.groupId = group.id;
			// Opening a session un-archives it; until the tracker gets there, an open one lists as open.
			if (s.id && !state && this.groups.isArchived(s.id)) item.archived = true;
			const color = s.id ? this.groups.colorOf(s.id) : undefined;
			if (color) item.color = color;
			const warn = sessionWarnings({ size: s.size, memory: live && this.memory.of(s.file) }, limits);
			if (warn.length) item.warn = warn;
			items.push(item);
		}
		// A new conversation has no file yet. Also show starts outside the current session filters.
		for (const { key, startedAt, cwd, sessionFile } of starting.values()) {
			const info = sessionFile && this.index.find(sessionFile);
			items.push({
				file: sessionFile, title: info ? info.title : sessionFile ? path.basename(sessionFile) : "New session",
				detail: cwd, cwd, time: startedAt, state: "launching", launch: { key, startedAt },
			});
		}
		// The webview renders group members in list order, so hand it the manual order.
		const ordered = this.groups.order(items, (s) => s.id);
		const groups = this.groups.groups();
		// A running omp rewrites its session file about once a second, which changes only the
		// row's time. Rebuilding the whole list for that churns the renderer, so skip it: the
		// webview's minute timer refreshes the times, and any other change posts again.
		const signature = JSON.stringify({ items: ordered.map(({ time: _time, ...rest }) => rest), groupBy, groups });
		if (signature === this.lastSessions) return;
		this.lastSessions = signature;
		void this.view.webview.postMessage({ type: "sessions", items: ordered, groupBy, groups });
	}

	/** Applies a header drag: `id` lands before or after `over` in the manual order. */
	private moveGroup(id: string, over: string, after: boolean): void {
		const ids = this.groups.groups().map((g) => g.id).filter((g) => g !== id);
		const at = ids.indexOf(over);
		if (at < 0) return;
		ids.splice(at + (after ? 1 : 0), 0, id);
		this.groups.reorder(ids);
	}

	private open(file: string, cwd?: string): void {
		const info = this.index.find(file);
		void this.tracker.open({ sessionFile: file, cwd: info?.cwd ?? cwd });
	}

	dispose(): void {
		clearInterval(this.usageTimer);
		clearInterval(this.tickTimer);
		for (const s of this.subs) s.dispose();
	}
}
