import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { hexPath, pointInHex, hexWidth, rowStep, layoutHoneycomb, SQRT3 } from './hex.js';
import { hiveColor, hiveStatusLabel, hiveHeat } from './status.js';
import { isManagerXell, isRouterXell, crewLinks, relatedTo, focusIdOf, hexDim, relationTag, REL_DASH } from './crew.js';
import { providerArtOf } from '../providerArt.js';
import { harnessGear, drawGearLayer } from '../harnessGear.js';
import { PLUS_MENU_OPTIONS, WORK_NODE_OPTIONS } from './plusMenu.js';
import { isOpenWorkItem, workNodeMenuItems } from './workNode.js';
import { xellDbBinding, devDbMenuLabel } from '../dbBinding.js';

// ── palette ───────────────────────────────────────────────────────────────────
const COL = {
  bg: '#0d1017', panel: '#161b24', line: '#2a3242', text: '#e6ebf2', muted: '#8b97a8',
  working: '#35c46b', idle: '#e0a53b', ready: '#5b8cff', claimed: '#9b8cff',
  awaiting: '#e0a53b', spawning: '#5b8cff', error: '#e5554e', prod: '#f0913b',
  sha: '#e0a53b', add: '#35c46b', del: '#e5554e',
  // The two IDENTITY fills that override status colour entirely (see statusColor): the ROUTER hexagon
  // is WHITE and a PRODUCTION hexagon is LIME GREEN, so each reads as what a xell IS — the front door,
  // or the live fleet — rather than what it is momentarily doing. `prod` above stays the manager's
  // prod-hold wall (COL.prod, orange); `prodFill` is the production hexagon's own fill.
  router: '#ffffff', prodFill: '#9ccf3f',
  // the manager↔crew RELATION mark: a pale steel that is in NO status palette (hive/status.js), so a
  // marked cell can never be misread as having taken on a status of its own
  rel: '#c8d3e8',
};
const HEALTH = { up: '#35c46b', building: '#e0a53b', down: '#e5554e', unknown: '#6b7688', starting: '#5b8cff' };
// The QUEENZEE node — the host/machine the orchestrator lives on. A distinct amber so it never
// reads as one of the xells it watches: it IS the fleet's engine, not a work-cell.
const QZ = { fill: '#20180a', stroke: '#e8b34b', text: '#f2c76b', line: '#e8b34b', accent: '#e8b34b' };
// How long a queenzee↔xell activity arrow stays on screen, and the cap that keeps a busy fleet
// from burying the honeycomb in lines (a burst of provisioning + landings must not clutter it).
// SHIP arrows are the exception: they stay for the whole deploy (sticky), driven by fleet.shipping
// status rather than this TTL — a 45-minute prod build must not go dark after 3.8 seconds.
const QZ_LINE_MS = 3800;
// How far a press may travel and still be a CLICK rather than a pan (canvas px, |dx|+|dy|). A mouse
// is steady; a fingertip tap routinely drifts 5-10px between down and up.
const MOUSE_TAP_SLOP = 4;
const TOUCH_TAP_SLOP = 14;
const QZ_LINE_MAX = 14;
// The QUEENZEE node's brand mark — static asset next to the provider coins under public/.
const QZ_LOGO = '/zeehive-logo.svg';
const LANE = ['#e0a53b', '#e26fae', '#9ccf3f', '#5b8cff', '#35c46b', '#9b8cff',
  '#e5554e', '#3bc6c0', '#d98c5f', '#7bd0e0', '#c98cff', '#8cd98c'];
// role tint, matching the DOM chip's icon colours (Container.jsx / styles.css .cbox[data-role]) —
// so a canvas-drawn container box reads as the same object as the real one in the machine columns.
const ROLE_TINT = { db: '#e08a3b', server: '#9b8cff', webapp: '#5b8cff' };

// The git graph now lives in its own centre-divider pane (<GraphPane>) and the connector wires in
// an SVG overlay (<Connectors>). This canvas is purely the honeycomb: hexes + the bloom flower, on
// a freely pannable/zoomable world. After each draw it publishes every hex's live client-space
// centre+radius (via `hexPosRef` + `onGeometry`) so the overlay can anchor connectors to them.

// Colour a hex by its DISPLAY status (server-derived `hive_status`, palette in hive/status.js) — the
// single vocabulary the whole hive reads by: vac-* / occ-* (incl. the tend/land/ship/done requests) /
// live-*. Falls back to the legacy lifecycle→colour map for a payload that predates hive_status.
export function statusColor(x) {
  // The ROUTER and PRODUCTION hexagons are IDENTITY, not activity: a router IS the front door and a
  // production xell IS the live fleet, so each paints as what it is regardless of the momentary hive
  // status underneath (a router can be working/idle/tend? like any manager, and a production xell can
  // be protected or unprotected). They sit ABOVE the status palette on purpose — the status pill on
  // the card still carries the word.
  if (isRouterXell(x)) return COL.router;
  if (x.is_production) return COL.prodFill;
  if (x.hive_status) return hiveColor(x.hive_status, COL.muted);
  const s = x.status;
  if (s === 'working') return COL.working;
  if (s === 'idle') return COL.idle;
  if (s === 'ready') return COL.ready;
  if (s === 'claimed') return COL.claimed;
  if (s === 'awaiting-done') return COL.awaiting;
  if (['errored', 'error', 'stopped'].includes(x.zee_status)) return COL.error;
  return COL.muted;
}
// Text INK for a hexagon's card, keyed to its FILL: the two IDENTITY fills (router white, production
// lime) read DARK text — the pane's own bg — because COL.text is near-white and would vanish on a
// painted-white hexagon. `inkMutedOf` is the same idea one step softer for the secondary lines that
// usually read COL.muted (machine, title, seam). Every other hex keeps the existing light-on-dark.
const isIdentityFill = (x) => isRouterXell(x) || x.is_production === true;
const inkOf = (x) => (isIdentityFill(x) ? '#0d1017' : COL.text);
const inkMutedOf = (x) => (isIdentityFill(x) ? '#3a4356' : COL.muted);
// Background wash alphas for a hex, modulated by its status HEAT (hive/status.js hiveHeat): a COLD
// xell (violet/blue — provisioning/ready) sits darker (a fainter wash) and a HOT one (orange/red —
// production / a held land or ship) glows brighter, so activity/urgency reads off the fill before the
// hue. Returns {top,bot} gradient alphas; `hover` lifts both a notch. The flower centre passes a
// higher base so the focused bloom stays vivid at every heat.
function heatWash(x, hover, base = 0) {
  // The two IDENTITY fills (router white / production lime) are painted near-OPAQUE so they read as
  // "painted", not "tinted": a white or lime WASH over the dark pane would be grey/olive, which is the
  // status palette's job, not an identity fill. The status HEAT scale stays for every other hex.
  if (isIdentityFill(x)) {
    const lift = hover ? 0.04 : 0;
    return { top: Math.min(1, base + lift + 0.9), bot: Math.min(1, base + lift + 0.8) };
  }
  const heat = x?.hive_status ? hiveHeat(x.hive_status) : 0.4;
  const lift = hover ? 0.04 : 0;
  return {
    top: base + lift + 0.12 + heat * 0.22,
    bot: base + lift + 0.04 + heat * 0.12,
  };
}
const shortSlug = (s) => String(s || '');
const stripBranch = (b) => String(b || '').replace(/^spinoff\//, '');
// The first NON-EMPTY line of a brief (markdown '#' headings stripped), or null. This is how a
// manager's directive is shown short: a hexagon/seam can hold one line, and the first line of the
// programme a human typed is what distinguishes one manager from another.
const firstLine = (s) => {
  for (const raw of String(s || '').split(/\r?\n/)) {
    const line = raw.replace(/^#+\s*/, '').trim();
    if (line) return line;
  }
  return null;
};

// ── a MANAGER zee is not a work-cell ─────────────────────────────────────────
// A manager has ZERO push/PR access to the xource (refused in server/src/queenzee/xellgit.js's
// ctx(), the one door every git write verb passes through): it writes no code and lands none. So its
// head sha and its diffstat count work it can never land — noise dressed as progress. Its hexagon
// therefore drops both and is drawn in the HARNESS BADGE's visual language instead (dashed seat +
// the persona disc it wears), spending the space on what a manager actually IS: its crew, and its
// read-only hold on production. (The predicate itself lives in hive/crew.js with the rest of the
// manager↔crew relation — every layer that draws the relation asks the same question of the same code.)
export { isManagerXell } from './crew.js';

// ── who WEARS a harness vs who its badge is FOR ──────────────────────────────
// `wearer_ids` is every live xell wearing the harness; `consumer_ids` is the subset the badge is
// drawn for — the xells that get a wire routed through its cell. A MANAGER is a wearer and never a
// consumer (server/src/lib/timeline.js), because a manager's hexagon is ALREADY drawn as that
// harness's persona: dashed seat + its avatar disc. Giving the same harness its own cell beside the
// manager seats the identical avatar twice and spends a grid cell saying what the manager xell
// already says. So a harness worn by managers ONLY earns no cell at all — it still travels in the
// payload, because the manager hexagon needs its art.
export const wearersOf = (h) => h?.wearer_ids || h?.consumer_ids || [];   // old payloads: wearers = consumers
// …and on a NESTED level only the harnesses a xell ON THAT LEVEL consumes: the honeycomb draws one
// level of the work-node tree, and a badge for a zee standing on another level is a cell (and a wire
// junction) pointing at nothing you can see. `onLevelIds` = the ids of the xells this level draws;
// omitted, every consumed harness is badged (the old, level-blind behaviour).
export const badgedHarnesses = (harnesses = [], onLevelIds = null) => (harnesses || []).filter((h) => {
  const consumers = h?.consumer_ids || [];
  if (!consumers.length) return false;
  return !onLevelIds || consumers.some((id) => onLevelIds.has(id));
});

// ── a manager and its CREW ───────────────────────────────────────────────────
// The relation itself — who is crew, who is live, which xell the hive is focused on, and the DASH that
// says "related" in every layer — lives in hive/crew.js, because the honeycomb is not the only view
// that draws it: the wire overlay (Connectors.jsx) and the git graph's dots (GraphPane.jsx) draw the
// same relationship over the same fleet, and a second copy of the rule is exactly the bug #24 removed
// from this file. Re-exported here so a caller that reads the honeycomb's vocabulary finds it.
export { isLiveXell, crewLinks, relatedTo, focusIdOf, hexDim, relationTag, REL_DASH } from './crew.js';

// What a manager's hexagon says, as data (pure — unit-tested; the drawing below only paints it).
export function managerCard(x, crew = []) {
  const list = crew || [];
  const busy = list.filter((w) => w.cli_active === true || w.zee_status === 'working').length;
  // anything the hive is holding for a human on a crew member: land?/ship?/prod?/seed?/tend?/done?
  const waiting = list.filter((w) => /(Request|Hint|Suggest)$/.test(w.hive_status || '')).length;
  // Two short lines, not one long one: a hexagon is ~14 characters wide at a readable size, so the
  // count rides the identity seam and the activity gets the line a worker spends on its diffstat.
  const crewLine = list.length ? `⬡ ${list.length} crew` : '⬡ no crew yet';
  const activity = [busy ? `▶ ${busy} working` : null, waiting ? `⚑ ${waiting} waiting` : null]
    .filter(Boolean).join(' · ') || null;
  // A pointy-top hex narrows fast toward its bottom vertex — the line under the status pill has only
  // ~half the card's width — so the compact card gets the short form and the bloom's petal the full one.
  const grip = x?.db_coupling === 'db-prod-readonly' ? 'read-only'
    : x?.db_coupling === 'db-shared-prod' ? 'read/write'
    : null;
  return {
    label: `⬢ ${shortSlug(x?.slug)}`,
    role: 'manager',
    crew: crewLine,
    activity,
    count: list.length,
    busy,
    waiting,
    prod: grip ? `🛡 prod · ${grip}` : null,
    prodShort: grip ? `🛡 ${grip}` : null,
    // What this manager is FOR — the first line of the directive/programme it was given (the task
    // brief a human typed when adding it, or DEFAULT_MANAGER_BRIEF). This is what tells one manager
    // apart from another at a glance; the full text is in the directive panel.
    directive: x?.task_text ? firstLine(x.task_text) : null,
  };
}

// The facts a xell HOVER TOOLTIP shows — pure, so the imperative DOM code stays dumb and a test can
// assert the content without a browser. The directive is the xell's own brief (task_text) first
// line; the status is the same hive status label the hexagon's pill paints.
//
// `fault` names the failing readiness check VERBATIM (the preflight rule — "the check, named, or a
// human goes looking", provision-proof §4.8): preflight_error when the DSN probe failed, else
// proof_error when the burn-in found a broken chip. A dirty hexagon without the named check sends
// a human looking; with it, they know what to DO.
export function xellTooltipParts(x) {
  // A LOST DEV DATABASE is a fault of its own: xell.db_coupling still claims a binding while
  // nothing serves it, and the preflight may not have run since (a vacant xell, or a db dropped
  // under a working one). Naming it HERE is what sends an operator to the bind/re-bind row instead
  // of into the zee's session. Null when the binding is intact — including on production, whose
  // database is not a dev binding.
  const dbBinding = xellDbBinding(x);
  return {
    head: x?.slug || '—',
    role: x?.zee_type === 'manager' ? '⬢ manager' : 'worker',
    manager: x?.zee_type === 'manager',
    directive: x?.task_text ? firstLine(x.task_text) : null,
    status: hiveStatusLabel(x),
    fault: x?.preflight_error || x?.proof_error || null,
    dbFault: dbBinding.lost ? `this xell has lost its dev database — ${dbBinding.lostLabel}` : null,
  };
}

// The facts a WORK-NODE hover tooltip shows — the counterpart of xellTooltipParts for a cell that
// is a work item (a task/activity rendered as a vacant seat, or a xell-backed node), pure so the
// imperative DOM code stays dumb and a test can assert the content without a browser. `kind` is the
// work_item_kind ('project'|'activity'|'task'); `children` is the open-card count (the ⬡ chip).
export function workNodeTooltipParts(it) {
  return {
    head: it?.title || '—',
    kind: it?.kind || 'task',
    kindLabel: it?.kind ? `${it.kind.charAt(0).toUpperCase()}${it.kind.slice(1)}` : 'Task',
    status: it?.status || 'queued',
    children: Number(it?.work_children) || 0,
  };
}
// compact burn formatters (mirror the dashboard's fmtTok/fmtUsd) for the per-xell burn on the flower
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0));
const fmtUsd = (n) => '$' + (n >= 100 ? Math.round(n) : (n || 0).toFixed(2));

// A zee is ACTIVELY WORKING when its CLI is live (cli_active) or it reports the working status.
// The honeycomb shows that with a yellow blinking dot beside the diff; the animation loop that makes
// it blink only runs while at least one xell is busy (see the effect in HiveCanvas).
const isBusyZee = (x) => !x.is_production && (x.cli_active === true || x.zee_status === 'working');
const isPaused = (x) => !x.is_production && x.hive_status === 'occ-paused';
function drawBusyDot(ctx, x, y, r) {
  const a = 0.2 + 0.8 * (0.5 + 0.5 * Math.sin(performance.now() / 300));   // blink
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = withAlpha('#ffd93b', a);
  ctx.shadowColor = '#ffd93b'; ctx.shadowBlur = r * 1.6 * a;
  ctx.fill();
  ctx.restore();
}
// THE OVER-BUDGET SPEND-ALERT (migration 206): a pulsing red ring around the whole hexagon plus a
// red "!" badge pinned to the upper-right vertex — drawn for a xell whose cumulative spend on a
// provider exceeded the project's per-provider alert amount. Painted OUTSIDE the card clip (like
// the relation mark) so it reads as a badge on the cell, never buried under the card's own lines.
// `ba` is the fleet row's burn_alert: { open, provider, cost, limit }.
function drawBurnAlert(ctx, cx, cy, size, ba) {
  if (!ba?.open) return;
  const pulse = 0.55 + 0.45 * Math.sin(performance.now() / 260);
  // 1. the pulsing ring — one pass just outside the hex edge, stroked with a glow so even a tiny
  // hex reads "alert" from across the room.
  ctx.save();
  hexPath(ctx, cx, cy, size + 2.5);
  ctx.lineWidth = 2;
  ctx.strokeStyle = withAlpha(COL.error, 0.35 + 0.55 * pulse);
  ctx.shadowColor = COL.error;
  ctx.shadowBlur = 6 * pulse;
  ctx.stroke();
  ctx.restore();

  // 2. the badge at the upper-right vertex (hexCorners i=0: 330° math, cos=√3/2, sin=-½) — the
  // mirror of the provider coin at upper-left, so the two corners of a hexagon carry its two facts:
  // WHO is thinking (upper-left) and whether it is over budget (upper-right).
  if (size < 24) return;                       // too small to read a badge — the ring says it
  const angle = (-30 * Math.PI) / 180;
  const dist = size * 0.80;
  const bx = cx + dist * Math.cos(angle);
  const by = cy + dist * Math.sin(angle);
  const br = Math.max(4, size * 0.14);
  ctx.save();
  ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2);
  ctx.fillStyle = withAlpha(COL.error, 0.92);
  ctx.shadowColor = COL.error; ctx.shadowBlur = br * 0.8 * pulse;
  ctx.fill();
  ctx.lineWidth = 1.2; ctx.strokeStyle = '#0d1017'; ctx.stroke();
  ctx.font = `800 ${br * 1.3}px 'Segoe UI', sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.fillText('!', bx, by + 0.5);
  ctx.restore();
}

// THE MEDIC CALL BADGE (migration 256): a xell with a LIVE call — one OPEN (awaiting a human
// dispatch) or ATTENDED by a medic that is no longer live — wears a ⛑ pinned to its LOWER-RIGHT
// vertex. It is a BADGE, deliberately not a hive_status colour: a xell can be working, idle or
// awaiting-done and still be blocked behind an infra fault, so the colour must keep meaning what it
// means. Geometry is the burn-alert "!" badge's, mirrored across the horizontal axis (30° math =
// hexCorners i=1): the two right vertices carry the two "look here" facts — over budget above, the
// medic below — while identity (the provider coin) keeps the upper-left. Painted OUTSIDE the card
// clip, last, like the burn alert. `mc` is the fleet row's medic_call: { live, kind } (null = none).
// The disc is WHITE with the glyph in medic red, so it reads as its own thing beside the red "!"
// (and stays legible if the ⛑ falls back to a monochrome glyph, where fillStyle is what paints it).
function drawMedicBadge(ctx, cx, cy, size, mc) {
  if (!mc?.live) return;
  if (size < 24) return;                 // too small to read a badge — the same bail-out as the "!"
  const pulse = 0.55 + 0.45 * Math.sin(performance.now() / 260);
  const angle = (30 * Math.PI) / 180;    // 30° math = the lower-right vertex
  const dist = size * 0.80;
  const bx = cx + dist * Math.cos(angle);
  const by = cy + dist * Math.sin(angle);
  const br = Math.max(4, size * 0.14);
  ctx.save();
  ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2);
  ctx.fillStyle = withAlpha('#ffffff', 0.95);
  ctx.shadowColor = COL.error; ctx.shadowBlur = br * 0.9 * pulse;
  ctx.fill();
  ctx.lineWidth = 1.2; ctx.strokeStyle = '#0d1017'; ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.font = `800 ${br * 1.3}px 'Segoe UI', sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = COL.error;
  ctx.fillText('⛑', bx, by + 0.5);
  ctx.restore();
}

// Red pause icon (two vertical bars) drawn where the yellow "working" dot would be — used when a xell
// is paused (fleet-wide, project-scoped or per-xell). The ⏸ character is clear enough at hex scales.
function drawPausedIcon(ctx, x, y, r) {
  ctx.save();
  ctx.font = `600 ${r * 2}px 'Segoe UI', sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = COL.error;
  ctx.globalAlpha = 0.8;
  // Two vertical bars (⏸ pause symbol) — drawn as actual bars for crispness at any size
  const bw = r * 0.3, gap = r * 0.4, h = r * 1.5;
  const x0 = x - (bw * 2 + gap) / 2;
  ctx.fillRect(x0, y - h / 2, bw, h);
  ctx.fillRect(x0 + bw + gap, y - h / 2, bw, h);
  ctx.restore();
}
const nick = (name) => {
  const s = String(name || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).slice(0, 3).toUpperCase().padStart(3, '0');
};
function ageText(iso) {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
function fit(ctx, s, maxW) {
  s = String(s ?? '');
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
  }
  return s.slice(0, lo) + '…';
}
function withAlpha(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// A xell's machine (from its server container's docker context).
function machineOf(x, machines) {
  const ctx = (x.stack || []).find((c) => c.role === 'server' && c.docker_ctx)?.docker_ctx
    || (x.stack || []).find((c) => c.docker_ctx)?.docker_ctx || null;
  if (!ctx) return null;
  const m = (machines || []).find((mm) => mm.docker_ctx === ctx);
  return m ? (m.key || m.label || ctx) : ctx;
}
// "no — 2 unlanded" | "no — dirty" | "ready": the zee-facing ship gate answer, derived the same
// way the old card derived it (unlanded = commits ahead of main; dirty = uncommitted files).
function shipLine(x, diff) {
  if (x.is_production) return null;
  if (!diff) return null;
  if (diff.ahead > 0) return `no — ${diff.ahead} unlanded`;
  if (diff.dirty > 0) return `no — dirty`;
  // Landed AND already contained in the live prod commit → its work is deployed. Say so instead of
  // dangling "ship ready" forever on a xell whose commits are already in production.
  if (diff.in_prod) return 'shipped';
  return 'ready';
}

// Draw a run of differently-coloured text segments centred on `cx` at baseline `y`. `ctx.font` must
// already be set by the caller (all segments share one font — that's what makes the widths add up).
// Used for every colored diffstat (git convention: insertions green, deletions red) so the commit
// hex, the diff·age facet and the compact hex's source-diff line all share one implementation.
function drawDiffRow(ctx, cx, y, parts) {
  const widths = parts.map((p) => ctx.measureText(p.t).width);
  const total = widths.reduce((a, b) => a + b, 0);
  let x0 = cx - total / 2;
  const prevAlign = ctx.textAlign;
  ctx.textAlign = 'left';
  parts.forEach((p, i) => { ctx.fillStyle = p.c; ctx.fillText(p.t, x0, y); x0 += widths[i]; });
  ctx.textAlign = prevAlign;
}

// ── text that FILLS its hex ────────────────────────────────────────────────────
// The honeycomb used to pin every label to a fixed fraction of the hex radius (`size * 0.15` …),
// capped small — so a hex could be huge and its diffstat still a whisper. These three helpers size
// text to the room it actually has instead: measure it, grow it to fill the width, and wrap it onto
// a second line rather than shrink-to-truncate when a single line won't fit.

// Interior half-width of a pointy-top hex `dy` above/below its centre. The full flat-width holds
// within the middle band (|dy| ≤ size/2) then tapers straight to the top/bottom vertex — so a line
// drawn off-centre knows the real room it has and text can fill right up to the slanted edges
// without spilling past them.
function hexHalfWidthAt(size, dy) {
  const w = hexWidth(size) / 2;
  const a = Math.abs(dy);
  if (a <= size / 2) return w;
  if (a >= size) return 0;
  return (w * (size - a)) / (size / 2);
}

// Grow a font to FILL `maxW`: binary-search a pixel size in [minPx,maxPx] so `text` is as wide as it
// can be without crossing maxW. `fontFn(px)` builds the CSS font string (weight/family are the
// caller's). Leaves ctx.font set to the winner and returns the chosen px. This is the core of
// "size text to fill the space" — text is measured and scaled up, not fixed to the hex radius.
function fillFont(ctx, text, maxW, minPx, maxPx, fontFn) {
  if (maxPx <= minPx) { ctx.font = fontFn(minPx); return minPx; }
  let lo = minPx, hi = maxPx, best = minPx;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    ctx.font = fontFn(mid);
    if (ctx.measureText(text).width <= maxW) { best = mid; lo = mid; } else hi = mid;
  }
  ctx.font = fontFn(best);
  return best;
}

// Break `text` into at most `maxLines` lines that each fit `maxW` at the CURRENT ctx.font, splitting
// at word/slug joints (space / slash / underscore / hyphen) so a long branch like
// `adjust-text-sizes-…` wraps at its dashes instead of being cut off. Only the overflowing final
// line is ellipsised — wrap first, truncate as a last resort. One line is returned when it fits.
function wrapText(ctx, text, maxW, maxLines = 2) {
  text = String(text ?? '');
  if (maxLines <= 1 || ctx.measureText(text).width <= maxW) return [fit(ctx, text, maxW)];
  const toks = text.match(/[^\s/_-]+[\s/_-]*|[\s/_-]+/g) || [text];
  const lines = [];
  let cur = '';
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (cur && ctx.measureText(cur + tk).width > maxW) {
      lines.push(fit(ctx, cur.trimEnd(), maxW));
      cur = tk;
      if (lines.length === maxLines - 1) { cur += toks.slice(i + 1).join(''); break; }
    } else {
      cur += tk;
    }
  }
  lines.push(fit(ctx, cur.trimEnd(), maxW));
  return lines;
}

// Draw a coloured diffstat (the git-convention +ins/−del run) sized to FILL its hex, wrapping onto a
// second line when it can't fit one. `parts` is the [{t,c}] run; `split` is the index the row breaks
// at (head above, tail below) when wrapping is allowed. Returns `{ y, width, wrapped }` describing the
// first drawn line, so the caller can pin the "actively working" dot beside it.
function drawDiffFilled(ctx, cx, cy, parts, { maxW, minPx, maxPx, weight = 600, split = null }) {
  const fontFn = (px) => `${weight} ${px}px 'Cascadia Code', monospace`;
  const full = parts.map((p) => p.t).join('');
  ctx.font = fontFn(minPx);
  const wrap = split != null && split > 0 && split < parts.length && ctx.measureText(full).width > maxW;
  if (!wrap) {
    fillFont(ctx, full, maxW, minPx, maxPx, fontFn);
    drawDiffRow(ctx, cx, cy, parts);
    return { y: cy, width: ctx.measureText(full).width, wrapped: false };
  }
  const head = parts.slice(0, split), tail = parts.slice(split);
  const headTxt = head.map((p) => p.t).join(''), tailTxt = tail.map((p) => p.t).join('');
  // both lines share one size (the smaller of the two fits) so the stat reads as one unit
  const pxH = fillFont(ctx, headTxt, maxW, minPx, maxPx, fontFn);
  const pxT = fillFont(ctx, tailTxt, maxW, minPx, maxPx, fontFn);
  const px = Math.min(pxH, pxT);
  const gap = px * 0.32;
  const y1 = cy - (px + gap) / 2, y2 = cy + (px + gap) / 2;
  ctx.font = fontFn(px);
  drawDiffRow(ctx, cx, y1, head);
  drawDiffRow(ctx, cx, y2, tail);
  return { y: y1, width: ctx.measureText(headTxt).width, wrapped: true };
}

// The "this stat is a link" affordance: a hairline under the drawn diffstat plus a small muted
// caption. The flower's two diff petals open the DIFF VIEWER when clicked, and on a canvas there is
// no cursor:pointer to discover by hovering half a pixel — so the affordance has to be drawn.
// A falsy `caption` draws the hairline ALONE — for a facet whose next line already carries the words
// (the crew facet says "hover a dot · click to open" there, because it has one text line to spend and
// spending it twice would push the row out of the petal).
function drawStatLink(ctx, cx, row, caption) {
  const y = row.y + Math.max(6, row.width * 0.02);
  ctx.save();
  ctx.strokeStyle = withAlpha(COL.muted, 0.45);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx - row.width / 2, y);
  ctx.lineTo(cx + row.width / 2, y);
  ctx.stroke();
  if (caption) {
    ctx.fillStyle = withAlpha(COL.muted, 0.75);
    ctx.font = "9px 'Segoe UI', sans-serif";
    ctx.textAlign = 'center';
    ctx.fillText(caption, cx, y + 7);
  }
  ctx.restore();
}

// A tiny role glyph, canvas-drawn to match the DOM chip's SVG icons (Container.jsx / styles.css) —
// same silhouette (cylinder / rack bars / browser window), same low-opacity white stroke.
function drawRoleIcon(ctx, role, cx, cy, s) {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = Math.max(1, s * 0.13);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (role === 'db') {
    const rx = s * 0.5, ry = s * 0.2, top = cy - s * 0.32, bot = cy + s * 0.32;
    ctx.beginPath(); ctx.ellipse(cx, top, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - rx, top); ctx.lineTo(cx - rx, bot);
    ctx.bezierCurveTo(cx - rx, bot + ry, cx + rx, bot + ry, cx + rx, bot);
    ctx.lineTo(cx + rx, top);
    ctx.stroke();
  } else if (role === 'server') {
    const bw = s * 1.05, bh = s * 0.38, gap = s * 0.16;
    ctx.strokeRect(cx - bw / 2, cy - gap / 2 - bh, bw, bh);
    ctx.strokeRect(cx - bw / 2, cy + gap / 2, bw, bh);
  } else if (role === 'webapp') {
    const bw = s * 1.05, bh = s * 0.85;
    ctx.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
    ctx.beginPath();
    ctx.moveTo(cx - bw / 2, cy - bh / 2 + bh * 0.3); ctx.lineTo(cx + bw / 2, cy - bh / 2 + bh * 0.3);
    ctx.stroke();
  }
  ctx.restore();
}

// The real container box — nick + type icon + health dot — rendered wherever a container needs to
// be shown as itself rather than as a dot (the flower's CONTAINERS facet, and the compact hex's
// upper-half stack). Mirrors ContainerChip (Container.jsx): role-tinted rounded box, icon on top,
// nick below, health dot pinned to the top-right corner.
function drawContainerBox(ctx, cx, cy, w, h, c) {
  const r = Math.min(6, w * 0.18, h * 0.18);
  ctx.beginPath();
  ctx.roundRect(cx - w / 2, cy - h / 2, w, h, r);
  const tint = ROLE_TINT[c.role];
  ctx.fillStyle = tint ? withAlpha(tint, 0.18) : withAlpha('#0a0d13', 0.72);
  ctx.fill();
  ctx.lineWidth = 1; ctx.strokeStyle = withAlpha(COL.line, 1); ctx.stroke();
  drawRoleIcon(ctx, c.role, cx, cy - h * 0.16, Math.min(w, h) * 0.62);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.max(8, h * 0.24)}px 'Cascadia Code', monospace`;
  ctx.fillStyle = COL.text;
  ctx.fillText(nick(c.name), cx, cy + h * 0.32);
  ctx.beginPath(); ctx.arc(cx + w / 2 - 4, cy - h / 2 + 4, Math.max(2, h * 0.08), 0, Math.PI * 2);
  ctx.fillStyle = c.health ? (HEALTH[c.health] || HEALTH.unknown) : withAlpha(COL.muted, 0.4);
  ctx.fill();
}

// The CONTAINERS facet draws its three container icons at 75% of their natural size (operator ask:
// smaller icons). Both the drawer AND the right-click hit-test read the geometry from ONE place so a
// click lands exactly on the box that was painted.
const CONTAINER_ICON_SCALE = 0.75;
function containerBoxLayout(cx, cy, size) {
  const boxW = size * 0.42 * CONTAINER_ICON_SCALE;
  const boxH = size * 0.56 * CONTAINER_ICON_SCALE;
  const gapx = size * 0.46;                       // spacing unchanged — only the boxes shrink
  const y = cy + size * 0.08;
  return { boxW, boxH, gapx, y, cxOf: (i) => cx + (i - 1) * gapx };
}
// World-space rects of the expanded flower's container icons (CONTAINERS petal = centers[3]), each
// carrying its FULL stack container so a right-click can open the same ContainerMenu the inventory
// uses. Present containers only — an absent slot is a dashed placeholder with nothing to act on.
const STACK_ROLES = ['db', 'server', 'webapp'];
function flowerContainerRects(centers, size, x) {
  const c3 = centers[3];
  if (!c3) return [];
  const [cx, cy] = c3;
  const { boxW, boxH, y, cxOf } = containerBoxLayout(cx, cy, size);
  const stack = x.stack || [];
  const out = [];
  STACK_ROLES.forEach((role, i) => {
    const c = stack.find((s) => s.role === role);
    if (!c) return;
    const px = cxOf(i);
    out.push({ x: px - boxW / 2, y: y - boxH / 2, w: boxW, h: boxH, c });
  });
  return out;
}

// ── offset-grid helpers (odd rows shift right — matches layoutHoneycomb) ───────
const cellKey = (row, col) => row + ',' + col;
function cellCenter(row, col, size, originX, originY) {
  const w = hexWidth(size);
  return [originX + w / 2 + col * w + (row % 2 ? w / 2 : 0), originY + size + row * rowStep(size)];
}
// The six neighbours of an offset cell (odd-r layout).
function cellNeighbors(row, col) {
  const odd = row % 2 === 1;
  return [
    [row, col - 1], [row, col + 1],
    [row - 1, odd ? col : col - 1], [row - 1, odd ? col + 1 : col],
    [row + 1, odd ? col : col - 1], [row + 1, odd ? col + 1 : col],
  ];
}

// Cells around (row,col) in RINGS, nearest first — a breadth-first walk of the offset lattice out to
// `radius` hops. This is what lets a manager's crew be seated AROUND it: ring 1 is its six touching
// neighbours, ring 2 the twelve beyond, and so on, so a crew stays a visually contiguous cluster
// however large it grows.
function cellsAround(row, col, radius = 4) {
  const seen = new Set([cellKey(row, col)]);
  const out = [];
  let frontier = [[row, col]];
  for (let hop = 0; hop < radius; hop++) {
    const next = [];
    for (const [r, c] of frontier) {
      for (const [nr, nc] of cellNeighbors(r, c)) {
        const k = cellKey(nr, nc);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push([nr, nc]);
        out.push([nr, nc]);
      }
    }
    frontier = next;
  }
  return out;
}

// ── SEATING: a manager's crew sits NEXT TO IT ─────────────────────────────────
// The honeycomb used to lay xells out in pure reading order, which scatters a manager's workers
// across the grid and makes "who belongs to whom" unreadable — the one relationship the hive now
// has. So seating happens in two passes: every MANAGER takes the next free cell and its crew fills
// the free cells nearest to it (ring by ring); everyone else then fills what is left, in reading
// order. With no managers in the fleet this is byte-for-byte the old layout.
//
// `pinned` keeps a cell for a xell whose position is already decided (the expanded flower), and
// `reserved` blocks the cells the flower's petals consume. Pure, so it can be unit-tested.
export function seatXells(list, cols, { reserved = new Set(), pinned = {} } = {}) {
  const cells = {};
  const taken = new Set(reserved);
  const place = (id, rc) => { cells[id] = rc; taken.add(cellKey(rc[0], rc[1])); };
  const free = (r, c) => r >= 0 && c >= 0 && c < cols && !taken.has(cellKey(r, c));
  let scan = 0;
  const nextFree = () => {
    for (;;) {
      const row = Math.floor(scan / cols), col = scan % cols;
      scan++;
      if (free(row, col)) return [row, col];
    }
  };

  for (const [id, rc] of Object.entries(pinned)) if (rc) place(id, rc);

  const managers = list.filter((x) => x.zee_type === 'manager');
  for (const m of managers) {
    if (!cells[m.id]) place(m.id, nextFree());
    const [mr, mc] = cells[m.id];
    const crew = list.filter((w) => w.manager_xell_id === m.id && !cells[w.id]);
    if (!crew.length) continue;
    const ring = cellsAround(mr, mc, Math.max(2, Math.ceil(Math.sqrt(crew.length)) + 1));
    let i = 0;
    for (const w of crew) {
      let seat = null;
      while (i < ring.length && !seat) {
        const [r, c] = ring[i++];
        if (free(r, c)) seat = [r, c];
      }
      place(w.id, seat || nextFree());   // a crew bigger than the room around it spills into the grid
    }
  }

  for (const x of list) if (!cells[x.id]) place(x.id, nextFree());
  return cells;
}

// Connector wires thread the corridors BETWEEN hexes, so the honeycomb is drawn spaced: each hex is
// shrunk inside its (gapless) layout cell just enough to open a SINGLE-LANE corridor. Traces no
// longer split into parallel channels (Connectors collapses shared corridors into one dashed
// alternating-colour line), so the gap no longer grows with the number of traces — a hex keeps
// (nearly) its full cell size whatever the fleet. The routing lattice (<Connectors>) still uses
// the full CELL size so it stays connected; only the drawn hex shrinks. WIRE_PITCH is the on-screen
// width one trace needs (stroke + clearance).
const WIRE_PITCH = 6;

export default function HiveCanvas({ xells, diffs, timeline, orientation, honeySide, onOpenSession, machines,
                                    expandedId, onExpand, hexPosRef, harnessPosRef, onGeometry, onAction, onContainerMenu,
                                    hoverRef, setHover, subscribeHover, redrawKey, showHarness = true,
                                    queenzeeActivity = [], shipping = [], onQueenzeeTerminal, onQueenzeeLogs,
                                    // The queenzee node's TERMINAL availability, resolved by App.jsx:
                                    // 'ready' (a prod server shell can open) | 'down' (prod server exists
                                    // but the shell would fail — surface it) | 'none' (no prod server —
                                    // the node is explicitly disabled, never a silent dead click).
                                    qzTerminalStatus = 'ready',
                                    // ── the WORK-NODE hierarchy (App's hive levels) ──────────────
                                    // The list is not only xells any more: a cell whose `hex_kind` is
                                    // 'project' is a top-level work_node (a project), and 'worknode'
                                    // is a child work_node with no live xell (a vacant seat). Clicks
                                    // on them route here instead of the flower.
                                    onOpenProject, onOpenNode, onNodeAssign,
                                    // ── the '+ hexagon' create menu ──────────────────────────────
                                    // Clicking the persistent + hexagon opens a DOM menu; the four
                                    // options call back here (App decides what each opens — the
                                    // dispatch composer, the manager variant, the work tracker, or a
                                    // new work node). kind ∈ 'prompt'|'manager'|'ticket'|'project'
                                    // |'activity'|'task'.
                                    onPlusAction,
                                    // ── a task/activity hexagon's right-click menu ───────────────
                                    // onNodeAction(verb, item) — verb ∈ 'open'|'deploy'|'done'|'cancel'
                                    // (hive/workNode.js#workNodeMenuItems); App owns every confirm.
                                    onNodeAction }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const geomRef = useRef({ hexes: [], harnesses: [], flower: null, buttons: null, containers: null, plus: null });
  const imgCacheRef = useRef(new Map());   // avatar_url → HTMLImageElement (harness badge art)
  const drawRef = useRef(() => {});        // latest draw(), so an image onload can trigger a redraw
  const viewRef = useRef({ x: 0, y: 0, k: 1 });          // pan offset + zoom (world → screen)
  const dragRef = useRef(null);
  const pointersRef = useRef(new Map());   // active pointers: pointerId → {x,y} in canvas space
  const pinchRef = useRef(null);           // active two-finger pinch: start-geometry snapshot
  const [size, setSize] = useState({ w: 0, h: 0 });
  const rafRef = useRef(0);
  const setExpandedId = onExpand || (() => {});
  const emitHover = setHover || (() => {});
  // ── the right-click xell context menu ───────────────────────────────────────
  // {x,y} = client coords the DOM menu is fixed at, id = the xell it targets. The menu reuses the
  // flower's action list (xellContextMenuItems), so a right-click is a shortcut to the SAME verbs —
  // no flower required. DOM (not canvas): it is a clickable list, and a canvas-drawn one would be
  // swallowed by the next redraw.
  const [ctxXell, setCtxXell] = useState(null);
  // ── the QUEENZEE node's right-click menu (DOM, like the xell one): {x,y} at the cursor ──
  const [ctxQueenzee, setCtxQueenzee] = useState(null);
  // A vacant TASK/ACTIVITY hexagon's right-click menu ({ x, y, id }) — the node's own verbs.
  const [ctxNode, setCtxNode] = useState(null);
  // ── the '+ hexagon' create menu (DOM, like the context menus): null closed | {x,y} open. The
  //    menu has a MAIN level (prompt/manager/ticket/work_node) and, under work_node, a SUB level
  //    (project/activity/task) — both are clickable DOM, never canvas-painted buttons. ──
  const [plusMenu, setPlusMenu] = useState(null);   // {x, y, sub:false}
  const [plusSub, setPlusSub] = useState(false);    // true = the work_node sub-menu is showing
  // ── queenzee↔xell activity arrows: xell_id → {dir,kind,t0,_id}. Fed by the SSE stream's
  //    queenzee-activity events (App.jsx → queenzeeActivity prop), drained here, drawn as
  //    animated dashed lines in a RAF loop while any are alive. ──
  const interactionsRef = useRef(new Map());
  const drainedRef = useRef(new Set());        // event _ids already turned into arrows
  const hoverWorldRef = useRef({ x: NaN, y: NaN });   // last pointer pos in world space (queenzee hover)
  // ── canvas button tooltip: DOM overlay created imperatively so onPointerMove never re-renders ──
  const tipRef = useRef({ el: null, kind: null, tip: null });  // .el = DOM element, .kind/.tip = current verb
  // ── xell hover tooltip: the directive + status of the xell under the cursor. The same imperative
  //    trick as the button tooltip (a DOM element updated in place), so hovering the fleet never
  //    re-renders the canvas. A hexagon can only hold one line of its directive — the tooltip is
  //    where a human reads what THIS xell is FOR and what state it is in, unclipped. ──
  const xellTipRef = useRef({ el: null, id: null });  // .el = DOM element, .id = xell it currently shows
  // the base commit a xell sits on (for tying a hex hover to its commit dot, and vice-versa)
  const baseOf = useCallback((id) => (timeline?.xells || []).find((t) => t.id === id)?.base_commit || null, [timeline]);
  const xellOf = (id) => (xells || []).find((x) => x.id === id) || null;
  const hideXellTooltip = () => {
    const tip = xellTipRef.current;
    if (tip.el) { tip.id = null; tip.el.style.display = 'none'; }
  };
  // Paint the xell hover tooltip for `xell` at the cursor. Content is rebuilt only when the hovered
  // xell CHANGES (text nodes via textContent, so a brief can never be injected as markup); position
  // updates every move. Below the cursor, because this tooltip wraps and can be taller than a button's.
  const showXellTooltip = (xell, e) => {
    if (!xell) { hideXellTooltip(); return; }
    const tip = xellTipRef.current;
    if (!tip.el) {
      tip.el = document.createElement('div');
      tip.el.className = 'hive-xell-tooltip';
      wrapRef.current?.appendChild(tip.el);
    }
    if (tip.id !== xell.id) {
      tip.id = xell.id;
      tip.el.textContent = '';
      const parts = xellTooltipParts(xell);
      const head = document.createElement('div');
      head.className = 'hive-xt-head';
      head.textContent = parts.head;
      const role = document.createElement('span');
      role.className = `hive-xt-role${parts.manager ? ' mgr' : ''}`;
      role.textContent = parts.role;
      head.appendChild(role);
      tip.el.appendChild(head);
      const dir = document.createElement('div');
      dir.className = `hive-xt-dir${parts.directive ? '' : ' none'}`;
      dir.textContent = parts.directive ? `📜 ${parts.directive}` : 'no directive';
      tip.el.appendChild(dir);
      const st = document.createElement('div');
      st.className = 'hive-xt-status';
      st.textContent = `status · ${parts.status}`;
      tip.el.appendChild(st);
      // The failing readiness check, NAMED — a dirty hexagon without this sends a human looking.
      if (parts.fault) {
        const fault = document.createElement('div');
        fault.className = 'hive-xt-fault';
        fault.textContent = `⚠ ${parts.fault}`;
        tip.el.appendChild(fault);
      }
      // A LOST DEV DATABASE, named with the way back: the right-click row is the door
      // (xellContextMenuItems → the bind / re-bind panel).
      if (parts.dbFault) {
        const dbf = document.createElement('div');
        dbf.className = 'hive-xt-fault';
        dbf.textContent = `🛢 ${parts.dbFault} — right-click → Bind dev database`;
        tip.el.appendChild(dbf);
      }
    }
    const bb = wrapRef.current?.getBoundingClientRect();
    if (bb) {
      tip.el.style.left = `${e.clientX - bb.left + 14}px`;
      tip.el.style.top = `${e.clientY - bb.top + 18}px`;
    }
    tip.el.style.display = 'block';
  };
  // The WORK-NODE hover tooltip — the same imperative DOM pattern as showXellTooltip, one element,
  // content rebuilt only when the node CHANGES. Renders a task/activity node's title + kind + status,
  // which is exactly what a vacant work-node seat cannot fit on its hexagon (drawWorkNodeHex has
  // room for a title and a status word, but not a kind + a child count + the status read whole).
  const showWorkNodeTooltip = (item, e) => {
    if (!item) { hideXellTooltip(); return; }
    const tip = xellTipRef.current;
    if (!tip.el) {
      tip.el = document.createElement('div');
      tip.el.className = 'hive-xell-tooltip';
      wrapRef.current?.appendChild(tip.el);
    }
    if (tip.id !== `wn:${item.id}`) {
      tip.id = `wn:${item.id}`;
      tip.el.textContent = '';
      const parts = workNodeTooltipParts(item);
      const head = document.createElement('div');
      head.className = 'hive-xt-head';
      head.textContent = parts.head;
      const role = document.createElement('span');
      role.className = 'hive-xt-role';
      role.textContent = parts.kindLabel;
      head.appendChild(role);
      tip.el.appendChild(head);
      const dir = document.createElement('div');
      dir.className = 'hive-xt-dir';
      dir.textContent = `⬡ ${parts.kind}${parts.children ? ` · ${parts.children} open` : ''}`;
      tip.el.appendChild(dir);
      const st = document.createElement('div');
      st.className = 'hive-xt-status';
      st.textContent = `status · ${parts.status}`;
      tip.el.appendChild(st);
    }
    const bb = wrapRef.current?.getBoundingClientRect();
    if (bb) {
      tip.el.style.left = `${e.clientX - bb.left + 14}px`;
      tip.el.style.top = `${e.clientY - bb.top + 18}px`;
    }
    tip.el.style.display = 'block';
  };
  // One routing decision for both tooltips: a cell with a WORK_ITEM is a work node (a vacant seat
  // OR a xell-backed node — both carry it), so it shows the node's own title/kind/status; a plain
  // xell (no hex_kind) shows the xell's directive+status; a project cell shows neither.
  const cellTooltip = (x, e) => {
    if (x?.work_item) showWorkNodeTooltip(x.work_item, e);
    else if (!x?.hex_kind) showXellTooltip(x, e);
    else hideXellTooltip();
  };

  const expanded = expandedId ? (xells || []).find((x) => x.id === expandedId) : null;
  useEffect(() => { if (expandedId && !expanded) setExpandedId?.(null); }, [expandedId, expanded, setExpandedId]);

  // ── draw ──────────────────────────────────────────────────────────────────
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { w, h } = size;
    if (w <= 0 || h <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    const v = viewRef.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const list = xells || [];
    const tById = {};
    for (const tx of (timeline?.xells || [])) tById[tx.id] = tx;

    // honeycomb WORLD layout across the whole pane (initial view = identity, so world ≈ screen
    // until the user pans/zooms). The git graph is a separate pane; nothing is reserved here.
    // Kept tight on purpose — every pixel here is the flower's; pad only enough that a hex's edge
    // stroke doesn't clip against the pane border, and let hexes grow bigger (raised `max`) when
    // there are few enough xells that the honeycomb was previously capped well under the pane size.
    const pad = 6;
    // Two extra cells in the layout: the QUEENZEE node occupies the top-left cell (0,0) and the
    // persistent '+ hexagon' sits in the cell BESIDE it (0,1), so the grid must size for xells +
    // both reserved cells or the last xell would overflow the pane.
    const lay = layoutHoneycomb(list.length + 2, w - pad * 2, h - pad * 2, { min: 24, max: 168, pad: 6 });
    const cellSize = lay.size;                    // gapless layout cell → the routing lattice
    // corridor gap: a FIXED single-lane gap — the honeycomb no longer sizes itself by the number of
    // traces that must pass (the wire overlay collapsed parallel lanes into one dashed alternating-
    // colour line). Shrink the drawn hex within its cell just enough to open that one corridor, but
    // keep enough hex to stay legible.
    const gap = WIRE_PITCH;
    const drawSize = Math.max(cellSize * 0.5, cellSize - gap / SQRT3);   // shrink to open the gap
    const originX = pad, originY = pad;
    // SEATING (see seatXells): managers first, each with its crew in the free cells nearest to it,
    // then everyone else in reading order. Two passes because the flower's petals consume cells:
    // seat once to learn where the expanded xell sits, then re-seat with its six neighbours reserved
    // and its own cell pinned, so the bloom opens exactly where the hexagon already was.
    const cols = Math.max(1, lay.cols);
    // The QUEENZEE node is not a work-cell, and neither is the + hexagon beside it: both cells are
    // reserved before any xell is seated, so a xell (or a manager's crew reaching for its nearest
    // free cell) can never sit on either.
    const qzKey = cellKey(0, 0);
    const plusKey = cellKey(0, 1);
    const baseCells = seatXells(list, cols, { reserved: new Set([qzKey, plusKey]) });
    const reserved = new Set([qzKey, plusKey]);
    let cells = baseCells;
    if (expanded && baseCells[expanded.id]) {
      const [er, ec] = baseCells[expanded.id];
      reserved.add(cellKey(er, ec));
      for (const [nr, nc] of cellNeighbors(er, ec)) reserved.add(cellKey(nr, nc));
      cells = seatXells(list, cols, { reserved, pinned: { [expanded.id]: [er, ec] } });
    }
    const hexes = list.map((x) => {
      const [row, col] = cells[x.id];
      const [cx, cy] = cellCenter(row, col, cellSize, originX, originY);   // centres on the gapless grid
      return { x, id: x.id, row, col, cx, cy, size: drawSize, cell: cellSize, color: tById[x.id]?.color || null };
    });
    const hexById = {}; for (const hx of hexes) hexById[hx.id] = hx;

    // Every manager's CREW, and the harness art each xell wears — both needed BEFORE the hexes are
    // drawn, because a manager's hexagon is drawn as a persona badge (its harness avatar) over its
    // crew, not as a work-cell. The avatar loader is shared with the harness badges below (one image
    // cache; a load triggers one redraw).
    const harnesses = timeline?.harnesses || [];
    // LIVE crew only, both ways (crewLinks): a reaped/husk worker is counted by nobody and lights up
    // for nobody — the same rule the work tracker resolves a live zee with.
    const { crewOf, managerOf } = crewLinks(list);
    // WEARS it (wearer_ids), not "is a consumer of" it: a manager is a wearer but never a consumer,
    // because its hexagon IS the badge — the persona disc below is exactly the art this looks up.
    // Falling back to consumer_ids keeps an older payload (and the demo fixture) rendering.
    const harnessOf = (id) => harnesses.find((h) => wearersOf(h).includes(id)) || null;
    const getImg = (url) => {
      if (!url) return null;
      let img = imgCacheRef.current.get(url);
      if (!img) {
        img = new Image();
        img.onload = () => requestAnimationFrame(() => drawRef.current && drawRef.current());
        img.src = url;
        imgCacheRef.current.set(url, img);
      }
      return img;
    };

    // hover highlight: a hovered hex, a hovered commit dot, OR a hovered harness badge lights up the
    // matching hex(es). Hovering a harness highlights every xell that WEARS it — the reverse of a
    // xell hover highlighting the harness it wears. Wearers, not consumers: a manager wears it and
    // belongs in that highlight even though it never takes a cell or a wire from it.
    const H = hoverRef ? hoverRef.current : { id: null, commit: null, harness: null };
    const hovHarness = H.harness ? harnesses.find((h) => h.id === H.harness) : null;
    const hovHarnessConsumers = new Set(wearersOf(hovHarness));
    const hoverActive = !!(H.id || H.commit || H.harness);
    const isHov = (id) => id === H.id || (!!H.commit && baseOf(id) === H.commit) || hovHarnessConsumers.has(id);

    // THE CREW HIGHLIGHT (ticket #24): the focused xell is the hovered hex, or — with nothing hovered
    // — the SELECTED (bloomed) one, so a manager's crew stays marked while its flower is open. Its
    // live crew (or, hovering a worker, the manager it reports to) is marked as RELATED: never
    // dimmed, and drawn with the dashed tie-ring + the word, which is nothing selection uses.
    // focusIdOf is shared with the wire overlay and the graph (#25) — three views, one answer.
    const focusId = focusIdOf(H, expandedId);
    const related = relatedTo(list, focusId, { crewOf, managerOf });
    const focus = focusId ? list.find((x) => x.id === focusId) : null;
    const relColor = focusId ? (tById[focusId]?.color || null) : null;

    // honeycomb + flower, on the pan/zoom world transform
    ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
    geomRef.current.hexes = hexes;
    geomRef.current.nodeBtns = [];      // the work-node chips (assign / open-children), re-hit each draw
    for (const hx of hexes) {
      if (expanded && hx.id === expanded.id) continue;     // the flower draws it
      const hovered = isHov(hx.id);
      const rel = related.get(hx.id) || null;
      const dim = hexDim({ hexId: hx.id, expandedId, hovered, hoverActive, related: rel });
      const relArgs = { related: rel, relatedTo: rel ? focus?.slug || null : null, relColor };
      // WORK-NODE cells first: a project (top level) or a vacant child work_node — neither is a
      // xell, so none of the xell dress (provider coin, harness, diff) applies to them.
      if (hx.x.hex_kind === 'project') {
        drawProjectHex(ctx, hx, { hover: hovered, dim });
        continue;
      }
      if (hx.x.hex_kind === 'worknode') {
        const chips = drawWorkNodeHex(ctx, hx, { hover: hovered, dim });
        if (chips?.assign) geomRef.current.nodeBtns.push({ ...chips.assign, kind: 'assign', id: hx.id });
        continue;
      }
      // the AI PROVIDER's coin is the badge (providerArt.js): the same image cache as the harness
      // art, so a logo loading triggers exactly one redraw like everything else here
      const providerImg = getImg(providerArtOf(hx.x)?.logo);
      if (isManagerXell(hx.x)) {
        const h = harnessOf(hx.id);
        drawManagerHex(ctx, hx, { hover: hovered, dim, crew: crewOf[hx.id] || [],
          harness: h, img: getImg(h?.avatar_url), providerImg, ...relArgs });
      } else {
        const workerHarness = harnessOf(hx.id);
        drawCompactHex(ctx, hx, { hover: hovered, dim, diff: diffs?.[hx.id], machines,
          harness: workerHarness, harnessImg: getImg(workerHarness?.avatar_url), providerImg, ...relArgs });
      }
      // a xell-backed work_node that HAS children gets an "open" chip: clicking it drills into the
      // node's level (the flower stays the hex's own click, exactly as before)
      if (hx.x.work_children > 0 && hx.size >= 34) {
        const r = drawChildrenChip(ctx, hx, { hover: hovered, dim });
        if (r) geomRef.current.nodeBtns.push({ ...r, kind: 'children', id: hx.id });
      }
    }
    geomRef.current.flower = null;
    geomRef.current.buttons = null;
    geomRef.current.containers = null;
    geomRef.current.crew = null;
    if (expanded && cells[expanded.id]) {
      const [er, ec] = cells[expanded.id];
      const centers = [cellCenter(er, ec, cellSize, originX, originY),
        ...cellNeighbors(er, ec).map(([r, c]) => cellCenter(r, c, cellSize, originX, originY))];
      // H.id is the hovered CREW DOT while a bloom is open (see onPointerMove): the facet rings that
      // dot and names the worker, and the same id lights its hexagon, its wire and its commit dot.
      const exHarness = harnessOf(expanded.id);
      drawFlower(ctx, centers, cellSize, expanded, diffs?.[expanded.id], machines,
        tById[expanded.id]?.color || null, crewOf[expanded.id] || [],
        { hoverId: H.id,
          badge: zeeBadge(expanded, exHarness, { providerImg: getImg(providerArtOf(expanded)?.logo),
                                                 harnessImg: getImg(exHarness?.avatar_url) }) });
      geomRef.current.flower = { centers, size: cellSize, id: expanded.id,
        openable: !!expanded.viewer_url && !expanded.is_production };
      // Per-xell ACTIONS drawn straight onto the flower (no DOM toolbar): a hit-tested button row
      // under the bloom. Their world-space rects are recorded so onPointerUp can dispatch onAction.
      geomRef.current.buttons = drawFlowerButtons(ctx, centers, cellSize, expanded, diffs?.[expanded.id]);
      // Container icons in the CONTAINERS petal are right-clickable — record their rects so a
      // context-menu event can open the same ContainerMenu the inventory chips use.
      geomRef.current.containers = flowerContainerRects(centers, cellSize, expanded);
      // …and the CREW petal's dots are hoverable/clickable rows: the crew was listed in words here and
      // led nowhere, which is the one surface a human reads AFTER they have already asked "whose crew?".
      geomRef.current.crew = isManagerXell(expanded)
        ? flowerCrewRects(centers, cellSize, crewOf[expanded.id] || []) : null;
    }

    // HARNESSES sit in the honeycomb grid too — each takes its own hexagon CELL (docs §5: the badge
    // is locked to a hex centre, "as if it were a xell in the grid"), reserved AFTER the xells so it
    // never collides with one. The avatar is drawn on the CANVAS (reliable drawImage of a preloaded
    // SVG) rather than an SVG <image> that browsers fail to load; <Connectors> routes the consumer
    // wires through this centre.
    // ...and only the harnesses whose badge is FOR someone: a manager-only harness is skipped here,
    // because the manager's own hexagon (drawn above, in this badge's language) already indicates it.
    // The SHOW-HARNESS toggle hides them entirely: no cells are seated (so no grid space is taken),
    // no geometry is published (so no wire routes through one) and the hit-test list stays empty —
    // the whole view drops back to commit-dot → xell traces.
    const badged = badgedHarnesses(harnesses, new Set(list.filter((x) => !x.hex_kind).map((x) => x.id)));
    const harnessCells = [];
    if (showHarness && badged.length) {
      const cols = Math.max(1, lay.cols);
      const occupied = new Set(Object.values(cells).map(([r, c]) => cellKey(r, c)));
      for (const k of reserved) occupied.add(k);
      let hr = 0, hc = 0;
      const nextFree = () => {
        for (;;) {
          const k = cellKey(hr, hc);
          const out = [hr, hc];
          hc++; if (hc >= cols) { hc = 0; hr++; }
          if (!occupied.has(k)) { occupied.add(k); return out; }
        }
      };
      // which xell(s) are focused right now (hovered/expanded, OR the consumers of a hovered harness)
      // → a harness badge lights up when a focused xell WEARS it, and dims with everything else when
      // the focus is on a xell that doesn't.
      const focusedIds = new Set();
      if (expandedId) focusedIds.add(expandedId);
      if (H.id) focusedIds.add(H.id);
      if (H.commit) for (const t of (timeline?.xells || [])) if (t.base_commit === H.commit) focusedIds.add(t.id);
      for (const id of hovHarnessConsumers) focusedIds.add(id);
      const anyFocus = focusedIds.size > 0 || !!H.harness;
      for (const h of badged) {
        const [row, col] = nextFree();
        const [cx, cy] = cellCenter(row, col, cellSize, originX, originY);
        harnessCells.push({ id: h.id, cx, cy, size: drawSize, cell: cellSize, color: h.color });
        // a harness badge is hi when it is the one being hovered, or a focused xell wears it
        const hi = h.id === H.harness || wearersOf(h).some((id) => focusedIds.has(id));
        drawHarnessBadge(ctx, cx, cy, drawSize, h, getImg(h.avatar_url), { hi, dim: anyFocus && !hi });
      }
    }
    // record harness cells (drawn radius) so a hover/click can hit-test them like a hex
    geomRef.current.harnesses = harnessCells;

    // ── the QUEENZEE node: the orchestrator's host, at the reserved top-left cell ───────────────
    // Not a work-cell: distinct amber hex + a "▚ logs" button under it. Its geometry is recorded
    // (like the flower's buttons) so onPointerUp/onContextMenu can hit-test it, and its world
    // centre is what the activity arrows below originate from / point at.
    const [qzCx, qzCy] = cellCenter(0, 0, cellSize, originX, originY);
    const qzHover = pointInHex(hoverWorldRef.current.x, hoverWorldRef.current.y, qzCx, qzCy, drawSize);
    // A bloom petal lands on this cell when the expanded xell sits adjacent to (0,0) — the petal
    // is drawn first (see the flower block above), so WITHOUT extra treatment the node's dark hex
    // would read as buried in the petal's dark panel. `qzOverlapped` lifts the node with a bright
    // halo so it stays visible while the flower is open; the flower keeps CLICK precedence (the
    // onPointerUp expanded branch checks hitFlower before hitQueenzee — see the test).
    const qzOverlapped = !!(expanded && cells[expanded.id]
      && cellNeighbors(cells[expanded.id][0], cells[expanded.id][1])
        .some(([r, c]) => r === 0 && c === 0));
    const qzLogsRect = drawQueenzeeNode(ctx, qzCx, qzCy, drawSize, {
      hover: qzHover, logo: getImg(QZ_LOGO), terminal: qzTerminalStatus, overlapped: qzOverlapped,
    });
    geomRef.current.queenzee = { cx: qzCx, cy: qzCy, size: drawSize };
    geomRef.current.queenzeeLogs = qzLogsRect;

    // ── the '+ hexagon': a persistent create affordance in the cell BESIDE the queenzee (0,1) ──
    // A dashed blank hex with a '+', drawn AFTER the queenzee node so it never collides with it.
    // Its geometry is recorded (like the queenzee node's) so onPointerMove/onPointerUp can hit-test
    // it and a click opens the + menu (prompt / manager / ticket / work_node).
    const [plusCx, plusCy] = cellCenter(0, 1, cellSize, originX, originY);
    const plusHover = pointInHex(hoverWorldRef.current.x, hoverWorldRef.current.y, plusCx, plusCy, drawSize);
    drawPlusHex(ctx, plusCx, plusCy, drawSize, { hover: plusHover });
    geomRef.current.plus = { cx: plusCx, cy: plusCy, size: drawSize };

    // ── queenzee↔xell activity arrows (animated dashed lines, driven by SSE events) ─────────────
    // Prune expired lines first so the RAF loop can see when nothing is left and stop. STICKY
    // arrows (a live ship → production) never expire here — they ride fleet.shipping status and
    // are cleared by the shipping effect below. Drawn AFTER the hexes so the arrows ride on top;
    // the dash offset animates direction (→xell for q2x, →queenzee for x2q) and the arrowhead
    // lands on the target.
    const now = Date.now();
    for (const [key, it] of interactionsRef.current) {
      if (it.sticky) continue;
      if (now - it.t0 > QZ_LINE_MS) interactionsRef.current.delete(key);
    }
    drawActivityLines(ctx, hexes, geomRef.current.queenzee, interactionsRef.current, now);

    // publish each hex's live CLIENT-space geometry so <Connectors> can route its wires here and
    // re-route on pan/zoom. `size` is the full CELL radius (the gapless routing lattice); `draw` is
    // the shrunk drawn radius (the visible hex the corridors run between).
    if (hexPosRef) {
      const r = canvas.getBoundingClientRect();
      const pos = {};
      for (const hx of hexes) {
        pos[hx.id] = { x: r.left + v.k * hx.cx + v.x, y: r.top + v.k * hx.cy + v.y,
          size: hx.cell * v.k, draw: hx.size * v.k };
      }
      hexPosRef.current = pos;
    }
    // publish harness cell centres separately (NOT into hexPosRef — that would make the wire maze
    // treat a harness as a routing hex). <Connectors> reads this to anchor the badge's wires.
    if (harnessPosRef) {
      const r = canvas.getBoundingClientRect();
      const hp = {};
      for (const hb of harnessCells) {
        hp[hb.id] = { x: r.left + v.k * hb.cx + v.x, y: r.top + v.k * hb.cy + v.y,
          size: hb.cell * v.k, draw: hb.size * v.k, color: hb.color };
      }
      harnessPosRef.current = hp;
    }
    onGeometry && onGeometry();
    // honeySide is a dep so a flip (which moves this pane on screen) re-runs draw and republishes the
    // hexes' fresh client-space positions — otherwise <Connectors> would trace to their old spots.
  }, [size, xells, diffs, timeline, orientation, honeySide, expandedId, expanded, machines, hexPosRef, onGeometry, baseOf, redrawKey, showHarness]);

  useLayoutEffect(() => { drawRef.current = draw; draw(); }, [draw]);

  // redraw the canvas when the shared hover changes (hover is read from a ref, not a draw dep)
  useEffect(() => {
    if (!subscribeHover) return undefined;
    return subscribeHover(() => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(draw);
    });
  }, [subscribeHover, draw]);

  // Blink loop for the "actively working" dot — runs ONLY while at least one zee is busy, and
  // throttles to ~9fps (a redraw of the whole honeycomb is not free). When nothing is working the
  // loop never starts, so an idle fleet costs zero animation frames.
  useEffect(() => {
    const anyBusy = (xells || []).some(isBusyZee);
    if (!anyBusy) return undefined;
    let raf = 0, last = 0;
    const loop = (t) => {
      if (t - last > 110) { last = t; draw(); }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [xells, draw]);

  // ── queenzee↔xell activity: drain the SSE-fed events into the arrow map ─────────────────────
  // Each queenzee-activity frame ({dir, xell_id, kind, _id}) becomes a short-lived line. The _id
  // (assigned in App.jsx) makes the buffer idempotent: a re-render never re-adds an arrow already
  // drained. Same xell+dir replaces the active arrow (a provision and its follow-up land are two
  // arrows, but two provisions are one), and the total is capped so a busy fleet cannot clutter it.
  // A ship→production event is marked sticky so the TTL below does not kill it mid-deploy; the
  // shipping-status effect is what holds and releases it.
  useEffect(() => {
    const interactions = interactionsRef.current;
    const drained = drainedRef.current;
    let added = false;
    for (const ev of queenzeeActivity || []) {
      if (ev._id == null || drained.has(ev._id)) continue;
      drained.add(ev._id);
      if (drained.size > 128) drained.delete(drained.values().next().value);   // keep the seen-set tiny
      if (!ev.xell_id || !ev.dir) continue;
      const key = `${ev.xell_id}:${ev.dir}`;
      const sticky = ev.kind === 'ship' && ev.dir === 'q2x';
      // Do not demote a sticky ship arrow back to a flash if a non-ship event shares the key.
      const prev = interactions.get(key);
      interactions.set(key, {
        xell_id: ev.xell_id, dir: ev.dir, kind: ev.kind, t0: Date.now(), _id: ev._id,
        sticky: sticky || !!prev?.sticky,
      });
      added = true;
    }
    while (interactions.size > QZ_LINE_MAX) {
      // Prefer pruning a non-sticky flash over a live ship→prod line.
      let oldest = null;
      for (const [, it] of interactions) {
        if (it.sticky) continue;
        if (!oldest || it.t0 < oldest.t0) oldest = it;
      }
      if (!oldest) break;
      interactions.delete(`${oldest.xell_id}:${oldest.dir}`);
    }
    if (added) draw();
  }, [queenzeeActivity, draw]);

  // ── sticky ship→production arrows: live for the whole deploy, not a 3.8s flash ──────────────
  // fleet.shipping is the truth (status 'shipping' = the queenzee holds the lock and is building
  // prod). The SSE event starts the line; this effect keeps one q2x arrow on every production
  // hexagon for as long as any ship is shipping, and drops them the moment none are. Without this
  // a 45-minute prod build would go dark after QZ_LINE_MS and the honeycomb would look idle.
  useEffect(() => {
    const interactions = interactionsRef.current;
    const shippingNow = (shipping || []).some((s) => s.status === 'shipping');
    const prodIds = (xells || []).filter((x) => x.is_production).map((x) => x.id);
    let changed = false;
    // Drop sticky ship arrows that no longer apply (ship finished, or that prod hex is gone).
    for (const [key, it] of [...interactions]) {
      if (!it.sticky || it.kind !== 'ship') continue;
      if (!shippingNow || !prodIds.includes(it.xell_id)) {
        interactions.delete(key);
        changed = true;
      }
    }
    if (shippingNow) {
      for (const id of prodIds) {
        const key = `${id}:q2x`;
        const prev = interactions.get(key);
        // Refresh t0 so a sticky ship arrow stays at full alpha (drawActivityLines fades by age).
        interactions.set(key, {
          xell_id: id, dir: 'q2x', kind: 'ship', sticky: true,
          t0: Date.now(), _id: prev?._id || `ship-sticky-${id}`,
        });
        changed = true;
      }
    }
    if (changed) draw();
  }, [shipping, xells, draw]);

  // ── the arrow RAF loop: runs ONLY while at least one interaction is alive ────────────────────
  // Throttled to ~22fps (a full honeycomb redraw is not free) and self-terminating: once every
  // arrow has expired (pruned by the draw), the loop sees an empty map and stops. Sticky ship
  // arrows count as alive for as long as they stay in the map (cleared by the shipping effect).
  useEffect(() => {
    const interactions = interactionsRef.current;
    if (interactions.size === 0) return undefined;
    let raf = 0, last = 0;
    const loop = (t) => {
      let alive = 0;
      const now = Date.now();
      for (const [, it] of interactions) {
        if (it.sticky || now - it.t0 < QZ_LINE_MS) alive++;
      }
      if (alive === 0) { interactions.clear(); return; }   // nothing left to animate — stop
      if (t - last > 45) { last = t; draw(); }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [draw, xells, queenzeeActivity, shipping]);

  // ── sizing ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── interaction (screen → world through the pan/zoom transform) ─────────────
  const toWorld = (mx, my) => {
    const v = viewRef.current;
    return [(mx - v.x) / v.k, (my - v.y) / v.k];
  };
  const hitHex = useCallback((wx, wy) => {
    for (const hx of geomRef.current.hexes) if (pointInHex(wx, wy, hx.cx, hx.cy, hx.size)) return hx;
    return null;
  }, []);
  const hitHarness = useCallback((wx, wy) => {
    for (const hb of geomRef.current.harnesses || []) if (pointInHex(wx, wy, hb.cx, hb.cy, hb.size)) return hb;
    return null;
  }, []);
  const hitQueenzee = useCallback((wx, wy) => {
    const qz = geomRef.current.queenzee;
    return qz && pointInHex(wx, wy, qz.cx, qz.cy, qz.size) ? qz : null;
  }, []);
  const hitQueenzeeLogs = useCallback((wx, wy) => {
    const r = geomRef.current.queenzeeLogs;
    return r && wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h ? r : null;
  }, []);
  const hitPlus = useCallback((wx, wy) => {
    const p = geomRef.current.plus;
    return p && pointInHex(wx, wy, p.cx, p.cy, p.size) ? p : null;
  }, []);
  const hitFlower = useCallback((wx, wy) => {
    const f = geomRef.current.flower;
    if (!f) return null;
    for (let i = 0; i < f.centers.length; i++) {
      const [cx, cy] = f.centers[i];
      if (pointInHex(wx, wy, cx, cy, f.size)) return { ...f, cell: i };   // 0 = centre
    }
    return null;
  }, []);
  const hitButton = useCallback((wx, wy) => {
    const bs = geomRef.current.buttons;
    if (!bs) return null;
    for (const b of bs) if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) return b;
    return null;
  }, []);
  const hitContainer = useCallback((wx, wy) => {
    const cs = geomRef.current.containers;
    if (!cs) return null;
    for (const r of cs) if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) return r.c;
    return null;
  }, []);
  // the work-node chips: 'assign' on a vacant node, 'children' on a xell whose card has children
  const hitNodeBtn = useCallback((wx, wy) => {
    for (const b of geomRef.current.nodeBtns || []) {
      if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) return b;
    }
    return null;
  }, []);
  // a dot in the open manager's CREW petal → that worker (circular targets, so distance not a box)
  const hitCrew = useCallback((wx, wy) => {
    for (const d of geomRef.current.crew || []) {
      if ((wx - d.x) ** 2 + (wy - d.y) ** 2 <= d.r ** 2) return d;
    }
    return null;
  }, []);

  const relPos = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  // two-finger pinch-zoom. A second pointer switches the gesture from one-finger pan to pinch: the
  // world point under the fingers' midpoint stays pinned while finger distance scales the zoom and
  // midpoint drift pans, so one gesture zooms AND repositions in a single motion. Desktop keeps the
  // wheel; touch gets the pinch (there is no wheel on a phone).
  const beginPinch = () => {
    const [p1, p2] = [...pointersRef.current.values()];
    if (!p2) { pinchRef.current = null; return; }
    pinchRef.current = {
      dist: Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1,
      mx: (p1.x + p2.x) / 2,
      my: (p1.y + p2.y) / 2,
      vx: viewRef.current.x,
      vy: viewRef.current.y,
      k: viewRef.current.k,
    };
    canvasRef.current.style.cursor = 'grabbing';
  };

  const onPointerDown = (e) => {
    // A LEFT-press on the canvas closes an open context menu (right-press must NOT — it is what
    // opened it; the browser fires contextmenu after pointerdown, so closing here would race it).
    // The + menu closes the same way; a click on the + hexagon itself reopens it in onPointerUp.
    if (ctxXell && e.button === 0) setCtxXell(null);
    if (ctxNode && e.button === 0) setCtxNode(null);
    if (ctxQueenzee && e.button === 0) setCtxQueenzee(null);
    if (plusMenu && e.button === 0) setPlusMenu(null);
    const [mx, my] = relPos(e);
    pointersRef.current.set(e.pointerId, { x: mx, y: my });
    if (pointersRef.current.size === 1) {
      dragRef.current = { mx, my, vx: viewRef.current.x, vy: viewRef.current.y, moved: false,
                          touch: e.pointerType === 'touch' || e.pointerType === 'pen' };
      pinchRef.current = null;
    } else {
      // second (or later) finger: hand the gesture over to the pinch
      dragRef.current = null;
      beginPinch();
    }
    canvasRef.current.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    const [mx, my] = relPos(e);
    if (pointersRef.current.has(e.pointerId)) pointersRef.current.set(e.pointerId, { x: mx, y: my });
    const pinch = pinchRef.current;
    if (pinch && pointersRef.current.size >= 2) {
      const [p1, p2] = [...pointersRef.current.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      const pmx = (p1.x + p2.x) / 2;
      const pmy = (p1.y + p2.y) / 2;
      const v = viewRef.current;
      const k = Math.min(3.2, Math.max(0.3, pinch.k * (dist / pinch.dist)));
      v.x = pmx - ((pinch.mx - pinch.vx) / pinch.k) * k;
      v.y = pmy - ((pinch.my - pinch.vy) / pinch.k) * k;
      v.k = k;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(draw);
      return;
    }
    const d = dragRef.current;
    if (d) {
      // A finger is not a mouse: a TAP wobbles several px between down and up, and at the mouse's
      // 4px every such tap became a tiny PAN — the honeycomb nudged and the click never fired, which
      // read on a phone as "something is on top of the hexagons eating my taps". Touch gets a slop.
      if (Math.abs(mx - d.mx) + Math.abs(my - d.my) > (d.touch ? TOUCH_TAP_SLOP : MOUSE_TAP_SLOP)) d.moved = true;
      if (d.moved) {
        viewRef.current.x = d.vx + (mx - d.mx);
        viewRef.current.y = d.vy + (my - d.my);
        canvasRef.current.style.cursor = 'grabbing';
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(draw);
        return;
      }
    }
    const [wx, wy] = toWorld(mx, my);
    hoverWorldRef.current = { x: wx, y: wy };   // queenzee-node hover + tooltip
    let cursor = 'default';
    if (expandedId) {
      // A CREW dot answers first: it is the smallest target in the bloom and the only one that means
      // another xell, so hovering it emits THAT worker's id — which is how the crew list leads back to
      // its hexagons (and its wires, and its commit dots).
      const cw = hitCrew(wx, wy);
      const b = cw ? null : hitButton(wx, wy);
      const f = cw ? null : hitFlower(wx, wy);
      const flowerHit = f && ((f.cell === 0 && f.openable) || diffPetal(expanded, f.cell));
      const cont = (!cw && !b && !flowerHit) ? hitContainer(wx, wy) : null;
      // …and the rest of the fleet still answers the cursor while a bloom is open: with nothing in
      // the flower (or a container icon) under the cursor, a plain hex becomes the hover target so
      // it LIGHTS UP (see hexDim: a hovered hex is never dimmed) and reads as click-to-select; a
      // harness badge lights its wearers the same way it does with no bloom open.
      const hxRaw = (!cw && !b && !flowerHit && !cont) ? hitHex(wx, wy) : null;
      // the expanded hex's own cell is under the flower's centre petal — hovering it must not light
      // it as "another xell" (it is already the selection), so it only counts when it is a DIFFERENT one
      const hx = hxRaw && hxRaw.id !== expandedId ? hxRaw : null;
      const plusHit = (!cw && !b && !flowerHit && !cont && !hx) ? hitPlus(wx, wy) : null;
      const hb = (!cw && !b && !flowerHit && !cont && !hx && !plusHit) ? hitHarness(wx, wy) : null;
      cursor = cw || b || flowerHit ? 'pointer'
        : cont ? 'context-menu'                                    // right-click hint on an icon
        : (hx || hb || plusHit) ? 'pointer' : 'default';
      // The hover signal is the primary event (it lights the related hexes, wires and commit dots),
      // so it is emitted before the two display tooltips that may ride along on the same move.
      emitHover({ id: hx?.id ?? cw?.id ?? null, commit: null, harness: hb?.id || null });
      // Button tooltip — update the persistent DOM element directly on pointer move.
      const tooltip = tipRef.current;
      if (b && (VERB_TOOLTIP[b.kind] || b.tip)) {
        if (!tooltip.el) {
          tooltip.el = document.createElement('div');
          tooltip.el.className = 'hive-tooltip';
          tooltip.el.innerHTML = '<span class="hive-tooltip-k"></span><span class="hive-tooltip-t"></span>';
          wrapRef.current?.appendChild(tooltip.el);
        }
        // Re-render when the kind OR the per-button tip changes (a dynamic tip, e.g. done's
        // "confirm" vs "mark", would otherwise stay stale across buttons).
        if (tooltip.kind !== b.kind || (b.tip && tooltip.tip !== b.tip)) {
          tooltip.kind = b.kind;
          tooltip.tip = b.tip || null;
          const k = tooltip.el.children[0], t = tooltip.el.children[1];
          k.textContent = b.kind;
          t.textContent = b.tip || VERB_TOOLTIP[b.kind];
        }
        const bb = wrapRef.current.getBoundingClientRect();
        tooltip.el.style.left = `${e.clientX - bb.left + 14}px`;
        tooltip.el.style.top = `${e.clientY - bb.top - 32}px`;
        tooltip.el.style.display = 'flex';
      } else if (tooltip.el) {
        tooltip.kind = null;
        tooltip.el.style.display = 'none';
      }
      // Hover tooltip — the directive + status of the xell under the cursor, or the title/kind/status
      // of a work-node cell (a vacant seat or a xell-backed node). A button's own tooltip wins (hx is
      // null over a button); a crew dot always names a xell. cellTooltip routes the two node kinds;
      // the + hexagon shows nothing (its label is already on it).
      if (cw) showXellTooltip(xellOf(cw.id), e);
      else if (plusHit) hideXellTooltip();
      else if (hx) cellTooltip(xellOf(hx.id), e);
      else hideXellTooltip();
      if (hitNodeBtn(wx, wy)) cursor = 'pointer';
    } else {
      const qzb = hitQueenzeeLogs(wx, wy);
      if (qzb) { cursor = 'pointer'; hideXellTooltip(); emitHover({ id: null, commit: null, harness: null }); }
      else {
        const hx = hitHex(wx, wy);
        if (hx) {
          emitHover({ id: hx.id, commit: null, harness: null });   // a hex is ONE xell → key on id
          cursor = 'pointer';
          // work-node cells get the node's own tooltip; a project cell gets none; a xell its own
          cellTooltip(xellOf(hx.id), e);
        } else {
          const qz = hitQueenzee(wx, wy);
          // a 'none' terminal is an explicitly disabled node: the hex click does nothing, so the
          // cursor reads 'default' rather than promising an action — the logs button still answers
          // 'pointer' above via hitQueenzeeLogs.
          if (qz) { cursor = qzTerminalStatus === 'none' ? 'default' : 'pointer'; hideXellTooltip(); emitHover({ id: null, commit: null, harness: null }); }
          else if (hitPlus(wx, wy)) { cursor = 'pointer'; hideXellTooltip(); emitHover({ id: null, commit: null, harness: null }); }
          else {
            // no hex or queenzee under the cursor → a harness badge lights up its consumer xells
            const hb = hitHarness(wx, wy);
            emitHover({ id: null, commit: null, harness: hb?.id || null });
            cursor = hb ? 'pointer' : 'default';
            hideXellTooltip();
          }
        }
      }
      const tooltip = tipRef.current;                                  // no bloom → no button tooltip
      if (tooltip.el) { tooltip.kind = null; tooltip.el.style.display = 'none'; }
    }
    canvasRef.current.style.cursor = cursor;
  };
  // Open the + hexagon's create menu at the cursor, closing any other menu (one menu at a time —
  // the same rule the xell/queenzee context menus follow). The menu starts at its MAIN level.
  const openPlusMenu = (e) => {
    setCtxXell(null); setCtxQueenzee(null); setCtxNode(null);
    setPlusSub(false);
    setPlusMenu({ x: e.clientX, y: e.clientY });
  };

  const onPointerUp = (e) => {
    const wasPinching = !!pinchRef.current;
    pointersRef.current.delete(e.pointerId);
    if (pinchRef.current) {
      if (pointersRef.current.size >= 2) {
        beginPinch();                // a finger lifted but two remain: re-seed on the new pair
      } else {
        pinchRef.current = null;
        if (pointersRef.current.size === 1) {
          // back to a single finger: resume panning (moved=true so the lift is not a click)
          const [p1] = [...pointersRef.current.values()];
          dragRef.current = { mx: p1.x, my: p1.y, vx: viewRef.current.x, vy: viewRef.current.y, moved: true };
        }
      }
    }
    const d = dragRef.current;
    dragRef.current = null;
    canvasRef.current.style.cursor = 'default';
    // A finger has no hover: the tooltips a touch drew while it was down would otherwise stay
    // pinned over the honeycomb after the finger lifted (there is no mouseleave to clear them).
    if (e.pointerType === 'touch') {
      hideXellTooltip();
      if (tipRef.current.el) { tipRef.current.kind = null; tipRef.current.el.style.display = 'none'; }
    }
    if (wasPinching) return;                                 // a lifted pinch finger is not a click
    if (d?.moved) return;                                    // it was a pan, not a click
    if (e.button !== 0) return;                              // a RIGHT release is the context menu's, not a click
    const [wx, wy] = toWorld(...relPos(e));
    if (expandedId) {
      // A crew dot is a jump: open THAT worker's bloom. It comes first for the same reason it does on
      // hover — it is the smallest target and it sits inside a petal whose own click does nothing.
      const cw = hitCrew(wx, wy);
      if (cw && cw.id !== expandedId) { setExpandedId(cw.id); return; }
      // Action buttons next — they sit just below the flower and own their clicks.
      const b = hitButton(wx, wy);
      if (b) {
        const x = (xells || []).find((xx) => xx.id === expandedId);
        if (x) onAction?.(b.kind, x, diffs?.[expandedId]);
        return;
      }
      const f = hitFlower(wx, wy);
      if (f) {
        if (f.cell === 0 && f.openable) {
          const x = (xells || []).find((xx) => xx.id === f.id);
          if (x) onOpenSession?.(x);
        } else if (DIFF_PETAL[f.cell]) {
          // The two DIFF petals (commit/source stat, own stat) open the diff viewer — clicking the
          // numbers is how you read the lines they count, here exactly as on the card. A manager's
          // petals 5/6 are CREW and PROD·AGE, so diffPetal() returns null and the click does nothing.
          const x = (xells || []).find((xx) => xx.id === f.id);
          if (x && diffPetal(x, f.cell)) onAction?.(DIFF_PETAL[f.cell], x, diffs?.[f.id]);
        }
        return;                                              // petal clicks keep the flower open
      }
      // the work-node chips answer before the hex under them (assign a zee / open the children)
      const nb = hitNodeBtn(wx, wy);
      if (nb) {
        const x = (xells || []).find((xx) => xx.id === nb.id);
        if (x) { if (nb.kind === 'assign') onNodeAssign?.(x.work_item, x); else onOpenNode?.(x.work_item, x); }
        return;
      }
      const hx = hitHex(wx, wy);
      if (hx && hx.id !== expandedId) {
        const x = (xells || []).find((xx) => xx.id === hx.id);
        if (x?.hex_kind === 'project') { onOpenProject?.(x.project); return; }
        if (x?.hex_kind === 'worknode') { onOpenNode?.(x.work_item, x); return; }
        setExpandedId(hx.id); return;
      }
      // the QUEENZEE node stays reachable even while a bloom is open: the logs button opens the
      // activity log, the node itself opens a shell into the queenzee machine.
      if (hitQueenzeeLogs(wx, wy)) { onQueenzeeLogs?.(); return; }
      if (hitQueenzee(wx, wy)) { onQueenzeeTerminal?.(); return; }
      // the + hexagon is persistent — a click opens the create menu whether or not a bloom is open.
      if (hitPlus(wx, wy)) { openPlusMenu(e); return; }
      setExpandedId(null);
      return;
    }
    // the QUEENZEE node — logs button first (the smaller target), then the node itself.
    if (hitQueenzeeLogs(wx, wy)) { onQueenzeeLogs?.(); return; }
    if (hitQueenzee(wx, wy)) { onQueenzeeTerminal?.(); return; }
    // the + hexagon — persistent create affordance; a click opens the create menu.
    if (hitPlus(wx, wy)) { openPlusMenu(e); return; }
    // the work-node chips answer before the hex under them
    const nb = hitNodeBtn(wx, wy);
    if (nb) {
      const x = (xells || []).find((xx) => xx.id === nb.id);
      if (x) { if (nb.kind === 'assign') onNodeAssign?.(x.work_item, x); else onOpenNode?.(x.work_item, x); }
      return;
    }
    const hx = hitHex(wx, wy);
    if (hx) {
      const x = (xells || []).find((xx) => xx.id === hx.id);
      // a PROJECT hexagon opens the project's level; a vacant WORK-NODE hexagon opens its children —
      // the drill-down IS the click, exactly as the task model reads (a node with a xell keeps the
      // flower as its click, and drills through its ⬡ chip instead).
      if (x?.hex_kind === 'project') { onOpenProject?.(x.project); return; }
      if (x?.hex_kind === 'worknode') { onOpenNode?.(x.work_item, x); return; }
      if (e.shiftKey) {
        if (x?.viewer_url && !x.is_production) {
          onOpenSession?.(x);
          return;
        }
      }
      setExpandedId(hx.id);
    }
  };

  const onPointerCancel = (e) => {
    // a touch can be cancelled by the browser (palm rejection, system gesture): clear the gesture
    // state for that pointer so a half-finished pinch cannot leave the canvas in a bad mode.
    pointersRef.current.delete(e.pointerId);
    if (pinchRef.current) {
      if (pointersRef.current.size >= 2) beginPinch();
      else { pinchRef.current = null; dragRef.current = null; }
    } else {
      dragRef.current = null;
    }
    canvasRef.current.style.cursor = 'default';
  };

  const onWheel = (e) => {
    e.preventDefault();
    const [mx, my] = relPos(e);
    const v = viewRef.current;
    const f = e.deltaY > 0 ? 1 / 1.12 : 1.12;
    const k = Math.min(3.2, Math.max(0.3, v.k * f));
    // zoom about the cursor: keep the world point under the mouse fixed
    v.x = mx - ((mx - v.x) / v.k) * k;
    v.y = my - ((my - v.y) / v.k) * k;
    v.k = k;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(draw);
  };

  // Right-click on the honeycomb. Three targets, in precedence order:
  //   1. a container ICON in the expanded flower → the inventory's ContainerMenu (existing behaviour);
  //   2. a XELL HEX (collapsed or another xell's cell under an open bloom) → THIS file's xell context
  //      menu, which lists the same actions the flower draws — the whole point of the feature;
  //   3. anything else (empty canvas, a harness badge) → left alone (the browser menu stays).
  // Every opener swallows the event (preventDefault + stopPropagation) so the browser menu and the
  // document-level closer do not both fire; a no-hit right-click bubbles to the document closer,
  // which dismisses an open menu — the same close-on-anything the container menu uses.
  const onContextMenu = (e) => {
    const [wx, wy] = toWorld(...relPos(e));
    if (expandedId) {
      const c = hitContainer(wx, wy);
      if (c) {
        e.preventDefault(); e.stopPropagation();
        setCtxXell(null);                      // one menu at a time — the container menu replaces this one
        onContainerMenu?.(e, c);
        return;
      }
    }
    const hx = hitHex(wx, wy);
    const cell = hx ? xellOf(hx.id) : null;
    if (hx && !cell?.hex_kind) {   // a work-node/project cell has no xell verbs to offer
      e.preventDefault(); e.stopPropagation();
      setCtxNode(null);
      setCtxXell({ x: e.clientX, y: e.clientY, id: hx.id });
      return;
    }
    // a vacant TASK/ACTIVITY seat → its own menu (open · assign zee · mark done · cancel)
    if (cell?.hex_kind === 'worknode' && workNodeMenuItems(cell.work_item).length) {
      e.preventDefault(); e.stopPropagation();
      setCtxXell(null);
      setCtxNode({ x: e.clientX, y: e.clientY, id: hx.id });
      return;
    }
    // right-click on the QUEENZEE node (or its logs button) → the queenzee context menu
    if (hitQueenzee(wx, wy) || hitQueenzeeLogs(wx, wy)) {
      e.preventDefault(); e.stopPropagation();
      setCtxXell(null); setCtxNode(null);
      setCtxQueenzee({ x: e.clientX, y: e.clientY });
      return;
    }
  };

  const onLeave = () => {
    emitHover({ id: null, commit: null }); dragRef.current = null;
    pointersRef.current.clear(); pinchRef.current = null;
    hoverWorldRef.current = { x: NaN, y: NaN };   // queenzee-node hover glow fades
    if (tipRef.current.el) { tipRef.current.kind = null; tipRef.current.el.style.display = 'none'; }
    hideXellTooltip();
    // NOT the + menu. It is a DOM overlay ON TOP of the canvas, and the canvas cannot contain it —
    // so the moment the pointer moves off the canvas towards the menu, this mouseleave fires.
    // Closing here made the menu unusable: it opened under the cursor and vanished on the first
    // move towards an item ("moving mouse removes the dropdown menu and i cant click menu items").
    // It closes the way the xell and queenzee menus do, which never closed on leave: a click
    // anywhere outside, another context menu, a scroll, Escape, or a left-press back on the canvas.
  };

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (plusMenu) { setPlusMenu(null); setPlusSub(false); return; }   // dismiss the menu first
        if (ctxXell) { setCtxXell(null); return; }   // dismiss the menu first — never reset the view for it
        if (ctxNode) { setCtxNode(null); return; }
        if (expandedId) setExpandedId(null);
        else { viewRef.current = { x: 0, y: 0, k: 1 }; draw(); }   // Esc with nothing open: reset view
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expandedId, draw, ctxXell, ctxNode, plusMenu]);

  // Close the xell context menu on any outside interaction — the same close-on-anything the container
  // context menu uses (App.jsx): click, another contextmenu, scroll, Escape. Attached only while the
  // menu is open, and AFTER the opening event has finished so it cannot close itself.
  useEffect(() => {
    if (!ctxXell) return;
    const close = () => setCtxXell(null);
    const onKey = (e) => e.key === 'Escape' && close();
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxXell]);

  // Same close-on-anything for a task/activity hexagon's menu.
  useEffect(() => {
    if (!ctxNode) return;
    const close = () => setCtxNode(null);
    const onKey = (e) => e.key === 'Escape' && close();
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxNode]);

  // Same close-on-anything for the QUEENZEE node's menu.
  useEffect(() => {
    if (!ctxQueenzee) return;
    const close = () => setCtxQueenzee(null);
    const onKey = (e) => e.key === 'Escape' && close();
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxQueenzee]);

  // Same close-on-anything for the '+ hexagon' menu. The xell/queenzee menus open on a RIGHT click
  // (contextmenu), so a document click listener cannot catch the very gesture that opened them. The
  // + menu opens on a LEFT click, whose click event would fire right after — so the listener is
  // attached on the NEXT tick, letting the opening click finish first.
  useEffect(() => {
    if (!plusMenu) return;
    const close = () => { setPlusMenu(null); setPlusSub(false); };
    const onKey = (e) => e.key === 'Escape' && close();
    const t = setTimeout(() => {
      document.addEventListener('click', close);
      document.addEventListener('contextmenu', close);
      window.addEventListener('scroll', close, true);
    }, 0);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [plusMenu]);

  // wheel must be non-passive to preventDefault page scroll
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });
  // Clean up the imperative tooltip elements on unmount
  useEffect(() => {
    return () => {
      if (tipRef.current.el) { tipRef.current.el.remove(); tipRef.current.el = null; }
      if (xellTipRef.current.el) { xellTipRef.current.el.remove(); xellTipRef.current.el = null; }
    };
  }, []);

  return (
    <div ref={wrapRef} className="hive-canvas-wrap">
      <canvas ref={canvasRef} className="hive-canvas"
              style={{ width: size.w, height: size.h, display: 'block', touchAction: 'none' }}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove}
              onPointerUp={onPointerUp} onPointerCancel={onPointerCancel}
              onMouseLeave={onLeave} onContextMenu={onContextMenu} />
      {/* The right-click xell context menu — a DOM overlay (fixed at the cursor) listing the SAME
          actions the flower draws, so a human reaches them without expanding the hexagon. Dispatches
          through the flower's own onAction, so the confirmations and refusals are identical. */}
      {ctxXell && (() => {
        const x = (xells || []).find((xx) => xx.id === ctxXell.id);
        if (!x) return null;
        const diff = diffs?.[x.id];
        const items = xellContextMenuItems(x, diff);
        if (!items.length) return null;
        return (
          <div className="ctxmenu hive-xell-ctx" style={{ left: ctxXell.x, top: ctxXell.y }} role="menu"
               onClick={(e) => e.stopPropagation()}
               onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
            <div className="ctxhead">{x.slug} <span className="ctxsub">· {hiveStatusLabel(x)}</span></div>
            {items.map((it) => (
              <button key={it.kind} role="menuitem" className={it.tone === 'danger' ? 'ctxitem-danger' : ''}
                      onClick={() => { setCtxXell(null); onAction?.(it.kind, x, diff); }}>
                {it.label}
              </button>
            ))}
          </div>
        );
      })()}
      {/* A TASK/ACTIVITY hexagon's right-click menu — the node's own verbs (the same list the level
          bar draws for the node you stand in), dispatched to App's runNodeAction. */}
      {ctxNode && (() => {
        const cell = (xells || []).find((xx) => xx.id === ctxNode.id);
        const item = cell?.work_item;
        const items = workNodeMenuItems(item);
        if (!items.length) return null;
        return (
          <div className="ctxmenu hive-node-ctx" style={{ left: ctxNode.x, top: ctxNode.y }} role="menu"
               data-testid="hive-node-ctx"
               onClick={(e) => e.stopPropagation()}
               onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
            <div className="ctxhead">{item.title} <span className="ctxsub">· {item.kind} · {item.status_label || item.status}</span></div>
            {items.map((it) => (
              <button key={it.kind} role="menuitem" title={it.title}
                      className={it.tone === 'danger' ? 'ctxitem-danger' : ''}
                      onClick={() => { setCtxNode(null); onNodeAction?.(it.kind, item); }}>
                {it.label}
              </button>
            ))}
          </div>
        );
      })()}
      {/* The QUEENZEE node's right-click menu — logs + terminal, the two surfaces this node owns.
          The terminal item is disabled (and says why) when there is no prod server container to
          shell into — never a dead item that silently does nothing. */}
      {ctxQueenzee && (
        <div className="ctxmenu hive-queenzee-ctx" style={{ left: ctxQueenzee.x, top: ctxQueenzee.y }} role="menu"
             onClick={(e) => e.stopPropagation()}
             onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
          <div className="ctxhead">⌂ QUEENZEE <span className="ctxsub">· the orchestrator's host</span></div>
          <button role="menuitem" onClick={() => { setCtxQueenzee(null); onQueenzeeLogs?.(); }}>▚ logs</button>
          <button role="menuitem"
                  disabled={qzTerminalStatus === 'none'}
                  title={qzTerminalStatus === 'none' ? 'no prod server container to shell into'
                    : qzTerminalStatus === 'down' ? 'prod server is down — the shell will report it' : undefined}
                  onClick={() => { setCtxQueenzee(null); onQueenzeeTerminal?.(); }}>
            ⌨ terminal{qzTerminalStatus === 'none' ? ' (no prod server)'
              : qzTerminalStatus === 'down' ? ' (server down)' : ''}
          </button>
        </div>
      )}
      {/* The '+ hexagon' create menu — a DOM overlay at the cursor, exactly like the context menus
          above (clickable DOM, never canvas-painted buttons, so it survives redraws). MAIN level:
          prompt / manager / ticket / work_node; the work_node item swaps to a SUB level (project /
          activity / task). Each choice calls onPlusAction(kind) then closes; the sub-level back
          button returns without closing. */}
      {plusMenu && (
        <div className="ctxmenu hive-plus-ctx" style={{ left: plusMenu.x, top: plusMenu.y }} role="menu"
             onClick={(e) => e.stopPropagation()}
             onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
          <div className="ctxhead">+ create <span className="ctxsub">· a new thing</span></div>
          {!plusSub ? (
            PLUS_MENU_OPTIONS.map((o) => (
              o.kind === 'work_node' ? (
                <button key={o.kind} role="menuitem" onClick={() => setPlusSub(true)}>
                  <span>{o.label} <span className="ctx-sub-arrow">▸</span></span>
                  <span className="ctxsub">{o.sub}</span>
                </button>
              ) : (
                <button key={o.kind} role="menuitem"
                        onClick={() => { setPlusMenu(null); setPlusSub(false); onPlusAction?.(o.kind, { menu: 'plus' }); }}>
                  <span>{o.label}</span>
                  <span className="ctxsub">{o.sub}</span>
                </button>
              )
            ))
          ) : (
            <>
              <button role="menuitem" className="ctx-back"
                      onClick={() => setPlusSub(false)}>◂ work node</button>
              {WORK_NODE_OPTIONS.map((o) => (
                <button key={o.kind} role="menuitem"
                        onClick={() => { setPlusMenu(null); setPlusSub(false); onPlusAction?.(o.kind, { menu: 'plus' }); }}>
                  <span>{o.label}</span>
                  <span className="ctxsub">{o.sub}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {(!xells || xells.length === 0) && (
        <p className="hive-empty">No active xells. The pool maintainer will fill it shortly…</p>
      )}
    </div>
  );
}


// ── the RELATION mark: "related to the focus", never "also selected" ──────────
// The manager is the thing selected; a crew member was chosen by nobody. So this mark deliberately
// borrows NONE of selection's language — no lifted wash, no thickened status stroke, no bloom — and is
// instead a DASHED tie-ring just outside the seat plus the WORD for the relation. That is two
// independent signals of which only one is colour: the dash pattern says "attached to something else"
// and the word says which relation it is, so the highlight still lands for a reader who cannot
// separate the hues (this file's rule: the word is the signal, colour reinforces).
//
// `color` is the FOCUS's own trace colour where the timeline has one — the same colour its wire and
// its commit dot are drawn in — so the mark reads as "belongs to that line", not as a new status.
export function drawRelationMark(ctx, cx, cy, size, { kind, slug = null, color = null, gap = 3, tagY = -0.62 } = {}) {
  const tag = relationTag(kind, slug);
  if (!tag) return null;
  const col = color || COL.rel;
  ctx.save();
  hexPath(ctx, cx, cy, size + gap);
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = withAlpha(col, 0.95);
  ctx.setLineDash(REL_DASH);          // the SAME dash the related wire and the related commit dot use
  ctx.stroke();
  ctx.setLineDash([]);
  // The word rides an opaque pill INSIDE the seat (never outside it — a label in the corridor would be
  // read as belonging to the wires). `tagY` is a PREFERENCE ORDER of rows, in fractions of the radius:
  // a pointy-top hex narrows fast toward its vertex, so the roomiest row is not always the one that
  // covers least, and the caller lists the rows it would rather give up in order. The first row where
  // the whole word fits wins. A hex too small to read the card's own text keeps the dashed ring alone
  // — still a signal that is not a colour.
  let shown = null;
  if (size >= 30) {
    const pad = 10, nomPx = Math.max(7, size * 0.12);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const font = (px) => `600 ${px}px 'Segoe UI', sans-serif`;
    const widthAt = (t, px) => { ctx.font = font(px); return ctx.measureText(t).width; };
    const long = `${tag.glyph} ${tag.long}`, short = `${tag.glyph} ${tag.word}`;
    let at = null;
    for (const ty of (Array.isArray(tagY) ? tagY : [tagY])) {
      const room = Math.max(0, hexHalfWidthAt(size, Math.abs(size * ty)) * 2 * 0.94 - pad);
      // The long form (which names the other end) if it fits, else the bare relation, else the bare
      // relation SHRUNK to fit. Never an ellipsis: the word IS the signal here and "⬢ manag…" is not a
      // word — if it cannot be read whole even at the floor size, this row is not the row.
      if (widthAt(long, nomPx) <= room) shown = long;
      else if (widthAt(short, nomPx) <= room) shown = short;
      else {
        fillFont(ctx, short, room, 6.5, nomPx, font);
        shown = ctx.measureText(short).width <= room ? short : null;
      }
      if (shown) { at = cy + size * ty; break; }
    }
    if (!shown) { ctx.restore(); return { word: null, kind: tag.kind }; }
    const pw = ctx.measureText(shown).width + pad, ph = Math.max(10, size * 0.17);
    ctx.beginPath();
    ctx.roundRect(cx - pw / 2, at - ph / 2, pw, ph, ph / 2);
    ctx.fillStyle = withAlpha('#0a0d13', 0.86);
    ctx.fill();
    ctx.lineWidth = 1; ctx.strokeStyle = withAlpha(col, 0.85);
    ctx.setLineDash([2, 3]); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = col;
    ctx.fillText(shown, cx, at + 0.5);
  }
  ctx.restore();
  return { word: shown, kind: tag.kind };
}

// ── compact hex: the two-half card ────────────────────────────────────────────
// upper half: ⌂ machine + container chips (nick + health dot)
// lower half: head sha · source diff · status pill · ship line
// This is the WORKER (and production) card — it is built around the git state, so a MANAGER never
// reaches it: drawManagerHex draws that one instead (no sha, no diffstat, a persona and its crew).
// exported for the same reason drawManagerHex is: the crew highlight is a DRAWN state (there is no DOM
// per cell), so the only honest way to assert it is to run this against a recording 2D context
// ── WORK-NODE + PROJECT hexagons (the honeycomb hierarchy) ────────────────────
// A hexagon is not always a xell any more. At the TOP level every hexagon is a PROJECT — a root
// work_node — and inside a level a child work_node with no live xell is drawn as a VACANT SEAT:
// dashed (the same not-a-work-cell language the manager badge uses), carrying its title, status,
// child count and an "assign zee" chip that deploys a worker onto the card. Clicking either routes
// to onOpenProject / onOpenNode (a drill-down), never to the flower — the flower stays a xell's.
const NODE = { stroke: '#7f95c2', fill: '#141926', text: '#dce4f2', muted: '#8b97a8', chip: '#5b8cff' };

// ── the "XELLS INSIDE" beacon ────────────────────────────────────────────────
// A project / activity / task hexagon with live xells ANYWHERE beneath it (x.work_xells, every
// descendant — App.jsx via hive/level.js#descendantXells; project_xells / xell_count for a project)
// wears a honey-coloured glow ring and a pill in its top band: "◉ 3 XELLS", one status-coloured dot
// per xell (the colour its own hexagon is painted where it stands). Honey is used for nothing else
// on a node, so "there is a zee in here" reads at a glance from across the honeycomb.
export const XELL_BEACON = '#f5b942';
export function drawXellsInside(ctx, cx, cy, size, xs, n = xs.length) {
  if (!n) return;
  ctx.save();
  hexPath(ctx, cx, cy, size + 3);
  ctx.lineWidth = 2.2; ctx.setLineDash([]);
  ctx.shadowColor = withAlpha(XELL_BEACON, 0.8); ctx.shadowBlur = Math.max(4, size * 0.12);
  ctx.strokeStyle = withAlpha(XELL_BEACON, 0.9); ctx.stroke();
  ctx.shadowBlur = 0;
  if (size >= 30) {
    const chH = Math.max(12, size * 0.16);
    const dy = size * 0.72;
    ctx.font = `700 ${Math.max(8, chH * 0.6)}px 'Segoe UI', sans-serif`;
    const label = `◉ ${n} XELL${n === 1 ? '' : 'S'}`;
    const r = Math.max(1.8, chH * 0.16), gap = r * 2.6;
    const maxW = hexHalfWidthAt(size, dy) * 2 * 0.92;
    const textW = ctx.measureText(label).width;
    const dots = Math.max(0, Math.min(xs.length, Math.floor((maxW - textW - chH) / gap)));
    const chW = Math.min(maxW, textW + chH * 0.9 + (dots ? dots * gap + r : 0));
    const chX = cx - chW / 2, chY = cy - dy - chH / 2;
    ctx.beginPath(); ctx.roundRect(chX, chY, chW, chH, chH / 2);
    ctx.fillStyle = withAlpha(XELL_BEACON, 0.95); ctx.fill();
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#1a1205';
    const tx = chX + chH * 0.45;
    ctx.fillText(label, tx, chY + chH / 2 + 0.5);
    for (let i = 0; i < dots; i++) {
      ctx.beginPath(); ctx.arc(tx + textW + r * 2 + i * gap, chY + chH / 2, r, 0, Math.PI * 2);
      ctx.fillStyle = statusColor(xs[i]); ctx.fill();
      ctx.lineWidth = 0.8; ctx.strokeStyle = '#1a1205'; ctx.stroke();
    }
  }
  ctx.restore();
}

// Greedy two-line word wrap, second line ellipsised by fit(). For the node/project titles — a
// hexagon can hold two short lines where one would truncate half the words away.
function wrapTwo(ctx, text, maxW) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  let first = words[0];
  let i = 1;
  while (i < words.length && ctx.measureText(first + ' ' + words[i]).width <= maxW) first += ' ' + words[i++];
  if (i >= words.length) return [first];
  return [first, fit(ctx, words.slice(i).join(' '), maxW)];
}

export function drawProjectHex(ctx, hx, { hover, dim }) {
  const { cx, cy, size, x } = hx;
  const p = x.project || {};
  const w = hexWidth(size);
  ctx.save();
  if (dim) ctx.globalAlpha = 0.3;
  hexPath(ctx, cx, cy, size);
  const g = ctx.createLinearGradient(cx, cy - size, cx, cy + size);
  g.addColorStop(0, withAlpha(NODE.stroke, hover ? 0.30 : 0.22));
  g.addColorStop(1, withAlpha(NODE.fill, 0.95));
  ctx.fillStyle = g; ctx.fill();
  ctx.lineWidth = hover ? 2.6 : 1.6;
  ctx.strokeStyle = hover ? NODE.stroke : withAlpha(NODE.stroke, 0.7);
  ctx.stroke();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (size < 30) {
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(2, size * 0.22), 0, Math.PI * 2);
    ctx.fillStyle = NODE.stroke; ctx.fill();
    ctx.restore(); return;
  }
  ctx.font = `600 ${Math.max(8, size * 0.12)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.muted;
  ctx.fillText('⬢ PROJECT', cx, cy - size * 0.42);
  ctx.font = `700 ${Math.max(10, size * 0.2)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.text;
  const lines = wrapTwo(ctx, p.name || x.slug || '—', w * 0.72);
  const lh = Math.max(11, size * 0.23);
  const y0 = cy - ((lines.length - 1) * lh) / 2 - size * 0.04;
  lines.forEach((ln, i) => ctx.fillText(ln, cx, y0 + i * lh));
  ctx.font = `${Math.max(8, size * 0.13)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.muted;
  const n = Number(p.xell_count) || 0;
  ctx.fillText(`${n} xell${n === 1 ? '' : 's'} · open ⬡`, cx, cy + size * 0.4);
  // Under the count, one status-coloured dot per xell in this project — the same colour its own
  // hexagon would be painted one level down (statusColor is the hexagon-fill vocabulary), so the
  // count and the dots read as the same fleet. project_xells rides only the SELECTED project's cell
  // (App.jsx feeds it when p.id === projectId); the other project hexagons keep the bare count. The
  // row is capped at what fits the bottom band; the overflow is counted in words, not crammed in.
  const px = Array.isArray(x.project_xells) ? x.project_xells : [];
  if (px.length) {
    const dy = size * 0.56;                 // just below the count line, still inside the wide band
    const y = cy + dy;
    const r = Math.max(2, size * 0.045);
    const gap = r * 2.7;
    const halfW = hexHalfWidthAt(size, dy) * 0.94;
    const shown = Math.min(px.length, Math.max(1, Math.floor((halfW * 2 - r * 2 + gap) / gap)));
    const x0 = cx - ((shown - 1) * gap) / 2;
    for (let i = 0; i < shown; i++) {
      ctx.beginPath(); ctx.arc(x0 + i * gap, y, r, 0, Math.PI * 2);
      ctx.fillStyle = statusColor(px[i]); ctx.fill();
    }
    if (px.length > shown) {
      ctx.font = `${Math.min(9.5, size * 0.12)}px 'Segoe UI', sans-serif`;
      ctx.fillStyle = NODE.muted;
      ctx.fillText(`+${px.length - shown}`, cx, y + r * 3);
    }
  }
  drawXellsInside(ctx, cx, cy, size, px, Math.max(px.length, n));
  ctx.restore();
}

// Returns { assign: {x,y,w,h} | null } so the caller can hit-test the chip.
export function drawWorkNodeHex(ctx, hx, { hover, dim }) {
  const { cx, cy, size, x } = hx;
  const it = x.work_item || {};
  const w = hexWidth(size);
  ctx.save();
  if (dim) ctx.globalAlpha = 0.3;
  hexPath(ctx, cx, cy, size);
  ctx.fillStyle = withAlpha(NODE.fill, hover ? 0.98 : 0.9);
  ctx.fill();
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = hover ? 2.2 : 1.3;
  ctx.strokeStyle = withAlpha(NODE.stroke, hover ? 1 : 0.6);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (size < 30) {
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(2, size * 0.22), 0, Math.PI * 2);
    ctx.fillStyle = withAlpha(NODE.stroke, 0.8); ctx.fill();
    ctx.restore(); return null;
  }
  // kind + child count — "⬡ 3" says this node opens into a level of its own
  ctx.font = `600 ${Math.max(8, size * 0.12)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.muted;
  const kids = Number(x.work_children) || 0;
  ctx.fillText(fit(ctx, `${(it.kind || 'task').toUpperCase()}${kids ? ` · ⬡ ${kids}` : ''}`, w * 0.55), cx, cy - size * 0.48);
  // the card's title, two lines
  ctx.font = `600 ${Math.max(9, size * 0.155)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.text;
  const lines = wrapTwo(ctx, it.title || x.slug || '—', w * 0.7);
  const lh = Math.max(10, size * 0.185);
  const y0 = cy - size * 0.16 - ((lines.length - 1) * lh) / 2 + lh / 2;
  lines.forEach((ln, i) => ctx.fillText(ln, cx, y0 + i * lh));
  // status word — the board's vocabulary, muted (this seat has no zee to colour it)
  ctx.font = `${Math.max(8, size * 0.125)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = NODE.muted;
  ctx.fillText(it.status || 'queued', cx, cy + size * 0.3);
  // the ASSIGN chip — deploys a worker onto this card (the console's deployWorkItem)
  let assign = null;
  if (size >= 40) {
    const chH = Math.max(14, size * 0.2);
    ctx.font = `600 ${Math.max(8, chH * 0.58)}px 'Segoe UI', sans-serif`;
    const label = '＋ assign zee';
    const chW = Math.min(w * 0.62, ctx.measureText(label).width + chH);
    const chX = cx - chW / 2, chY = cy + size * 0.44;
    ctx.beginPath(); ctx.roundRect(chX, chY, chW, chH, chH / 2);
    ctx.fillStyle = withAlpha(NODE.chip, hover ? 0.95 : 0.75); ctx.fill();
    ctx.fillStyle = '#0d1017';
    ctx.fillText(label, cx, chY + chH / 2 + 0.5);
    assign = { x: chX, y: chY, w: chW, h: chH };
  }
  drawXellsInside(ctx, cx, cy, size, x.work_xells || []);
  ctx.restore();
  return { assign };
}

// The "this xell's card has children" chip on a XELL hexagon — pinned under the lower vertex area
// so it never fights the card's own rows. Clicking it drills into the node's level; the hexagon
// itself keeps its click (the flower). Returns the chip rect for hit-testing.
export function drawChildrenChip(ctx, hx, { hover, dim }) {
  const { cx, cy, size, x } = hx;
  const kids = Number(x.work_children) || 0;
  if (!kids) return null;
  ctx.save();
  if (dim) ctx.globalAlpha = 0.3;
  const chH = Math.max(13, size * 0.17);
  ctx.font = `600 ${Math.max(8, chH * 0.58)}px 'Segoe UI', sans-serif`;
  // …and how many xells stand ANYWHERE beneath this card, in the beacon's honey
  const inside = (x.work_xells || []).length;
  const label = inside ? `⬡ ${kids} · ◉ ${inside}` : `⬡ ${kids}`;
  const chW = ctx.measureText(label).width + chH * 0.9;
  const chX = cx - chW / 2, chY = cy + size * 0.66;
  ctx.beginPath(); ctx.roundRect(chX, chY, chW, chH, chH / 2);
  ctx.fillStyle = inside ? withAlpha(XELL_BEACON, 0.95) : withAlpha('#0a0d13', 0.85); ctx.fill();
  ctx.lineWidth = 1; ctx.strokeStyle = inside ? XELL_BEACON : withAlpha(NODE.stroke, hover ? 1 : 0.6); ctx.stroke();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = inside ? '#1a1205' : NODE.text;
  ctx.fillText(label, chX + chW / 2, chY + chH / 2 + 0.5);
  ctx.restore();
  return { x: chX, y: chY, w: chW, h: chH };
}

export function drawCompactHex(ctx, hx, { hover, dim, diff, machines, related = null, relatedTo = null, relColor = null,
                                          harness = null, harnessImg = null, providerImg = null }) {
  const { cx, cy, size, x } = hx;
  const col = statusColor(x);
  // The commit head reads in the SAME colour the git graph traces this xell with — its connector
  // wire and the ring around its base-commit dot are drawn in hx.color (the timeline's per-xell
  // colour), so painting the head sha that colour ties the hexagon to its line in the graph.
  const shaCol = hx.color || COL.sha;
  const w = hexWidth(size);
  ctx.save();
  if (dim) ctx.globalAlpha = 0.3;

  hexPath(ctx, cx, cy, size);
  const g = ctx.createLinearGradient(cx, cy - size, cx, cy + size);
  const wash = heatWash(x, hover);
  g.addColorStop(0, withAlpha(col, wash.top));
  g.addColorStop(1, withAlpha(col, wash.bot));
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = hover ? 2.4 : 1.4;
  ctx.strokeStyle = hover ? col : withAlpha(col, 0.6);
  ctx.stroke();
  if (hx.color) {
    hexPath(ctx, cx, cy, size - 3);
    ctx.lineWidth = 1.3; ctx.strokeStyle = withAlpha(hx.color, 0.9); ctx.stroke();
  }
  // the manager↔crew relation mark, painted LAST (over the card, outside the clip) so its word is not
  // buried under the row it overlays — see drawRelationMark
  const mark = () => (related
    ? drawRelationMark(ctx, cx, cy, size, { kind: related, slug: relatedTo, color: relColor })
    : null);

  ctx.save();
  hexPath(ctx, cx, cy, size - 2);
  ctx.clip();

  if (size < 30) {                     // tiny: just the status dot
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(2, size * 0.22), 0, Math.PI * 2);
    ctx.fillStyle = isIdentityFill(x) ? inkOf(x) : col; ctx.fill();
    ctx.restore(); mark(); ctx.restore(); return;
  }

  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const full = size >= 52;             // the two-half card needs room; else degrade

  // ── the zee badge (10 o'clock / upper-left vertex): the PROVIDER coin, wearing its harness ──
  // The upper-left vertex of a pointy-top hex is at 210° math angle (vertex i=4 in hexCorners:
  // cos=‑√3/2, sin=‑½). The badge sits at 70% of the distance from center to that vertex: the
  // costume reaches GEAR_EXTENT× the coin, so at r=0.13·size its wingtips stop 0.04·size short
  // of the two edges that meet at that vertex — measured, not eyeballed, because a hexagon narrows
  // fast up there and a clipped wing looks like a rendering fault. The machine line below it is
  // fitted to a hair less width for the same reason: a costume with a container name printed
  // through it is worse than a name truncated one character earlier.
  // It is drawn for a xell with a PROVIDER even when it wears no harness: whose model is thinking
  // is a fact about every zee, where a harness is optional dress.
  const badge = zeeBadge(x, harness, { providerImg, harnessImg });
  if (full && badge && size >= 48) {
    const avatarR = Math.max(5, size * 0.13);
    const angle = (210 * Math.PI) / 180;   // 210° math = upper-left vertex
    const dist = size * 0.70;
    const ax = cx + dist * Math.cos(angle);
    const ay = cy + dist * Math.sin(angle);
    drawZeeAvatar(ctx, ax, ay, avatarR, { ...badge, ring: badge.provider ? null : (harness?.color || col) });
  }

  // ── upper half ──
  // Machine line, prefixed with the cxell lock (🔒 cxell / 🔓 uncxell) so protocol-compliance reads
  // at a glance. The lock is tinted (green/red/amber); the machine name stays muted, so the two are
  // drawn as separate colour segments, centred together.
  const mach = machineOf(x, machines);
  if (full && mach) {
    ctx.font = `${Math.max(8, size * 0.14)}px 'Segoe UI', sans-serif`;
    const lock = cxellLock(x);
    // Ride the machine line with the resolved environment (❖ key; ∅ = empty → nothing merged), so
    // "which env is this xell loaded with" reads at a glance. fit() truncates, never overflows.
    const envSuffix = x.env_key ? ` · ❖${x.env_key}${Number(x.env_var_count) === 0 ? '∅' : ''}` : '';
    const machTxt = fit(ctx, mach + envSuffix, w * (full && badge ? 0.44 : 0.5));
    const y = cy - size * 0.62;
    if (lock) {
      const pre = lock.g + ' ';
      const preW = ctx.measureText(pre).width;
      const txtW = ctx.measureText(machTxt).width;
      const x0 = cx - (preW + txtW) / 2;
      const prev = ctx.textAlign; ctx.textAlign = 'left';
      ctx.fillStyle = lock.c; ctx.fillText(pre, x0, y);
      ctx.fillStyle = inkMutedOf(x); ctx.fillText(machTxt, x0 + preW, y);
      ctx.textAlign = prev;
    } else {
      ctx.fillStyle = inkMutedOf(x);
      ctx.fillText('⌂ ' + machTxt, cx, y);
    }
  }
  const stack = ['db', 'server', 'webapp']
    .map((r) => (x.stack || []).find((s) => s.role === r))
    .filter(Boolean);
  if (full && stack.length) {
    const chipW = Math.min(30, w * 0.21), chipH = Math.max(12, size * 0.2);
    const gap = 4;
    const total = stack.length * chipW + (stack.length - 1) * gap;
    let px0 = cx - total / 2;
    const py = cy - size * 0.34;
    ctx.font = `600 ${Math.max(7.5, chipH * 0.55)}px 'Cascadia Code', monospace`;
    for (const c of stack) {
      // chip body
      ctx.beginPath();
      ctx.roundRect(px0, py - chipH / 2, chipW, chipH, 3);
      ctx.fillStyle = withAlpha('#0a0d13', 0.72);
      ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = withAlpha(COL.line, 1); ctx.stroke();
      // nick
      ctx.fillStyle = COL.text;
      ctx.fillText(nick(c.name), px0 + chipW / 2, py + 0.5);
      // health dot pinned to the chip's top-right corner
      ctx.beginPath(); ctx.arc(px0 + chipW - 1.5, py - chipH / 2 + 1.5, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = HEALTH[c.health] || HEALTH.unknown; ctx.fill();
      px0 += chipW + gap;
    }
  }

  // ── middle seam: identity ── grow a short slug to fill the card width (single line — it's the seam)
  // With a session title the seam splits in two: WHO it is (slug) rides just above WHAT it's
  // doing (the zee's task title) — the collapsed card answers both without expanding the flower.
  // Rows below shift down a notch to make the room; no title (ready xells, production) → the
  // layout is exactly what it was.
  // the dispatch convention prefixes titles with "xell : " — identity noise on a card this small
  const ownTitle = full && !x.is_production ? (x.zee_title || '').replace(/^xell\s*:\s*/i, '').trim() : '';
  const zeeTitle = !full || x.is_production ? ''
    // a managed worker names its crew ahead of its task: the cluster around a manager's persona hex
    // should not be a coincidence you have to infer
    : x.manager_slug ? `↳${x.manager_slug}${ownTitle ? ` · ${ownTitle}` : ''}`
    : ownTitle;
  const label = x.is_production ? '🛡 PRODUCTION' : shortSlug(x.slug);
  fillFont(ctx, label, w * 0.82, 8.5, size * 0.2, (p) => `600 ${p}px 'Segoe UI', sans-serif`);
  ctx.fillStyle = inkOf(x);
  ctx.fillText(fit(ctx, label, w * 0.82), cx, cy - (full ? size * (zeeTitle ? 0.14 : 0.06) : size * 0.2));
  if (zeeTitle) {
    ctx.font = `italic ${Math.max(7.5, size * 0.125)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = inkMutedOf(x);
    ctx.fillText(fit(ctx, zeeTitle, w * 0.88), cx, cy + size * 0.02);
  }

  // ── lower half ──
  // Live head (diff.head, read from the worktree) over the frozen head_commit provisioning base, so
  // a xell that has committed/rebased/landed shows where it actually is, not its old fork sha.
  // Kept SMALL on purpose: the compact card's lower half also carries the diffstat and status pill,
  // and a large monospace sha was crowding them out of the hexagon.
  const sha = (x.is_production ? x.deployed_commit : (diff?.head || x.head_commit))?.slice(0, 8);
  if (full) {
    if (sha) {
      ctx.font = `600 ${Math.max(7, size * 0.11)}px 'Cascadia Code', monospace`;
      // the trace colour would vanish on a lime/white identity fill, so those hexes read the sha in ink
      ctx.fillStyle = isIdentityFill(x) ? inkOf(x) : shaCol;
      ctx.fillText(sha, cx, cy + size * (zeeTitle ? 0.2 : 0.14));
    }
    // diff: "↑1 ↓7 · 4f +32/−6" — the SOURCE diff (worktree vs its branch's fork off main), i.e.
    // everything this xell would land, matching the expanded flower's COMMIT facet. NOT `diff.own`
    // (uncommitted-since-checkpoint): zees checkpoint-commit constantly, so `own` sits at +0/−0
    // almost always and the collapsed card looked like it never tracked any work. git convention
    // colouring (insertions green, deletions red) via drawDiffRow.
    if (diff && !x.is_production) {
      const y = cy + size * (zeeTitle ? 0.36 : 0.32);
      const parts = [
        { t: `↑${diff.ahead} ↓${diff.behind} · ${diff.files}f `, c: COL.muted },
        { t: `+${diff.insertions}`, c: COL.add },
        { t: `/−${diff.deletions}`, c: COL.del },
      ];
      // fill the card width (capped so it clears the sha above and the status pill below)
      const row = drawDiffFilled(ctx, cx, y, parts, { maxW: w * 0.82, minPx: 9, maxPx: size * 0.17 });
      // yellow blinking "actively working" dot, or red pause icon when paused
      if (isBusyZee(x)) {
        drawBusyDot(ctx, cx - row.width / 2 - size * 0.11, y, Math.max(2.4, size * 0.055));
      } else if (isPaused(x)) {
        drawPausedIcon(ctx, cx - row.width / 2 - size * 0.11, y, Math.max(2.4, size * 0.055));
      }
    }
    // status pill — the DISPLAY status (occ-working / occ-tendRequest / live-protected / …)
    const st = hiveStatusLabel(x);
    if (st) {
      ctx.font = `600 ${Math.max(7.5, size * 0.13)}px 'Segoe UI', sans-serif`;
      const pw = ctx.measureText(st).width + 12, ph = Math.max(11, size * 0.19);
      const py2 = cy + size * (zeeTitle ? 0.53 : 0.5);
      ctx.beginPath(); ctx.roundRect(cx - pw / 2, py2 - ph / 2, pw, ph, ph / 2);
      // On the two IDENTITY fills the pill flips to a DARK chip so the word stays readable on a
      // painted-white/lime hexagon (a faint status-tinted chip would vanish); elsewhere it stays the
      // existing faint status-tinted chip with status-coloured text.
      ctx.fillStyle = isIdentityFill(x) ? withAlpha('#0d1017', 0.78) : withAlpha(col, 0.22); ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = isIdentityFill(x) ? withAlpha(col, 0.85) : withAlpha(col, 0.7); ctx.stroke();
      ctx.fillStyle = col;
      ctx.fillText(st, cx, py2 + 0.5);
    }
    // ship line
    const ship = shipLine(x, diff);
    if (ship) {
      ctx.font = `${Math.max(7.5, size * 0.125)}px 'Segoe UI', sans-serif`;
      ctx.fillStyle = ship === 'ready' ? COL.working : COL.muted;
      ctx.fillText(fit(ctx, ship === 'ready' ? 'ship ready' : ship, w * 0.5), cx, cy + size * 0.7);
    }
  } else {
    // mid sizes: sha + status only
    if (sha) {
      ctx.font = `600 ${Math.max(8, size * 0.17)}px 'Cascadia Code', monospace`;
      ctx.fillStyle = isIdentityFill(x) ? inkOf(x) : shaCol;
      ctx.fillText(sha, cx, cy + size * 0.08);
    }
    ctx.font = `${Math.max(7.5, size * 0.15)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = inkMutedOf(x);
    ctx.fillText(fit(ctx, hiveStatusLabel(x), w * 0.6), cx, cy + size * 0.34);
  }
  ctx.restore();   // unclip
  mark();
  // The over-budget spend-alert ring + badge rides OUTSIDE the clip, last, so it never competes
  // with the card's own lines (migration 206 — per-provider alert amount set in Project setup).
  drawBurnAlert(ctx, cx, cy, size, x.burn_alert);
  // …and the ⛑ for a xell with a live medic call (256) — the other badge a human scanning the hive
  // must not miss. Its own vertex, so an over-budget xell that ALSO called the medic shows both.
  drawMedicBadge(ctx, cx, cy, size, x.medic_call);
  ctx.restore();
}

// ── harness badge: an avatar seated in its own honeycomb cell (docs §5) ───────
// A harness reads as "a persona worn by xells", not a work-cell — so instead of the two-half card it
// draws a faint dashed hex seat with a circular AVATAR at its centre, its label + consumer count
// below. The avatar image is a preloaded <img> drawn to canvas (reliable, unlike an SVG <image>);
// a lettermark is the fallback while it loads or if it fails.
export function drawHarnessBadge(ctx, cx, cy, size, h, img, { dim = false, hi = false } = {}) {
  const col = h.color || '#5b8cff';
  // avatar centre, nudged up to leave room for the label — and the disc itself kept smaller than it
  // used to be, because the badge now wears its own COSTUME (drawZeeAvatar reaches 2× the disc), and
  // at the old 0.42 radius a necktie or a shovel landed squarely on the label
  const ay = cy - size * 0.20;
  const r = size * 0.30;
  ctx.save();
  if (dim) ctx.globalAlpha = 0.28;             // dim with the rest when the focus is on a non-consumer
  // faint dashed hex seat — this cell is part of the grid, but clearly not a work-cell
  hexPath(ctx, cx, cy, size);
  ctx.fillStyle = withAlpha(col, hi ? 0.16 : 0.08);
  ctx.fill();
  ctx.lineWidth = hi ? 2 : 1.2; ctx.strokeStyle = withAlpha(col, hi ? 0.9 : 0.5);
  ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]);
  // highlight halo when a focused xell wears this harness
  if (hi) {
    ctx.beginPath(); ctx.arc(cx, ay, r + 4, 0, Math.PI * 2);
    ctx.lineWidth = 2.5; ctx.strokeStyle = COL.text; ctx.stroke();
  }
  // The harness's OWN cell is the one place the harness is the subject, so its authored badge stays
  // the face — but it is worn in the same language it is worn everywhere else (drawZeeAvatar's strap
  // + tool pip), so a human can match this cell to the pip hanging off a xell's provider coin.
  drawZeeAvatar(ctx, cx, ay, r, { gear: harnessGear(h), harnessImg: img, ring: col });
  // label + consumer count
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.max(9, size * 0.16)}px 'Segoe UI', sans-serif`;
  ctx.fillStyle = COL.text;
  ctx.fillText(fit(ctx, h.label || '', hexWidth(size) * 0.82), cx, cy + size * 0.5);
  // ×N counts every xell WEARING it, not just the ones wired to this cell — a manager wears a harness
  // without consuming a cell for it (its own hexagon is the persona), and it still counts as harnessed.
  // A harness that carries NOTHING says so in WORDS in place of that count: it looked identical to a
  // full one here (same seat, same disc, same label) while every zee wearing it was briefed with a
  // blank page. Colour is reinforcement; the word is the signal.
  const warn = harnessWarning(h);
  const n = wearersOf(h).length;
  if (warn) {
    ctx.font = `700 ${Math.max(8, size * 0.14)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = COL.error;
    ctx.fillText(fit(ctx, `${warn}${n ? ` ×${n}` : ''}`, hexWidth(size) * 0.86), cx, cy + size * 0.68);
  } else if (n) {
    ctx.font = `600 ${Math.max(8, size * 0.13)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = COL.muted;
    ctx.fillText(`×${n}`, cx, cy + size * 0.68);
  }
  ctx.restore();
}

// The badge's word for a harness carrying nothing — `bundle_empty` (the harness row in the Zeehive
// project repo is unreadable from the queenzee) beats `bundle_empty` (no personality/skills/memory),
// because it names the CAUSE. Same two fields, same precedence and nearly the same words as the DOM
// surfaces (web/src/harnessHealth.js) — a canvas cannot import the JSX helper, so the wording is
// kept short here and the two are locked together by test/harness-empty-visible.test.mjs.
export function harnessWarning(h) {
  if (h?.bundle_empty) return '⚠ empty';
  return null;
}

// The persona disc: a preloaded avatar image, else the harness's authored glyph, else a lettermark —
// on a dark disc ringed in the badge's colour. Shared by the HARNESS badge and the MANAGER hexagon,
// so "a persona seated in the grid" is drawn by ONE piece of code and the two cannot drift apart.
// `coin` overrides the disc fill (a brand coin — see drawZeeAvatar); `inset` pads the art inside the
// ring so a logo with no margin of its own does not touch it.
export function drawAvatarDisc(ctx, cx, cy, r, col, { img, glyph, letter, coin, inset = 2, ringWidth = 2 } = {}) {
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = coin || COL.bg; ctx.fill();
  ctx.lineWidth = ringWidth; ctx.strokeStyle = col; ctx.stroke();
  if (img && img.complete && img.naturalWidth) {
    const ir = Math.max(1, r - inset);
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, r - 1, 0, Math.PI * 2); ctx.clip();
    ctx.drawImage(img, cx - ir, cy - ir, ir * 2, ir * 2);
    ctx.restore();
    return;
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (glyph) {
    // authored persona badge: its chosen glyph (emoji/char) — no image needed
    ctx.font = `${r * 1.1}px 'Segoe UI Emoji', 'Segoe UI', sans-serif`;
    ctx.fillStyle = COL.text;
    ctx.fillText(String(glyph), cx, cy + r * 0.04);
  } else {
    ctx.fillStyle = col;
    ctx.font = `700 ${r}px 'Segoe UI', sans-serif`;
    ctx.fillText(String(letter || 'H'), cx, cy);
  }
}

// ── THE ZEE BADGE: a provider coin, WEARING its harness ───────────────────────
// One drawing, one rule, everywhere a zee is shown (worker hexagon, manager hexagon, flower):
//
//      \\|//  wings           the AI PROVIDER is the coin — its logo on its brand disc. It is the
//     ( logo )⚒ hammer        identity, because "whose model is burning here" is the fact a human
//        ▼ necktie            reads across the room.
//                             the HARNESS is the COSTUME around it: real artwork, cut to the job —
// a scout gets wings, a builder a hammer, a manager a necktie, a reviewer glasses across the face
// (../harnessGear.js). The same hammer hangs on a claude coin and on an openai coin: the silhouette
// is the role, the coin under it is the vendor.
//
// Parts marked `behind` are painted BEFORE the coin (wings tuck behind it, so they read as strapped
// on rather than pasted over the logo), and `detail` parts are dropped when the badge is too small
// for them to be anything but noise. A harness may wear UP TO THREE accessories (border / hat /
// equipment): borders always under the coin, hats always on top, equipment honouring each part's
// `behind` flag — same split ZeeAvatar.jsx uses in the DOM. With no provider resolved the
// harness's own face takes the coin's place, costume and all.
//
// paintAccessories normalises each accessory into a temporary gear whose selected parts all have
// `behind: false`, then hands them to drawGearLayer with behind:false so the layer decision we
// already made is what gets painted (drawGearLayer itself filters on part.behind).
function paintAccessories(ctx, cx, cy, r, gear, { behind, detail }) {
  const items = gear.accessories?.length
    ? gear.accessories
    : (gear.art ? [{ key: gear.gear, category: 'equipment', art: gear.art }] : []);
  const color = gear.empty ? '#e5554e' : gear.color;
  let n = 0;
  for (const acc of items) {
    if (!acc.art?.parts) continue;              // custom SVG stamps are DOM-only (no path walk)
    const parts = acc.art.parts
      .filter((part) => {
        if (acc.category === 'hat') return !behind;
        if (acc.category === 'border') return behind;
        return !!part.behind === behind;
      })
      .filter((part) => !(part.detail && !detail))
      .map((part) => ({ ...part, behind: false }));
    if (!parts.length) continue;
    n += drawGearLayer(ctx, cx, cy, r, { art: { parts }, color, empty: false },
      { behind: false, detail: true });
  }
  return n;
}

export function drawZeeAvatar(ctx, cx, cy, r, { provider = null, providerImg = null, gear = null,
                                                harnessImg = null, ring = null,
                                                // remaining usage limit 0–100; draws an HP bar
                                                // across the middle of the provider coin
                                                availablePct = null } = {}) {
  const detail = r >= 13;                       // below this a feather notch is three grey pixels
  // 1. borders + equipment-behind — everything that belongs UNDER the coin
  if (gear && r >= 5) paintAccessories(ctx, cx, cy, r, gear, { behind: true, detail });

  // 2. the coin. Provider art when we know the vendor; otherwise the harness's own face (legacy).
  if (provider) {
    // inset ≈ r·(1−1/√2): the logo is blitted as a SQUARE inside a round clip, so anything less
    // shaves the corners off a mark that fills its box (claude's rays, the Z's plate).
    // The brand ring stays hairline — the coin is the identity; the COSTUME is what must read as worn.
    drawAvatarDisc(ctx, cx, cy, r, ring || provider.color, { img: providerImg, coin: provider.coin,
      letter: provider.label[0], inset: Math.max(1.5, r * 0.26), ringWidth: Math.max(1, r * 0.055) });
  } else {
    // No provider resolved → the harness is the face (what every badge used to be). Its authored
    // badge art if it has any, else its INITIAL — never its glyph, which belongs to the costume.
    drawAvatarDisc(ctx, cx, cy, r, ring || gear?.color || COL.ready,
      { img: harnessImg, glyph: gear ? null : undefined, letter: gear ? gear.label[0].toUpperCase() : 'H',
        ringWidth: Math.max(1.2, r * 0.07) });
  }
  // 2b. HP bar — horizontal slice through the middle of the coin. Green = remaining usage limit,
  // red = used. Clipped to the disc so it reads as part of the badge, not a sticker on top.
  // Only drawn when we know a % (gateway snapshot for the account that is running this xell).
  if (availablePct != null && Number.isFinite(Number(availablePct)) && r >= 6) {
    const free = Math.max(0, Math.min(100, Number(availablePct))) / 100;
    const used = 1 - free;
    const barH = Math.max(1.5, r * 0.18);
    const y = cy - barH / 2;
    const x0 = cx - r;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    if (used > 0.001) {
      ctx.fillStyle = 'rgba(196, 68, 68, 0.92)';
      ctx.fillRect(x0, y, r * 2 * used, barH);
    }
    if (free > 0.001) {
      ctx.fillStyle = 'rgba(61, 154, 95, 0.92)';
      ctx.fillRect(x0 + r * 2 * used, y, r * 2 * free, barH);
    }
    // hairline outline so the bar reads on light and dark coins alike
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 0.5;
    ctx.strokeRect(x0, y, r * 2, barH);
    ctx.restore();
  }
  if (!gear || r < 5) return;                   // too small to dress — the coin alone is the badge

  // 3. hats + equipment-front — the tool on the belt, glasses on the face, hat on the crown
  paintAccessories(ctx, cx, cy, r, gear, { behind: false, detail });

  // 4. …and for a harness with no costume of its own, its glyph on the fallback ribbon's plate:
  //    the nameplate is the shape, the glyph is what is written on it. Also honour a ribbon worn
  //    as one of several accessories.
  const ribbon = (gear.accessories || []).find((a) => a.art?.glyphOn) || (gear.art?.glyphOn ? gear : null);
  const spot = ribbon?.art?.glyphOn || gear.art?.glyphOn;
  if (spot && gear.mark && r >= 11) {
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `700 ${r * 0.42}px 'Segoe UI Symbol', 'Segoe UI Emoji', 'Segoe UI', sans-serif`;
    ctx.fillStyle = COL.bg;
    ctx.fillText(gear.mark, cx + spot[0] * r, cy + spot[1] * r);
    ctx.restore();
  }
}

// The badge for a xell, resolved from the row + the harness it wears. Kept beside the drawing so
// every hexagon asks the same question the same way (and a test can ask it without a canvas).
export function zeeBadge(x, harness, { providerImg = null, harnessImg = null } = {}) {
  const provider = providerArtOf(x);
  const gear = harnessGear(harness);
  if (!provider && !gear) return null;
  // usage_available_pct rides the fleet row (model-aware remaining on the account running here).
  const availablePct = x?.usage_available_pct != null ? Number(x.usage_available_pct) : null;
  return { provider, gear, providerImg, harnessImg, availablePct };
}

// ── the MANAGER hexagon: a persona, not a work-cell ───────────────────────────
// Drawn in the HARNESS BADGE's language (dashed seat + the persona disc of the harness it wears) so a
// manager is identifiable across the room, before a single word is read — and deliberately WITHOUT
// the two things a manager can never act on: its head sha and its diffstat. In their place: the crew
// it runs (count, and how many are working / waiting on a human) and its read-only hold on prod. The
// prod-orange outer wall stays — that ring is the "this one holds production" tell.
export function drawManagerHex(ctx, hx, { hover, dim, crew = [], harness = null, img = null,
                                          providerImg = null,
                                          related = null, relatedTo = null, relColor = null }) {
  const { cx, cy, size, x } = hx;
  const col = statusColor(x);                 // its hive status still colours it — a manager idles too
  const card = managerCard(x, crew);
  const w = hexWidth(size);
  ctx.save();
  if (dim) ctx.globalAlpha = 0.3;

  // seat: the status wash, stroked DASHED — the harness badge's "part of the grid, not a work-cell"
  hexPath(ctx, cx, cy, size);
  const g = ctx.createLinearGradient(cx, cy - size, cx, cy + size);
  const wash = heatWash(x, hover);
  g.addColorStop(0, withAlpha(col, wash.top));
  g.addColorStop(1, withAlpha(col, wash.bot));
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = hover ? 2.4 : 1.4;
  ctx.strokeStyle = hover ? col : withAlpha(col, 0.7);
  ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
  // double wall in production orange: it runs a crew AND holds production read-only
  hexPath(ctx, cx, cy, size + 2.5);
  ctx.lineWidth = 2; ctx.strokeStyle = withAlpha(COL.prod, hover ? 0.95 : 0.7);
  ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
  if (hx.color) {
    hexPath(ctx, cx, cy, size - 3);
    ctx.lineWidth = 1.3; ctx.strokeStyle = withAlpha(hx.color, 0.9); ctx.stroke();
  }

  // its relation mark sits OUTSIDE the prod wall (gap 6, not 3) so the two dashed rings stay two rings,
  // and its word prefers the strip ABOVE the persona disc — only falling onto the disc's top edge on a
  // hex too narrow up there to read the word whole (a manager IS its avatar; cover it last)
  const mark = () => (related
    ? drawRelationMark(ctx, cx, cy, size, { kind: related, slug: relatedTo, color: relColor,
                                            gap: 6, tagY: [-0.78, -0.62] })
    : null);

  ctx.save();
  hexPath(ctx, cx, cy, size - 2);
  ctx.clip();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

  if (size < 30) {                            // tiny: the persona dot, ringed prod-orange
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(2, size * 0.24), 0, Math.PI * 2);
    ctx.fillStyle = isIdentityFill(x) ? inkOf(x) : col; ctx.fill();
    ctx.lineWidth = 1.2; ctx.strokeStyle = withAlpha(COL.prod, 0.9); ctx.stroke();
    ctx.restore(); mark(); ctx.restore(); return;
  }

  const full = size >= 52;
  // WHO is thinking, and what it is dressed as: the provider coin wearing this manager's harness
  // (drawZeeAvatar). A manager IS its badge, so this is the one place the composed avatar is the
  // hexagon's subject rather than a corner mark. No provider resolved → the harness's own disc,
  // exactly as before, with ⬢ standing in for a manager that wears no harness at all.
  const discR = size * (full ? 0.20 : 0.23);
  const discY = cy - size * (full ? 0.44 : 0.32);
  const badge = zeeBadge(x, harness, { providerImg, harnessImg: img });
  if (badge) {
    drawZeeAvatar(ctx, cx, discY, discR, { ...badge, ring: badge.provider ? null : harness?.color });
  } else {
    drawAvatarDisc(ctx, cx, discY, discR, COL.prod, { glyph: '⬢', letter: 'M' });
  }
  // A manager IS its persona here — so when that persona carries nothing, the hexagon must say it.
  // (This is the shape the original bug took: a manager zee, correctly seated, wearing a harness
  // with no manual in it, and nothing on screen different from a manager that had one.)
  const hwarn = harnessWarning(harness);
  if (hwarn) {
    ctx.beginPath(); ctx.arc(cx, discY, discR + 3, 0, Math.PI * 2);
    ctx.lineWidth = 2; ctx.strokeStyle = COL.error; ctx.stroke();
    if (full) {
      ctx.font = `700 ${Math.max(7, size * 0.12)}px 'Segoe UI', sans-serif`;
      ctx.fillStyle = COL.error;
      ctx.fillText(fit(ctx, `${hwarn} harness`, w * 0.8), cx, cy - size * 0.17);
    }
  }

  // identity (⬢ slug), grown to fill the seat
  fillFont(ctx, card.label, w * 0.82, 8.5, size * 0.2, (p) => `600 ${p}px 'Segoe UI', sans-serif`);
  ctx.fillStyle = inkOf(x);
  ctx.fillText(fit(ctx, card.label, w * 0.82), cx, cy + size * (full ? 0.02 : 0.16));

  if (full) {
    // seam: WHAT this manager is for (its directive) and how big its crew is — where a worker names
    // its task. The word "manager" is redundant (the shape already says it), so the directive takes
    // its place when there is one. fit() truncates from the END, so the directive is fitted FIRST to
    // leave the crew count its room — the count can never be clipped away.
    let seam;
    const crewTxt = card.crew;
    const dir = card.directive;
    if (dir) {
      ctx.font = `italic 7.5px 'Segoe UI', sans-serif`;
      const room = w * 0.88 - ctx.measureText(` · ${crewTxt}`).width - ctx.measureText('📜 ').width;
      seam = `📜 ${fit(ctx, dir, Math.max(24, room))} · ${crewTxt}`;
    } else {
      seam = `${card.role} · ${crewTxt}`;
    }
    fillFont(ctx, seam, w * 0.88, 7.5, size * 0.13, (p) => `italic ${p}px 'Segoe UI', sans-serif`);
    ctx.fillStyle = inkMutedOf(x);
    ctx.fillText(fit(ctx, seam, w * 0.88), cx, cy + size * 0.19);
    // the crew's ACTIVITY stands where a worker's DIFFSTAT stands — a manager's work is its crew.
    // Sized to FILL the card (the file's rule for every stat): it shrinks to fit rather than clipping
    // "1 working · 1 waiting" down to an ellipsis, which is where the whole line's information is.
    const line = card.activity || (card.count ? 'crew idle' : '—');
    fillFont(ctx, line, w * 0.82, 7, size * 0.15, (p) => `600 ${p}px 'Segoe UI', sans-serif`);
    ctx.fillStyle = card.activity ? inkOf(x) : withAlpha(inkMutedOf(x), 0.75);
    const shown = fit(ctx, line, w * 0.82);
    ctx.fillText(shown, cx, cy + size * 0.35);
    // and the yellow "actively working" dot rides beside it, exactly as it does on a worker
    // — or the red pause icon when the xell is paused
    if (isBusyZee(x)) {
      drawBusyDot(ctx, cx - ctx.measureText(shown).width / 2 - size * 0.11, cy + size * 0.35,
        Math.max(2.4, size * 0.055));
    } else if (isPaused(x)) {
      drawPausedIcon(ctx, cx - ctx.measureText(shown).width / 2 - size * 0.11, cy + size * 0.35,
        Math.max(2.4, size * 0.055));
    }
  }

  // status pill — the same pill every hexagon carries
  const st = hiveStatusLabel(x);
  if (full && st) {
    ctx.font = `600 ${Math.max(7.5, size * 0.13)}px 'Segoe UI', sans-serif`;
    const pw = ctx.measureText(st).width + 12, ph = Math.max(11, size * 0.19);
    const py = cy + size * 0.53;
    ctx.beginPath(); ctx.roundRect(cx - pw / 2, py - ph / 2, pw, ph, ph / 2);
    // the IDENTITY fills (router white / production lime) get a DARK pill so the word stays readable
    ctx.fillStyle = isIdentityFill(x) ? withAlpha('#0d1017', 0.78) : withAlpha(col, 0.22); ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = isIdentityFill(x) ? withAlpha(col, 0.85) : withAlpha(col, 0.7); ctx.stroke();
    ctx.fillStyle = col;
    ctx.fillText(st, cx, py + 0.5);
    // where a worker's ship line sits: what this manager holds in production
    if (card.prodShort) {
      // the hex has tapered to ~60% of its width down here — ask the geometry, don't guess a fraction
      const room = hexHalfWidthAt(size, size * 0.7) * 2 * 0.9;
      ctx.font = `${Math.max(7.5, size * 0.125)}px 'Segoe UI', sans-serif`;
      ctx.fillStyle = COL.prod;
      ctx.fillText(fit(ctx, card.prodShort, room), cx, cy + size * 0.7);
    }
  } else if (!full) {
    ctx.font = `${Math.max(7.5, size * 0.15)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = inkMutedOf(x);
    ctx.fillText(fit(ctx, `⬡ ×${card.count} · ${st}`, w * 0.7), cx, cy + size * 0.38);
  }
  ctx.restore();   // unclip
  mark();
  ctx.restore();
}

// ── the CREW facet's dot row, as geometry ─────────────────────────────────────
// One dot per crew member, in petal 5 of a MANAGER's bloom. Pure and SHARED: the facet draws from this
// and the hit-test records from it (flowerCrewRects), so a dot can never be drawn somewhere the pointer
// does not find it — the flower's buttons and container icons are recorded the same way. `max` caps the
// row at what fits; the overflow is counted in words ("+3") rather than crammed in.
export const CREW_PETAL = 5;
export function crewDotLayout(cx, cy, size, count, max = 12) {
  const shown = Math.min(Math.max(0, count), max);
  const r = Math.max(2.5, size * 0.05);
  const gap = r * 2.8;
  const y = cy + size * 0.06;
  const x0 = cx - ((shown - 1) * gap) / 2;
  return {
    r, y, gap, shown, hidden: Math.max(0, count - shown),
    dots: Array.from({ length: shown }, (_, i) => ({ x: x0 + i * gap, y, r })),
  };
}
// World-space pick targets for those dots, one per crew member: hovering one emits that WORKER's id —
// which lights its hexagon, its wire and its commit dot (#24/#25) — and clicking it opens its own
// bloom. The pick radius is padded well past the drawn dot: a 3px disc is a target you have to aim at.
export function flowerCrewRects(centers, size, crew = []) {
  const rows = crew || [];
  const centre = centers?.[CREW_PETAL];
  if (!rows.length || !centre) return null;
  const lay = crewDotLayout(centre[0], centre[1], size, rows.length);
  const pick = Math.max(lay.r * 1.9, 7);
  return lay.dots.map((d, i) => ({ x: d.x, y: d.y, r: pick, id: rows[i].id, slug: rows[i].slug }));
}

// ── the flower: rendered ON the grid cells it consumes (no overlay) ───────────
// Exported for the same reason the two hexagons are: its CREW facet is now an interactive list, and the
// only honest way to assert what a human sees there is to paint it into a recording 2D context.
export function drawFlower(ctx, centers, size, x, diff, machines, traceColor, crew = [],
                           { hoverId = null, badge = null } = {}) {
  const col = statusColor(x);
  // A manager's bloom keeps the five facets it has (identity, branch, session, containers, machine)
  // and swaps the two GIT facets — commit head and diffstat — for the two things a manager owns:
  // its CREW and its read-only reach into production.
  const petals = isManagerXell(x) ? managerFacets(x, machines, crew) : flowerFacets(x, diff, machines);
  // the focused bloom stays vivid, but still darker when cold / brighter when hot (base lifts it)
  const wash = heatWash(x, false, 0.14);
  centers.forEach(([hx, hy], i) => {
    const facet = petals[i];
    const isCenter = i === 0;
    ctx.save();
    hexPath(ctx, hx, hy, size - 1.5);
    const g = ctx.createLinearGradient(hx, hy - size, hx, hy + size);
    if (isCenter) { g.addColorStop(0, withAlpha(col, wash.top)); g.addColorStop(1, withAlpha(col, wash.bot)); }
    else { g.addColorStop(0, withAlpha(COL.panel, 1)); g.addColorStop(1, withAlpha(COL.bg, 1)); }
    ctx.fillStyle = g;
    ctx.fill();
    ctx.lineWidth = isCenter ? 2.4 : 1.4;
    ctx.strokeStyle = isCenter ? col : withAlpha(col, 0.45);
    ctx.stroke();
    ctx.clip();
    drawFacet(ctx, hx, hy, size, facet, col, isCenter, x, traceColor, { hoverId, badge });
    ctx.restore();
  });
}

// Per-hex CXELL indicator as a small inline lock GLYPH, shown before the machine name. The ︎
// (VS15) forces monochrome text presentation so ctx.fillStyle actually tints it. Reads runtime_key:
// cxell → 🔒 green (confined, on-protocol); local → 🔓 red (uncxell — the one to spot); remote → 🔒
// amber. null (no zee assigned yet) → no lock, keep the plain ⌂ machine glyph.
function cxellLock(x) {
  if (x.is_production) return null;
  const rk = x.runtime_key;
  if (!rk) return null;
  if (rk === 'claude-code-local') return { g: '\u{1F513}︎', c: COL.error };   // open lock
  if (rk === 'claude-code-remote') return { g: '\u{1F512}︎', c: COL.idle };   // closed, amber
  return { g: '\u{1F512}︎', c: COL.working };                                  // closed, green
}

// One canvas button centred at (cx, cy). Font must already be set. Returns its WORLD-space rect.
function drawPetalBtn(ctx, cx, cy, label, kind, accent, h, padX, tip = null) {
  const w = ctx.measureText(label).width + padX * 2;
  ctx.beginPath();
  ctx.roundRect(cx - w / 2, cy - h / 2, w, h, h / 2);
  ctx.fillStyle = withAlpha(COL.panel, 0.96);
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = withAlpha(accent, 0.65);
  ctx.stroke();
  ctx.fillStyle = withAlpha(COL.text, 0.94);
  ctx.fillText(label, cx, cy + 0.5);
  return { x: cx - w / 2, y: cy - h / 2, w, h, kind, tip };
}

// Lay out a row of 1–2 buttons centred at (cx, cy), left→right. Each btn is {label, kind, accent}.
// Returns their WORLD-space rects. (Extends the old bespoke pull/push side-by-side to any short row.)
function drawPetalRow(ctx, cx, cy, btns, { h, padX, gap, accent }) {
  const ws = btns.map((b) => ctx.measureText(b.label).width + padX * 2);
  const total = ws.reduce((a, b) => a + b, 0) + gap * (btns.length - 1);
  let x0 = cx - total / 2;
  const rects = [];
  btns.forEach((b, i) => {
    rects.push(drawPetalBtn(ctx, x0 + ws[i] / 2, cy, b.label, b.kind, b.accent || accent, h, padX, b.tip));
    x0 += ws[i] + gap;
  });
  return rects;
}

// ── the QUEENZEE node: the orchestrator's host, drawn as a distinct amber hex ────────────────
// Not a work-cell: it has no git state, no flower, no crew. The Zeehive logo + "QUEENZEE" label, a
// glow that lifts on hover, and a "▚ logs" pill button beneath the hex (hit-tested like the
// flower's buttons, so a click opens the queenzee activity log). Returns the logs button's world
// rect. `logo` is a preloaded HTMLImageElement of the brand mark (same getImg path harness
// avatars use); when it is not yet loaded the ⌂ glyph stands in so the node never draws empty.
//
// The persistent BLANK '+ hexagon' — the create affordance drawn in the cell beside the queenzee
// node (0,1). A dashed blank hex with a centred '+', the same not-a-work-cell dashed language the
// vacant work-node seat uses, but with no title/status/chip: it is not a cell, it is a button. Its
// geometry is recorded (geomRef.current.plus) and hit-tested so a click opens the + menu.
export function drawPlusHex(ctx, cx, cy, size, { hover = false } = {}) {
  const s = size;
  ctx.save();
  hexPath(ctx, cx, cy, s);
  ctx.fillStyle = withAlpha(NODE.fill, hover ? 0.95 : 0.8);
  ctx.fill();
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = hover ? 2.2 : 1.4;
  ctx.strokeStyle = withAlpha(NODE.stroke, hover ? 1 : 0.6);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = withAlpha(NODE.text, hover ? 1 : 0.75);
  ctx.font = `600 ${Math.max(12, s * 0.42)}px 'Segoe UI', sans-serif`;
  ctx.fillText('+', cx, cy + 1);
  if (s >= 26) {
    ctx.font = `600 ${Math.max(6.5, s * 0.09)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = withAlpha(NODE.muted, hover ? 1 : 0.65);
    ctx.fillText('NEW', cx, cy + s * 0.46);
  }
  ctx.restore();
}

// `terminal` is the node's TERMINAL availability ('ready' | 'down' | 'none'). When it is not
// 'ready' the node is drawn with an explicit disabled state — a muted hex plus a "no terminal" /
// "server down" tag under the label — so the absence of a shell is visible BEFORE the click,
// never a silent dead click. 'down' (a prod server exists but the shell would fail) keeps the
// amber tint and says "server down" to surface the fault rather than masking it as "no terminal".
// `overlapped` is true when an expanded xell's bloom petal sits on this cell: the petal draws
// first, so a bright halo is added to lift the node above the petal's dark panel.
export function drawQueenzeeNode(ctx, cx, cy, size, { hover = false, logo = null, terminal = 'ready', overlapped = false } = {}) {
  const s = size;
  const disabled = terminal !== 'ready';
  const down = terminal === 'down';
  ctx.save();
  // A bloom petal on this cell is drawn first and would bury the node's dark hex in its dark
  // panel — a bright halo ring around the hex keeps the node readable as a distinct element. The
  // flower keeps CLICK precedence; this is purely visual lift.
  if (overlapped && !disabled) {
    ctx.beginPath();
    hexPath(ctx, cx, cy, s + 4);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = withAlpha(QZ.stroke, 0.9);
    ctx.shadowColor = QZ.stroke;
    ctx.shadowBlur = 16;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }
  hexPath(ctx, cx, cy, s);
  const g = ctx.createLinearGradient(cx, cy - s, cx, cy + s);
  g.addColorStop(0, disabled
    ? (down ? '#261d10' : '#1d1a16')
    : (hover ? '#2e2009' : QZ.fill));
  g.addColorStop(1, disabled ? '#0e0c09' : '#120d05');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = hover ? 2.6 : 1.6;
  ctx.strokeStyle = disabled
    ? withAlpha(down ? '#d09a3a' : QZ.stroke, 0.35)
    : QZ.stroke;
  ctx.shadowColor = disabled ? 'transparent' : QZ.stroke;
  ctx.shadowBlur = disabled ? 0 : (hover ? 20 : 9);
  ctx.stroke();
  ctx.shadowBlur = 0;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Brand mark above the word — the node is the MACHINE, and the logo is how a human spots it
  // across the honeycomb without reading the label. Falls back to ⌂ until the image lands.
  const logoR = Math.max(10, size * 0.28);
  const logoCy = cy - size * 0.22;
  if (logo && logo.complete && logo.naturalWidth) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, logoCy, logoR, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(logo, cx - logoR, logoCy - logoR, logoR * 2, logoR * 2);
    ctx.restore();
    // thin amber ring so the mark sits on the same language as the hex stroke
    ctx.beginPath();
    ctx.arc(cx, logoCy, logoR, 0, Math.PI * 2);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = disabled
      ? withAlpha(QZ.stroke, 0.35)
      : withAlpha(QZ.stroke, hover ? 0.95 : 0.7);
    ctx.stroke();
  } else {
    ctx.fillStyle = disabled ? withAlpha(QZ.text, 0.5) : QZ.text;
    ctx.font = `600 ${Math.max(9, size * 0.16)}px 'Segoe UI', sans-serif`;
    ctx.fillText('⌂', cx, logoCy);
  }
  ctx.fillStyle = disabled ? withAlpha(QZ.text, 0.65) : QZ.text;
  ctx.font = `700 ${Math.max(7, size * 0.115)}px 'Segoe UI', sans-serif`;
  ctx.fillText('QUEENZEE', cx, cy + size * 0.18);

  // the TERMINAL-state tag: explicit "no terminal" / "server down" so a missing or dead prod
  // server is visible BEFORE the click, never a silent dead click. 'down' keeps the amber tint
  // (a real fault to surface — the bridge will say "not running"), 'none' is genuinely disabled.
  if (terminal !== 'ready') {
    ctx.font = `600 ${Math.max(6.5, size * 0.08)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = down ? withAlpha('#e8b34b', 0.95) : withAlpha(COL.muted, 0.9);
    ctx.fillText(down ? 'server down' : 'no terminal', cx, cy + size * 0.38);
  }

  // the "▚ logs" button — the SAME shape as a flower action button so a human who knows one
  // recognises the other. Returns its rect for hit-testing.
  ctx.font = `600 ${Math.max(8, size * 0.115)}px 'Segoe UI', sans-serif`;
  const bh = Math.max(14, size * 0.2);
  const rect = drawPetalBtn(ctx, cx, cy + size * 0.52, '▚ logs', 'qz-logs', QZ.accent, bh, size * 0.11);
  ctx.restore();
  return rect;
}

// ── queenzee↔xell activity arrows ─────────────────────────────────────────────
// Animated dashed line + arrowhead for each live interaction: q2x runs queenzee→xell (amber, dashes
// flowing toward the xell), x2q runs xell→queenzee (blue, dashes flowing toward the queenzee). The
// line fades over its last stretch (alpha from the caller), and the arrowhead lands on the target
// so the direction is readable even when a burst of lines crosses. `interactions` is a Map keyed
// `${xell_id}:${dir}` → {dir, kind, t0, sticky?}.
//
// SHIP is special: kind==='ship' + dir==='q2x' is the queenzee→PRODUCTION deploy line. Sticky
// entries keep full alpha and skip the age fade — a ship can run for many minutes and the line
// must stay lit the whole time. Colour: ship uses the production-lock orange (COL.prod) so it
// reads as "deploy", not as a routine provision flash.
export function drawActivityLines(ctx, hexes, qz, interactions, now) {
  if (!qz || !interactions || interactions.size === 0) return;
  const hexById = {};
  for (const hx of hexes) hexById[hx.id] = hx;
  for (const [, it] of interactions) {
    const hx = hexById[it.xell_id];
    if (!hx) continue;
    const age = now - it.t0;
    let a;
    if (it.sticky) {
      a = 1;
    } else {
      if (age < 0 || age >= QZ_LINE_MS) continue;
      // hold full alpha for the first ~half of the life, then fade out to zero
      a = 1 - Math.max(0, age - QZ_LINE_MS * 0.5) / (QZ_LINE_MS * 0.5);
    }
    if (a <= 0) continue;
    const from = it.dir === 'q2x' ? qz : { cx: hx.cx, cy: hx.cy };
    const to = it.dir === 'q2x' ? { cx: hx.cx, cy: hx.cy } : qz;
    // ship→prod is the deploy line (prod orange); other q2x stays amber; x2q stays blue
    const col = it.kind === 'ship' && it.dir === 'q2x' ? COL.prod
      : (it.dir === 'q2x' ? QZ.line : '#5bc6ff');
    const lw = it.kind === 'ship' && it.dir === 'q2x' ? 2.6 : 2;
    ctx.save();
    ctx.strokeStyle = withAlpha(col, a);
    ctx.lineWidth = lw;
    // the dash offset animates the flow DIRECTION: decreasing moves the dashes toward +x/y
    // (q2x → the xell), increasing moves them back (x2q → the queenzee).
    ctx.setLineDash([5, 7]);
    ctx.lineDashOffset = it.dir === 'q2x' ? -now / 45 : now / 45;
    ctx.beginPath();
    ctx.moveTo(from.cx, from.cy);
    ctx.lineTo(to.cx, to.cy);
    ctx.stroke();
    ctx.setLineDash([]);
    // arrowhead at the target end, pointing along the line
    const ang = Math.atan2(to.cy - from.cy, to.cx - from.cx);
    const ah = Math.max(7, Math.min(13, hx.size * 0.17));
    ctx.fillStyle = withAlpha(col, a);
    ctx.beginPath();
    ctx.moveTo(to.cx, to.cy);
    ctx.lineTo(to.cx - ah * Math.cos(ang - 0.42), to.cy - ah * Math.sin(ang - 0.42));
    ctx.lineTo(to.cx - ah * Math.cos(ang + 0.42), to.cy - ah * Math.sin(ang + 0.42));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

// The flower's per-xell actions, drawn INSIDE the facet each verb belongs to and hit-tested in
// onPointerUp (no DOM toolbar). Placement mirrors meaning: build in CONTAINERS(3), terminal+nudge in
// SESSION(2), pull(+land) in COMMIT(5), PR(+ship) in DIFF·AGE(6), mark-done in BRANCH(1).
//
// VISIBILITY follows the STATE OF THE WORK, not whether a request was raised — so a zee that
// finishes is never left hanging waiting for a human who has no button to click (Mark, 2026-07-22):
//   • land  shows whenever there is committed work not yet on main (diff.ahead > 0) — you have
//     something to land — OR a land request is already pending.
//   • ship  shows whenever the work is landed, clean and not yet in prod (shipLine 'ready') — you
//     have something to ship — OR a ship request is already pending.
//   • mark-done is ALWAYS visible, regardless of status — it is the teardown verb and must never be
//     gated behind a particular lifecycle state.
// The natural progression falls out: unlanded → land, landed → ship, and done is always there. A
// pending request is OR'd in so the button still surfaces before the diff has loaded. Buttons sit
// low in their petal so the facet's own text still reads above them.
export function petalVerbs(x, diff) {
  if (x.is_production) return {};
  const buildable = (x.stack || []).some((c) => c.role === 'server' || c.role === 'webapp');
  const cxell = x.viewer_kind === 'ssh-terminal' && !!x.viewer_url;
  const manager = isManagerXell(x);
  const st = x.hive_status;
  const quarantined = !!x.quarantined_at;
  const canLand = (!!diff && diff.ahead > 0)                      // committed work not yet on main…
    || st === 'occ-landRequest' || st === 'occ-landHint';         // …or a land request/hint standing
  const canShip = shipLine(x, diff) === 'ready'                   // landed, clean, not in prod…
    || st === 'occ-shipRequest' || st === 'occ-shipHint';         // …or a ship request/hint standing
  const v = {};
  if (buildable) v[3] = ['build'];                                // CONTAINERS petal
  // SESSION petal (2): pause/play toggle — depends on the xell's actual paused state.
  // Checks both hive_status (for fleet-wide and project pauses) and xell_paused (for
  // per-xell individual pauses from the xell_pause_state table).
  const xPaused = x.hive_status === 'occ-paused' || x.xell_paused === true;
  // ⟳ CAGE joins them for a cxell: restart the container the zee lives in. It sits HERE, beside the
  // terminal, because that is where the failure it cures is noticed — a cage docker still calls
  // 'running' with a dead ssh door or a silent agent, which the recovery loop (exited-only) never
  // sees. The honeycomb is the surface an operator actually watches, so a verb that exists only on
  // the xell card is a verb that does not exist. Last in the row: least used, most disruptive.
  v[2] = cxell
    ? (xPaused ? ['resume', 'terminal', 'nudge', 'cage'] : ['pause', 'terminal', 'nudge', 'cage'])
    : (xPaused ? ['resume'] : ['pause']);
  // MACHINE petal — env / message / directives. Directives is ALWAYS offered: every xell
  // has a brief it was given (task_text), and the panel shows that first even when there is no
  // manager⇄worker conversation yet. Hiding it for "unmanaged" workers made the button look missing
  // on the majority of hexes, and the context menu inherits this list.
  v[4] = cxell ? ['env', 'message', 'directives'] : ['env', 'directives'];
  // OBSERVABILITY — the per-turn ledger is always available: every xell can have turns recorded
  // (a spawn, a resume, an interactive turn). Read-only, so it shows even on a production xell
  // (production has no working tree but can have a burn history).
  v[4] = [...v[4], 'observability'];
  // BRANCH petal — the two ways a xell's current job ENDS, side by side, because they are each
  // other's alternative: SWAP keeps the xell and changes who is in it (same branch, same commits,
  // same containers, same db, same card), DONE tears it down. A human reaching for "mark done"
  // because the persona in there is wrong should see the cheaper verb in the same breath.
  //
  // Not on a MANAGER: re-dispatching a manager re-mints its production read-only role (a live
  // CREATE/ALTER ROLE + password rotation), so the server refuses to re-crew one — and a button that
  // can only ever return a refusal is the same mistake as drawing `land` on a manager.
  //
  // QUARANTINED (ticket #81): the cage killed N zees in a row and is FROZEN — no agent until a human
  // decides between the two arms, which are exactly the two verbs this petal then carries. RESCUE
  // clears the quarantine so a fresh agent can be dispatched into the same worktree/branch; DONE
  // (the "reap the cage" arm) tears it down. SWAP is replaced by rescue because the quarantine guard
  // refuses to dispatch ANY new agent into the cage — a swap button that can only return a refusal
  // is the same mistake as drawing `land` on a manager.
  if (quarantined) {
    v[1] = ['rescue', 'done'];
  } else {
    v[1] = manager ? ['done'] : ['swap', 'done'];
  }
  // The GIT verbs — pull, land and PR — exist only for a xell that can write to the xource. A MANAGER
  // cannot: xellgit's ctx() refuses every git write verb for it, and the landgate declines its push
  // without even raising a request. Drawing those buttons on a manager offers a human three clicks
  // that can only ever return a refusal, so the manager's two petals (CREW, PROD·AGE) carry neither.
  // SHIP stays: a ship is deliberately NOT blocked for a manager — it is often the agent holding the
  // whole picture, and the ship gate still refuses anything unlanded and still runs from main.
  if (!manager) {
    v[5] = canLand ? ['pull', 'land'] : ['pull'];                 // COMMIT petal
    v[6] = canShip ? ['pr', 'ship'] : ['pr'];                     // DIFF·AGE petal
  } else if (canShip) {
    v[6] = ['ship'];                                              // PROD·AGE petal
  }
  return v;
}

// kind → the label drawn ON the flower. Crowded petals (MACHINE with env/message/directives,
// BRANCH with swap+done) overflowed the hexagon when the labels carried words — so the flower is
// icon-only for those verbs, matching terminal/nudge/pause. The context menu keeps the full words
// (VERB_MENU_LABEL); hover tooltips (VERB_TOOLTIP) name the icon on the canvas.
const VERB_LABEL = {
  build: '🔨', terminal: '⌨', nudge: '💬', env: '❖', message: '📨',
  pull: '↓', land: '⬆', pr: 'PR', ship: '🚀', swap: '♻', rescue: '🛟',
  pause: '⏸', resume: '▶', directives: '🧭', observability: '◉', cage: '⟳',
};
const VERB_ACCENT = { nudge: 'working', message: 'working', land: 'working', ship: 'prod',
  done: 'error', swap: 'working', pause: 'error', resume: 'working', cage: 'error', rescue: 'working' };
// Verb tooltips shown when hovering an icon-only button on the canvas flower.
const VERB_TOOLTIP = {
  terminal: 'Open a live terminal into this cxell zee',
  nudge: 'Nudge the zee back into its session — calls it after a pause or inactivity',
  build: 'Build the app tier containers',
  env: 'View this xell\'s environment variables',
  message: 'Send a message to this zee',
  pull: 'Pull latest from the remote source',
  land: 'Land your committed work on main',
  pr: 'Open a pull request',
  ship: 'Ship to production',
  swap: 'Swap the zee for a different persona',
  rescue: 'Rescue this quarantined xell — clear the quarantine so a fresh agent can be dispatched into the same worktree and branch',
  done: 'Mark this xell done',
  pause: 'Pause this xell — interrupts its zee mid-turn',
  resume: 'Resume this xell — calls the zee back',
  directives: 'See this xell\'s directive — the brief it was given (a manager\'s programme), and the conversation around it',
  observability: 'Open the per-turn observability ledger — what the zee did, what it cost',
  cage: 'Restart this zee\'s cxell container — stop → start → re-open the ssh door → re-apply the egress firewall → resume the session',
};

// The RIGHT-CLICK context menu (a DOM overlay on the honeycomb) reuses the SAME verb list as the
// flower — one source of truth, two surfaces. The flower draws icon-only buttons (⌨ / ⏸ / 💬…) that
// read fine on the canvas, but a menu row needs a word, so the menu gets its own full-text label.
const VERB_MENU_LABEL = {
  build: '🔨 Build', terminal: '⌨ Terminal', nudge: '💬 Nudge',
  env: '❖ Environment', message: '📨 Message', directives: '🧭 Directives',
  observability: '◉ Observability',
  pull: '↓ Pull', land: '⬆ Land', pr: 'PR', ship: '🚀 Ship',
  swap: '♻ Swap zee', pause: '⏸ Pause', resume: '▶ Resume', cage: '⟳ Restart cage',
  rescue: '🛟 Rescue',
};
// Which menu rows carry the destructive tone (the flower paints the same kinds with COL.error).
// The cage restart earns it: if a turn is live in there, the restart ends it.
const VERB_MENU_TONE = { done: 'danger', pause: 'danger', cage: 'danger' };

// Mark-done reads its state (confirm / mark / clean up). The FLOWER draws a short icon (doneIcon)
// so the branch petal stays inside the hexagon next to ♻; the CONTEXT MENU keeps the full words
// (doneLabel) so a right-click row still names the action.
function doneIcon(x) {
  return x.status === 'awaiting-done' ? '✓' : (x.task_id ? '✓' : '✕');
}
function doneLabel(x) {
  return x.status === 'awaiting-done' ? '✓ confirm done' : (x.task_id ? '✓ mark done' : '✕ clean up');
}
function doneTip(x) {
  return x.status === 'awaiting-done' ? 'Confirm this xell is done'
    : (x.task_id ? 'Mark this xell done' : 'Clean up this xell (no task to mark done)');
}

// The xell context menu's items — the "existing actions available in its flower", listed without
// opening the flower. A pure function (like petalVerbs, which it reuses) so the menu can be
// unit-tested without a browser. Order follows the flower: the two diff-petal viewers first (they are
// the flower's read-mostly interactions), then the verb buttons in petal order 1→6.
export function xellContextMenuItems(x, diff) {
  const items = [];
  // HELD AT THE GATE — the zee's land/ship request is waiting on a human and the zee is the one
  // blocked, so the human already looking at the hexagon can send the literal 'zee land'/'zee ship'
  // into its live session without opening a terminal. The row appears ONLY while the gate is actually
  // holding (hive_status occ-landRequest/occ-shipRequest) — never for a hint and never for a zee not
  // waiting — so a human cannot re-send a verb at a zee that has nothing pending. Not on a manager or
  // production: those carry no land/ship verbs (the same rule petalVerbs encodes).
  if (!x.is_production && !isManagerXell(x)) {
    if (x.hive_status === 'occ-landRequest') {
      items.push({ kind: 'sendLand', label: '⬆ Send “zee land” to zee', tone: '' });
    } else if (x.hive_status === 'occ-shipRequest') {
      items.push({ kind: 'sendShip', label: '🚀 Send “zee ship” to zee', tone: '' });
    }
  }
  // THE DEV DATABASE — what this xell is bound to, and the repair when it has LOST it. Only a
  // non-production xell: a prod xell's database is not a dev binding, and re-pointing one is its own
  // gated path. A LOST binding LEADS the menu, because it is the one state nothing else on the
  // hexagon can show — a dropped clone database and a healthy shared db draw exactly the same
  // containers facet. A healthy binding sits with the machine verbs instead (below, after the
  // read-only diff petals), where it is an ordinary action rather than an alarm.
  const dbBinding = x.is_production ? null : xellDbBinding(x);
  if (dbBinding?.lost) items.push({ kind: 'database', label: devDbMenuLabel(x), tone: 'danger' });
  // The two DIFF petals (commit/source stat, own stat) open the diff viewer on a worker's flower; a
  // manager's petals 5/6 are CREW and PROD·AGE instead, so a manager gets neither (same rule as
  // diffPetal()). Production keeps only the SOURCE side — "what is deployed vs the origin mirror" —
  // because prod has no working tree for the own diff (App's handler says so too).
  if (!isManagerXell(x)) {
    if (!x.is_production) items.push({ kind: 'owndiff', label: '↔ Own diff', tone: '' });
    items.push({ kind: 'srcdiff', label: '↔ Source diff', tone: '' });
  }
  if (dbBinding && !dbBinding.lost && !dbBinding.bindingIsProd) {
    items.push({ kind: 'database', label: devDbMenuLabel(x), tone: '' });
  }
  for (const [, kinds] of Object.entries(petalVerbs(x, diff))) {
    for (const kind of kinds || []) {
      items.push({
        kind,
        label: kind === 'done' ? doneLabel(x) : (VERB_MENU_LABEL[kind] || VERB_LABEL[kind] || kind),
        tone: VERB_MENU_TONE[kind] || '',
      });
    }
  }
  // THE XELL'S WORK ITEM — closing the task/activity it carries is its own decision, separate from
  // tearing the xell down (hive/workNode.js). Offered only for an OPEN task/activity.
  if (!x.is_production && isOpenWorkItem(x.work_item)) {
    items.push({ kind: 'workDone', label: `✓ Mark its ${x.work_item.kind} done (keep the xell)`, tone: '' });
  }
  return items;
}

export function drawFlowerButtons(ctx, centers, size, x, diff) {
  if (x.is_production) return [];
  const verbs = petalVerbs(x, diff);
  const R = COL.ready, D = COL.error, G = COL.working, P = COL.prod;
  const h = Math.max(15, size * 0.28);
  const padX = size * 0.13;
  const yOff = size * 0.5;                   // preferred depth: low in the petal, below the facet's own text
  const gap = size * 0.06;
  const opts = { h, padX, gap, accent: R };
  ctx.font = `600 ${Math.max(9, size * 0.145)}px 'Segoe UI', sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const rects = [];
  const at = (i) => centers[i];
  // A pointy-top hex narrows toward its bottom vertex, so a button parked at a fixed depth pokes out
  // through the lower slanted edges (worst for the wider two-button rows). Instead, fit each row: given
  // its measured total width, raise it just enough that its bottom corners stay inside the hex — with a
  // small inset off the stroked edge — and never lower than the preferred depth. Each row is also
  // clipped to its own petal as a hard guarantee that nothing can ever escape the hexagon.
  const halfW = hexWidth(size) / 2;                       // half flat-to-flat (widest half-width)
  const inset = size * 0.08;                              // breathing room off the edge stroke
  const rowDepth = (total) => {
    // lower-slant constraint (see pointInHex): a corner at (±total/2, dy) is inside while
    // size·halfW − (size/2)·(total/2) − halfW·dy ≥ 0, i.e. dy ≤ size·(1 − total/(4·halfW)).
    const yMax = size * (1 - total / (4 * halfW)) - h / 2 - inset;
    return Math.max(size * 0.28, Math.min(yOff, yMax));   // fit, but keep clear of the facet text above
  };
  // …and RAISING a row can only buy so much: the hex is widest at its waist, so a row wider than
  // flat-to-flat does not fit at ANY depth. Raising it then hits the floor and the clip cuts the
  // outer buttons in half — while their hit-rects, which are not clipped, go on answering clicks on
  // a button nobody can see. The SESSION petal reached four verbs (pause · terminal · nudge · cage)
  // and crossed that line, so a row that cannot fit as measured is TIGHTENED — less padding, a
  // narrower gap — until it does. Rows that already fit measure exactly as they always did.
  const maxTotal = 4 * halfW * (size * 0.72 - h / 2 - inset) / size;   // widest row the floor depth allows
  const fitRow = (btns) => {
    const labels = btns.reduce((a, b) => a + ctx.measureText(b.label).width, 0);
    const n = btns.length;
    let p = padX, g = gap;
    const width = () => labels + p * 2 * n + g * (n - 1);
    // Squeeze padding and gap together, down to a floor that still reads as separate pills.
    while (width() > maxTotal && p > size * 0.055) {
      p = Math.max(size * 0.055, p - size * 0.004);
      g = Math.max(size * 0.03, g - size * 0.003);
    }
    return { padX: p, gap: g, total: width() };
  };
  const row = (i, btns) => {
    if (!btns.length || !at(i)) return;
    const fit = fitRow(btns);
    const [px, py] = at(i);
    ctx.save();
    hexPath(ctx, px, py, size - 1.5);
    ctx.clip();
    rects.push(...drawPetalRow(ctx, px, py + rowDepth(fit.total), btns, { ...opts, padX: fit.padX, gap: fit.gap }));
    ctx.restore();
  };

  const accent = { working: G, prod: P, error: D };
  for (const [petal, kinds] of Object.entries(verbs)) {
    row(Number(petal), (kinds || []).map((kind) => {
      // Dynamic tips: done reads its state.
      let tip = null;
      if (kind === 'done') tip = doneTip(x);
      return {
        kind,
        label: kind === 'done' ? doneIcon(x) : VERB_LABEL[kind] || kind,
        accent: accent[VERB_ACCENT[kind]] || R,
        tip,
      };
    }));
  }
  return rects;
}

// Which PETAL is which diffstat — the two facets whose numbers open the DIFF VIEWER when clicked.
// A petal's index IS its facet index (drawFlower maps centers[i] → flowerFacets()[i]), so this must
// move with the facet order in flowerFacets: 5 = 'commit' (source diff), 6 = 'diff · age' (own diff).
// On a MANAGER those two petals are CREW and PROD·AGE instead (managerFacets), so there is no diff to
// open — hence `diffPetal()` rather than a bare lookup: a dead click beats the wrong viewer.
const DIFF_PETAL = { 5: 'srcdiff', 6: 'owndiff' };
const diffPetal = (x, cell) => (isManagerXell(x) ? null : DIFF_PETAL[cell] || null);

function flowerFacets(x, diff, machines) {
  const src = x.remote_source || {};
  const stack = x.stack || [];
  // real container rows (role/health/name — enough for drawContainerBox), not just a health dot.
  const cont = ['db', 'server', 'webapp'].map((r) => {
    const c = stack.find((s) => s.role === r);
    return { role: r, health: c?.health || null, name: c?.name || null, present: !!c };
  });
  return [
    { title: null, lines: [x.is_production ? 'PRODUCTION' : shortSlug(x.slug),
      hiveStatusLabel(x)] },
    { title: 'branch', lines: [stripBranch(x.branch) || '—', `src ${src.ref || '—'}`] },
    { title: 'session', lines: [x.zee_title || (x.claude_session_id ? x.claude_session_id.slice(0, 8) : '—'),
      x.zee_status === 'working' ? (x.zee_name || 'working') : (x.zee_status || '')] },
    { title: 'containers', kind: 'stack', stack: cont },
    { title: 'machine', lines: [machineOf(x, machines) || '—',
      x.env_key ? `❖ ${x.env_key}${Number(x.env_var_count) === 0 ? ' ∅' : ` ·${x.env_var_count}`}` : (x.runtime_label || '')] },
    { title: 'commit', kind: 'commitdiff',
      lines: [(x.is_production ? x.deployed_commit : (diff?.head || x.head_commit))?.slice(0, 8) || '—'], diff },
    { title: 'diff · age', kind: 'owndiff', diff, age: ageText(x.created_at) },
  ];
}

// The MANAGER bloom: the same seven petals, with the two GIT facets replaced. Petal 5 (commit head +
// source diffstat) and petal 6 (own diffstat) describe landing work — the one thing a manager is
// structurally refused — so they are swapped for CREW (who it runs, and what they are doing) and
// PROD · AGE (its read-only hold on production). Pure, so the swap is unit-tested rather than eyeballed.
export function managerFacets(x, machines, crew = []) {
  const base = flowerFacets(x, null, machines);
  const card = managerCard(x, crew);
  const f = base.slice();
  f[1] = { title: 'branch', lines: [stripBranch(x.branch) || '—', 'lands nothing — dispatches workers'] };
  f[5] = { title: 'crew', kind: 'crew', crew: (crew || []).map((w) => ({
    id: w.id, slug: shortSlug(w.slug), color: statusColor(w), busy: isBusyZee(w),
  })), card };
  f[6] = { title: 'prod · age', lines: [card.prod || 'no prod bind',
    base[6].age ? `age ${base[6].age}` : ''] };
  return f;
}

function drawFacet(ctx, cx, cy, size, facet, col, isCenter, x, traceColor, { hoverId = null, badge = null } = {}) {
  ctx.textAlign = 'center';
  if (isCenter) {
    ctx.textBaseline = 'middle';
    // the zee badge crowns the bloom's identity petal: WHOSE model is in this xell (the provider
    // coin) and WHAT it is dressed as (the harness strap + tool pip) — the same drawing the
    // collapsed hexagon carries at 10 o'clock, so opening a xell enlarges it rather than replacing it
    if (badge) drawZeeAvatar(ctx, cx, cy - size * 0.48, size * 0.13, badge);
    const titleMaxW = hexHalfWidthAt(size, 0) * 2 * 0.86;
    // grow a short slug to fill the bloom; a long one drops to min and wraps onto a second line
    const px = fillFont(ctx, facet.lines[0], titleMaxW, 11, Math.min(22, size * 0.26),
      (p) => `700 ${p}px 'Segoe UI', sans-serif`);
    const lines = wrapText(ctx, facet.lines[0], titleMaxW, 2);
    const lh = px * 1.06;
    const y0 = cy - size * 0.08 - ((lines.length - 1) * lh) / 2;
    ctx.fillStyle = inkOf(x);
    lines.forEach((ln, i) => ctx.fillText(ln, cx, y0 + i * lh));
    ctx.fillStyle = isIdentityFill(x) ? withAlpha(inkMutedOf(x), 0.95) : withAlpha(col, 0.95);
    fillFont(ctx, facet.lines[1], titleMaxW, 9, Math.min(14, size * 0.17),
      (p) => `${p}px 'Segoe UI', sans-serif`);
    ctx.fillText(facet.lines[1], cx, cy + size * 0.32 + ((lines.length - 1) * lh) / 2);
    return;
  }
  ctx.textBaseline = 'top';
  ctx.fillStyle = withAlpha(col, 0.9);
  ctx.font = `600 ${Math.min(9.5, size * 0.14)}px 'Segoe UI', sans-serif`;
  ctx.fillText(String(facet.title || '').toUpperCase(), cx, cy - size * 0.5);

  // CONTAINERS facet: the real container boxes (nick + type icon + health dot), not a row of dots —
  // the same object the machine columns show below, just drawn small enough to fit the petal.
  if (facet.kind === 'stack') {
    const roles = facet.stack;
    const { boxW, boxH, y, cxOf } = containerBoxLayout(cx, cy, size);
    roles.forEach((rr, i) => {
      const px = cxOf(i);
      if (rr.present) {
        drawContainerBox(ctx, px, y, boxW, boxH, rr);
      } else {
        ctx.beginPath();
        ctx.roundRect(px - boxW / 2, y - boxH / 2, boxW, boxH, Math.min(5, boxW * 0.18));
        ctx.setLineDash([2, 2]);
        ctx.lineWidth = 1; ctx.strokeStyle = withAlpha(COL.muted, 0.5); ctx.stroke();
        ctx.setLineDash([]);
      }
    });
    return;
  }

  // CREW facet (managers only): one status-coloured dot per worker — the same colour its own hexagon
  // is painted, so the cluster seated around this manager and this row read as the same crew — over
  // the count, and a caption of what they are doing. This is a manager's "diffstat": its work is the
  // crew, not a patch.
  if (facet.kind === 'crew') {
    ctx.textBaseline = 'middle';
    const card = facet.card || {};
    const rows = facet.crew || [];
    const headW = hexHalfWidthAt(size, size * 0.18) * 2 * 0.8;
    fillFont(ctx, `⬡ ×${rows.length}`, headW, 10, size * 0.3, (p) => `700 ${p}px 'Segoe UI', sans-serif`);
    ctx.fillStyle = rows.length ? COL.text : withAlpha(COL.muted, 0.8);
    ctx.fillText(rows.length ? `⬡ ×${rows.length}` : '⬡ no crew', cx, cy - size * 0.18);
    // The dot row is a LIST OF WORKERS, and it is interactive: hovering a dot lights that worker
    // everywhere (hexagon, wire, commit dot) and clicking it opens its own bloom. Two consequences for
    // the drawing. First, the geometry comes from crewDotLayout — the same function the hit-test reads,
    // so the dot you point at is the worker you get. Second, a dot was a COLOUR-ONLY signal (status
    // hue, nothing else): hovering one now NAMES it, because the word is the signal here too.
    const hovered = rows.findIndex((w) => w.id && w.id === hoverId);
    if (rows.length) {
      const lay = crewDotLayout(cx, cy, size, rows.length);
      lay.dots.forEach((d, i) => {
        const wkr = rows[i];
        const on = i === hovered;
        ctx.beginPath(); ctx.arc(d.x, d.y, on ? d.r * 1.6 : d.r, 0, Math.PI * 2);
        ctx.fillStyle = wkr.color; ctx.fill();
        if (on) {                                  // the one under the cursor: ringed, so it is unmissable
          ctx.lineWidth = 1.6; ctx.strokeStyle = COL.text; ctx.stroke();
        } else if (wkr.busy) {
          ctx.lineWidth = 1.2; ctx.strokeStyle = withAlpha('#ffd93b', 0.9); ctx.stroke();
        }
      });
      if (lay.hidden) {
        ctx.font = `${Math.min(9.5, size * 0.12)}px 'Segoe UI', sans-serif`;
        ctx.fillStyle = COL.muted;
        ctx.fillText(`+${lay.hidden}`, cx, lay.y + lay.r * 3);
      }
      // the affordance, DRAWN — this file's rule: on a canvas there is no cursor:pointer to discover by
      // hovering half a pixel. A hairline under the row says "these are links"…
      const rowW = (lay.shown - 1) * lay.gap + lay.r * 2;
      drawStatLink(ctx, cx, { y: lay.y + lay.r * (lay.hidden ? 4.2 : 1.6), width: rowW }, null);
    }
    // …and this line says what you can do with them, in words. It sits BELOW the caption rather than
    // sharing it: the caption is already a full line of information ("1 working · 1 waiting"), and an
    // affordance that has to fight the information for room is the one that loses.
    const room = (dy) => hexHalfWidthAt(size, size * dy) * 2 * 0.9;
    const pick = (variants, r) => variants.find((t) => ctx.measureText(t).width <= r) || null;
    // The caption: the crew's ACTIVITY — unless a dot is under the cursor, in which case it names WHO
    // that is. A named worker beats "1 working · 1 waiting" while you are pointing at one, and until now
    // a dot said nothing at all but its status colour.
    ctx.font = `${Math.min(10, size * 0.13)}px 'Segoe UI', sans-serif`;
    ctx.fillStyle = hovered >= 0 ? COL.text : COL.muted;
    ctx.fillText(fit(ctx, hovered >= 0
      ? `⬡ ${rows[hovered].slug}`
      : card.activity || (card.count ? 'crew idle' : 'nothing dispatched yet'), room(0.3)),
    cx, cy + size * 0.3);
    if (rows.length) {
      ctx.font = "9px 'Segoe UI', sans-serif";
      ctx.fillStyle = withAlpha(COL.muted, 0.75);
      // longest that FITS; if even the short form cannot be read, nothing is drawn rather than an
      // ellipsised instruction (a truncated verb is not an affordance)
      const say = hovered >= 0
        ? pick(['click to open it', 'open it'], room(0.44))
        : pick(['hover a dot · click to open', 'hover a dot'], room(0.44));
      if (say) ctx.fillText(say, cx, cy + size * 0.44);
    }
    return;
  }

  // COMMIT facet: sha, the source diff (↑ahead ↓behind · files, git-coloured +ins/−del), and this
  // xell's own BURN (tokens + $ its zees have consumed). Stacked above the pull/push buttons.
  if (facet.kind === 'commitdiff') {
    ctx.textBaseline = 'middle';
    // the head sha reads in the git graph's trace colour for this xell (its wire + commit-dot ring),
    // tying the bloom to its line in the graph the same way the compact hex does.
    ctx.fillStyle = traceColor || COL.text;
    // sha stays modest — this facet also carries the source diffstat, burn line and pull/land
    // buttons, and a large monospace head was eating the room the other text needs.
    const shaW = hexHalfWidthAt(size, size * 0.16) * 2 * 0.9;
    fillFont(ctx, facet.lines[0] || '—', shaW, 8, size * 0.155,
      (px) => `600 ${px}px 'Cascadia Code', monospace`);
    ctx.fillText(facet.lines[0] || '—', cx, cy - size * 0.16);
    const d = facet.diff;
    if (d) {
      const dW = hexHalfWidthAt(size, size * 0.08) * 2 * 0.9;
      const row = drawDiffFilled(ctx, cx, cy + size * 0.08, [
        { t: `↑${d.ahead} ↓${d.behind} · ${d.files}f `, c: COL.muted },
        { t: `+${d.insertions}`, c: COL.add },
        { t: `/−${d.deletions}`, c: COL.del },
      ], { maxW: dW, minPx: 9, maxPx: size * 0.2 });
      // The stat is CLICKABLE (onPointerUp dispatches 'srcdiff' → the diff viewer), so it is drawn
      // like a link: underlined, with a one-word affordance. A number nobody knows they can click
      // is the same as a number they cannot.
      drawStatLink(ctx, cx, row, 'read the diff');
    } else {
      ctx.font = `${Math.min(10, size * 0.13)}px 'Segoe UI', sans-serif`;
      ctx.fillStyle = COL.muted;
      ctx.fillText('src —', cx, cy + size * 0.08);
    }
    const b = x.burn;
    ctx.font = `${Math.min(10.5, size * 0.135)}px 'Segoe UI', sans-serif`;
    if (b && (b.tokens > 0 || b.cost > 0)) {
      drawDiffRow(ctx, cx, cy + size * 0.32, [
        { t: '⚡', c: COL.idle },
        { t: ` ${fmtTok(b.tokens)} tok · `, c: COL.muted },
        { t: fmtUsd(b.cost), c: COL.idle },
      ]);
    } else {
      ctx.fillStyle = withAlpha(COL.muted, 0.6);
      ctx.fillText('⚡ no burn yet', cx, cy + size * 0.32);
    }
    return;
  }

  // DIFF · AGE facet: own (uncommitted-since-checkpoint) diff, git-coloured, then the xell's age.
  // This is the "make the diffs easily visible" facet — the stat is grown to fill the petal width
  // (well past the old 13px cap) and wraps its +ins/−del onto a second line when it runs long.
  if (facet.kind === 'owndiff') {
    ctx.textBaseline = 'middle';
    const own = facet.diff?.own;
    if (own) {
      const parts = [
        { t: '◈ ', c: withAlpha(col, 0.95) },
        { t: `${own.files}f `, c: COL.muted },
        { t: `+${own.insertions}`, c: COL.add },
        { t: `/−${own.deletions}`, c: COL.del },
      ];
      const maxW = hexHalfWidthAt(size, size * 0.05) * 2 * 0.9;
      const row = drawDiffFilled(ctx, cx, cy - size * 0.04, parts,
        { maxW, minPx: 9, maxPx: size * 0.34, split: 2 });
      // yellow blinking "actively working" dot, just left of the (first) diff row, or red pause icon
      if (isBusyZee(x)) {
        drawBusyDot(ctx, cx - row.width / 2 - size * 0.14, row.y, Math.max(3, size * 0.06));
      } else if (isPaused(x)) {
        drawPausedIcon(ctx, cx - row.width / 2 - size * 0.14, row.y, Math.max(3, size * 0.06));
      }
      // clickable, exactly like the source stat above → 'owndiff' (see onPointerUp)
      drawStatLink(ctx, cx, { ...row, y: row.wrapped ? row.y + size * 0.2 : row.y }, 'read the diff');
    } else {
      fillFont(ctx, '◈ —', hexHalfWidthAt(size, 0) * 2 * 0.9, 9, size * 0.3,
        (px) => `${px}px 'Segoe UI', sans-serif`);
      ctx.fillStyle = COL.text;
      ctx.fillText('◈ —', cx, cy - size * 0.04);
    }
    if (facet.age) {
      ctx.fillStyle = COL.muted;
      ctx.font = `${Math.min(9.5, size * 0.13)}px 'Segoe UI', sans-serif`;
      ctx.fillText(`age ${facet.age}`, cx, cy + size * 0.36);
    }
    return;
  }

  ctx.textBaseline = 'middle';
  const bodyMaxW = hexHalfWidthAt(size, size * 0.1) * 2 * 0.9;
  // MACHINE facet gets the cxell lock prefixed to the machine name (tinted), like the compact hex.
  const lock = facet.title === 'machine' ? cxellLock(x) : null;
  let subShift = 0;                                   // pushed down when the body wraps to two lines
  if (lock) {
    ctx.font = `${Math.min(11, size * 0.15)}px 'Segoe UI', sans-serif`;
    const name = fit(ctx, facet.lines[0] || '—', bodyMaxW - ctx.measureText(lock.g + ' ').width);
    const pre = lock.g + ' ';
    const preW = ctx.measureText(pre).width;
    const txtW = ctx.measureText(name).width;
    const x0 = cx - (preW + txtW) / 2;
    const prev = ctx.textAlign; ctx.textAlign = 'left';
    ctx.fillStyle = lock.c; ctx.fillText(pre, x0, cy);
    ctx.fillStyle = COL.text; ctx.fillText(name, x0 + preW, cy);
    ctx.textAlign = prev;
  } else {
    // grow to fill; wrap a long branch/session (its dashes/slashes are the break points) rather than
    // clip it, so the whole ref stays readable.
    ctx.fillStyle = COL.text;
    const px = fillFont(ctx, facet.lines[0] || '—', bodyMaxW, 9, size * 0.19,
      (p) => `${p}px 'Segoe UI', sans-serif`);
    const lines = wrapText(ctx, facet.lines[0] || '—', bodyMaxW, 2);
    const lh = px * 1.08;
    const y0 = cy - ((lines.length - 1) * lh) / 2;
    lines.forEach((ln, i) => ctx.fillText(ln, cx, y0 + i * lh));
    if (lines.length > 1) subShift = lh * 0.6;
  }
  if (facet.lines[1]) {
    ctx.fillStyle = COL.muted;
    ctx.font = `${Math.min(9.5, size * 0.13)}px 'Segoe UI', sans-serif`;
    ctx.fillText(fit(ctx, facet.lines[1], bodyMaxW), cx, cy + size * 0.28 + subShift);
  }
}
