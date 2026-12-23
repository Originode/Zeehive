import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { getFleet, getTimeline, getDiffs, getLogs, subscribe, GIT_TYPES, markDone,
         getProjects, createProject, deleteProject, setPoolTarget, buildXell,
         reapXell, rescueXell, pushXell, pullXell, prXell, acceptPull, updateProject, dismissLanding,
         streamFleetXells, dispatchTask, nudgeXell, requestShipXell, getProviderTokens, runBackup,
         sendXellMessage,
         swapXellZee,
         pauseXell, resumeXell, githubAccess, pushProject, pullRequestProject, pullProject, commitXourceDirty,
         routePrompt, deployRouter, redeployRouter, addManagerZee,
         squashHelps, squashOffer,
         dispatchMedic, dispatchMedicFromCall, listMedics,
         dismissMedicCall, dismissMedicSuggestion, undoMedicDismissal } from './api.js';
import { promptButton, hasAnyAccount } from './promptButtons.js';
// the ONE place the gateway-health state becomes words ("gateway unreachable at <addr>") — same
// vocabulary in every surface, tested in plain node (web/src/gatewayHealth.js)
import { gatewayHealthWord } from './gatewayHealth.js';
import MessageComposer from './MessageComposer.jsx';
import SwapZee from './SwapZee.jsx';
import XellEnvironment from './XellEnvironment.jsx';
import XellDatabase from './XellDatabase.jsx';
import Directives from './Directives.jsx';
import XellObservability from './XellObservability.jsx';
import { showAlert, showConfirm, showPrompt, showChoice } from './Dialog.jsx';
import { restartXellCage } from './cage.js';
import { showDiff } from './DiffViewer.jsx';
import ProjectSetup from './ProjectSetup.jsx';

const buildErr = (e) => showAlert('Build failed: ' + (e?.error || e?.message || e), { variant: 'error' });

import HiveCanvas from './hive/HiveCanvas.jsx';
// the manager↔crew relation, read by every view that draws it (honeycomb, wires, graph — and the DOM)
import { crewLinks } from './hive/crew.js';
import { createXellCache } from './hive/xellCache.js';
import { itemReachable, descendantXells } from './hive/level.js';
import { searchTokens, xellMatches, isSearchHotkey } from './hive/search.js';
import CrewChip from './CrewChip.jsx';
import GraphPane from './GraphPane.jsx';
import { beginPaneReposition, readSplit } from './paneSplit.js';
import Connectors from './Connectors.jsx';
import Terminal from './Terminal.jsx';
import ConsoleSettings from './ConsoleSettings.jsx';
import ProjectMenu from './ProjectMenu.jsx';

import BackupsPanel, { BackupsModal } from './Backups.jsx';
import LandingPanel, { LandCard, holdsRunway } from './Landing.jsx';
import ProdAsksPanel, { ProdBindCard, SeedCard } from './ProdData.jsx';
import XourceCleanPanel from './XourceClean.jsx';
import ManagerMintPanel from './ManagerMint.jsx';
import CredentialInjectPanel from './CredentialInject.jsx';
import VisualVerifyPanel from './VisualVerify.jsx';
import { AddManagerButton, DoneSuggestionCard } from './Manager.jsx';
import ShipPanel from './Ship.jsx';
import LandingPad from './LandingPad.jsx';
import { nick } from './nick.js';
import { ContainerMenu, isBusy } from './Container.jsx';
import MachineMatrix from './Machines.jsx';
import MeshStatusChip from './MeshStatus.jsx';
import TunnelStatusChip from './TunnelStatus.jsx';
import IngressStatusChip from './IngressStatus.jsx';
import ZeeTerminal, { ContainerTerminal } from './ZeeTerminal.jsx';
// a zee's badge: the AI PROVIDER's coin, wearing its harness (the honeycomb draws the same thing)
import FleetPause from './FleetPause.jsx';
import Dispatch from './Dispatch.jsx';
import WorkConsole, { WORK_VIEWS } from './work/WorkConsole.jsx';
// The ⛑ MEDIC BAY — medics have no xell, so they appear in NO xell-shaped surface (not the
// snapshot, not the honeycomb, not the pool). This is their separate UI (docs/medic-meta-plane-plan.md §5).
import MedicBay from './MedicBay.jsx';
// the honeycomb's WORK-NODE hierarchy reads the same plan the board does
import { listWorkItems, deployWorkItem, createWorkItem, patchWorkItem } from './work/workApi.js';
import { FOCUS_XELL_EVENT } from './XellLink.jsx';
import { shouldAskWorkItemDone, workItemDoneQuestion, workItemChoices, workItemStatusFor, workItemTeardownLine, xellWorkItem, workNodeActions, workNodeConfirm } from './hive/workNode.js';
import DeliveryTelemetry from './DeliveryTelemetry.jsx';
import Toasts from './Toasts.jsx';
// THE URL IS THE WORK-NODE PATH — /<project>/<child>/<child>. See web/src/route.js for the scheme.
import { findProject, formatPath, legacyProjectParam, parsePath, pathSegments, resolveNodes } from './route.js';

const PROJECT_KEY = 'zeehive.project';

// THE HONEYCOMB PANE'S VIEWS — the honeycomb itself, then the work tracker's own views, taken from
// the tracker rather than retyped here (WORK_VIEWS in web/src/work/WorkConsole.jsx). A selector on
// the pane switches between them, which is why the tracker is no longer a modal: the plan and the
// hive are two ways of looking at the same work, so they share a pane instead of covering it.
const HONEY_VIEW_KEY = 'zeehive.honey.view';
const HONEY_VIEWS = [{ id: 'hive', label: '⬢ honeycomb', title: 'the fleet: one hexagon per xell' },
                     ...WORK_VIEWS];
const HONEY_VIEW_IDS = HONEY_VIEWS.map((v) => v.id);

// Display only — the DB role is still 'webapp'. "App" is what the thing IS; "webapp" was naming
// its delivery mechanism, which is the least interesting fact about it.
const ROLE_LABEL = { db: 'DB', server: 'Server', webapp: 'App', other: 'Other' };
// One line, capped — for the short prose a zee writes for a human (a tend's reason, say), which is
// shown inline on a chip that has no room to wrap. The FULL text always rides the element's title.
const clip = (s, n = 60) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const capitalise = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
// How long a state has been true, coarsely. DAYS are the point of this one rather than a nicety:
// it renders the age of an env-reconcile alert, and that state survives reboots — "1d ago" and
// "4m ago" are the difference between a blip and something the fleet has been living with. Empty
// string for no timestamp, so a caller can concatenate it without guarding twice.
const fmtAgo = (ts) => {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

// FLEET BURN formatters. Compact token counts (1.2M, 890K, 4.2k → keep it short on a card) and a
// dollar figure that keeps cents but never a distracting tail of zeros. These render fleet-OWN
// consumption. Per-provider breakdown and "current" rate-limit % come from the gateway ledger
// (getFleetBurn.by_provider / .current) — not Admin /usage, which needs keys the fleet does not hold.
const fmtTok = (n) => {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(v >= 1e10 ? 0 : 1).replace(/\.0$/, '') + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
  return String(Math.round(v));
};
const fmtUsd = (n) => {
  const v = Number(n || 0);
  return '$' + (v >= 100 ? v.toFixed(0) : v.toFixed(2));
};

// Tooltip for the whole fleet-burn chip: total + spend per provider. Limits (remaining %) live
// on a SEPARATE chip — this one is spend only, so a human never confuses the two questions.
function fleetBurnTitle(burn) {
  if (!burn?.fleet) return '';
  const lines = [
    `Every run across this project consumed ${Number(burn.fleet.tokens).toLocaleString()} tokens `
      + `for ${fmtUsd(burn.fleet.cost)}, over ${burn.fleet.zees} zee run(s).`,
  ];
  for (const p of burn.by_provider || []) {
    lines.push(`${p.provider}: ${Number(p.tokens).toLocaleString()} tok · ${fmtUsd(p.cost)}`
      + ` over ${p.requests} gateway call(s)`);
  }
  lines.push('Fleet-own spend only. Remaining provider quotas live on the "limits" chip.');
  return lines.join('\n');
}

// Tooltip for one provider's SPEND segment of the burn chip.
function providerBurnTitle(p) {
  return `${p.provider}: ${Number(p.tokens).toLocaleString()} tokens · ${fmtUsd(p.cost)}`
    + ` · ${p.requests} gateway call(s)\n`
    + `input ${fmtTok(p.input)} · output ${fmtTok(p.output)}`
    + ` · cache R ${fmtTok(p.cache_read)} · W ${fmtTok(p.cache_write)}`;
}



// Portrait when the viewport is taller than it is wide. Re-measured on resize so the timeline
// re-orients live when the window is reshaped.
function useOrientation() {
  const [o, setO] = useState(() =>
    (typeof window !== 'undefined' && window.innerHeight > window.innerWidth) ? 'portrait' : 'landscape');
  useEffect(() => {
    const on = () => setO(window.innerHeight > window.innerWidth ? 'portrait' : 'landscape');
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return o;
}

// The honeycomb's xell list, streamed in lazily as NDJSON so hexagons appear as their data arrives
// rather than after the whole fleet resolves. Returns [xells, restream, syncXells]:
//   `restream`  re-runs the NDJSON stream (once per project selection — the full-resolve pass).
//   `syncXells` ADOPTS an already-decorated fleet.xells array into the map without a re-stream.
//                Called from snapshot delivery so a live change (which brings the whole fleet read
//                model with it) updates the honeycomb with zero extra /fleet/xells-stream HTTP
//                requests — the "spamming the fleet stream per event" this refactor stops.
// Each pass upserts by id while it streams — existing hexes never flicker — then prunes ids the
// pass didn't see.
//
// The store is PER PROJECT (hive/xellCache.js), and that is the whole reason a project switch no
// longer tears the comb down. ONE shared map has to be emptied on every switch — every hexagon
// removed and then recreated off the wire, so coming BACK to a project you were looking at a moment
// ago rebuilds it from nothing. Keyed by project, a switch is a LOOKUP: that project's hexes are
// already in hand and paint in the same frame, and the stream that follows reconciles them in
// place. Cross-project bleed is then structurally impossible rather than guarded against — a stream
// or snapshot from the project you just left files its rows under that project and doesn't repaint.
function useStreamedXells(projectId) {
  const cacheRef = useRef(null);
  if (!cacheRef.current) cacheRef.current = createXellCache();
  const cache = cacheRef.current;
  const key = projectId || '';           // the default project: no id until the fleet resolves it
  const [xells, setXells] = useState(() => cache.list(projectId));
  // Swap to the new project's rows DURING render (React's documented reset-on-prop-change): the very
  // frame that first sees the new projectId already draws that project's hexes — no blank frame to
  // rebuild out of, and no frame of the previous project's.
  const [prevKey, setPrevKey] = useState(key);
  if (key !== prevKey) {
    setPrevKey(key);
    setXells(cache.list(projectId));
  }
  // The current selection, written during render, so an in-flight stream or a late snapshot can ask
  // whether it is what the screen is showing. It never DROPS that data — it is filed under its own
  // project either way, which is what makes switching back instant — it only decides what paints.
  const keyRef = useRef(key);
  keyRef.current = key;
  const acRef = useRef(new Map());       // project selection → its in-flight stream's controller
  const runStream = useCallback(async () => {
    const pid = projectId;
    const k = pid || '';
    acRef.current.get(k)?.abort();       // one stream per project at a time; the others keep going
    const ac = new AbortController();
    acRef.current.set(k, ac);
    const seen = new Set();
    const paint = () => { if (keyRef.current === k) setXells(cache.list(pid)); };
    try {
      await streamFleetXells(pid, {
        signal: ac.signal,
        onXell: (x) => {
          if (ac.signal.aborted) return;
          seen.add(x.id);
          cache.upsert(pid, x);          // upsert by id — a hexagon already drawn is UPDATED
          paint();
        },
      });
      if (ac.signal.aborted) return;
      cache.prune(pid, seen);            // …and only now drop what this pass never saw
      paint();
    } catch (e) { /* aborted or transient — keep the last good set */ }
    finally { if (acRef.current.get(k) === ac) acRef.current.delete(k); }
  }, [projectId, cache]);

  // Adopt a whole decorated xells array (from a fleet snapshot) as that project's set. `pid` is the
  // SELECTION the snapshot was fetched under (callers know it, and it is the same key the stream
  // used — which is why it is the selection and not the resolved default-project id). A snapshot
  // that lands after a switch still updates its own project's rows; it just doesn't repaint.
  const syncXells = useCallback((rows, pid) => {
    if (!Array.isArray(rows)) return;
    const p = pid === undefined ? projectId : pid;
    cache.adopt(p, rows);
    if (keyRef.current === (p || '')) setXells(cache.list(p));
  }, [projectId, cache]);

  // A selection change re-streams that project — a REFRESH of its rows, not a rebuild of the grid.
  useEffect(() => {
    runStream();
    return () => { for (const ac of acRef.current.values()) ac.abort(); acRef.current.clear(); };
  }, [runStream]);

  return [xells, runStream, syncXells];
}

export default function App() {
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [fleet, setFleet] = useState(null);
  const [timeline, setTimeline] = useState(null);
  const [conn, setConn] = useState('connecting');
  const [version, setVersion] = useState(0);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [diffs, setDiffs] = useState({});
  const [dismissed, setDismissed] = useState({});
  const [logs, setLogs] = useState([]);
  // { key, n } — the status line's mesh chip was clicked: open and scroll to THAT machine's Mesh
  // panel. The nonce (n) rises on every click so a second click re-lands, and it is threaded
  // through MachineMatrix → MachineHead → MeshPanel (a plain boolean would only work once).
  const [meshFocus, setMeshFocus] = useState(null);
  const [shipLogs, setShipLogs] = useState({});   // ship id → live build lines (this sitting only)
  const [showTerm, setShowTerm] = useState(false);
  // Queenzee↔xell activity events from the SSE stream — the honeycomb's animated lines. Each new
  // event is drained by <HiveCanvas> and becomes a short-lived arrow; the buffer stays tiny.
  const [qzActivity, setQzActivity] = useState([]);
  const qzSeq = useRef(0);
  // false | {} — the single "+" prompt composer. No harness is pinned on open: on a router-gated
  // fleet the router picks the persona; on a fleet with no router feature the human chooses it
  // inside the composer (Dispatch.jsx). (Object rather than `true` so a future pin can ride along
  // without flipping the truthy check.)
  const [showDispatch, setShowDispatch] = useState(false);
  const [showManagerMint, setShowManagerMint] = useState(false); // the Dispatch manager-variant, from the + hexagon
  // WHICH VIEW the honeycomb pane is drawing: the hive itself, or one of the work tracker's views
  // (tickets · reflections · board · timeline). The tracker used to be a full-screen modal you left
  // the fleet view to visit; it is a VIEW OF THE SAME PANE now, picked with the selector drawn on
  // it, so the plan and the hive are two ways of looking at one thing rather than two places.
  // Persisted, because "which view I work in" is a preference, not a per-visit decision.
  const [honeyView, setHoneyView] = useState(() => {
    try { const v = localStorage.getItem(HONEY_VIEW_KEY); return HONEY_VIEW_IDS.includes(v) ? v : 'hive'; }
    catch { return 'hive'; }
  });
  useEffect(() => { try { localStorage.setItem(HONEY_VIEW_KEY, honeyView); } catch { /* private mode */ } }, [honeyView]);
  // ── a NESTED project being onboarded from the + hexagon (project inside this project's tree) ──
  // { parent_id, parent_name, parent_repo_root } — the CreateForm confines its folder picker to the
  // parent's repo_root and forces the git-behavior choice. null = the plain "+ add provider" setup.
  const [nestedProject, setNestedProject] = useState(null);
  // true when the + hexagon's project option opened the setup — ALWAYS create mode (a NEW project).
  // The "+ add provider" button keeps the legacy behaviour: edit the selected project if one exists,
  // create when there is none. The + menu asks for a NEW project either way.
  const [setupCreate, setSetupCreate] = useState(false);
  // ── the honeycomb's WORK-NODE hierarchy (hive levels) ─────────────────────────
  // 'projects' = the TOP level: every hexagon is a project (its root work_node) — what the console
  // opens on. 'nodes' = inside a project: the level named by nodePath (empty = the project root's
  // children), where a child work_node is a hexagon — the assigned xell when it has one, a vacant
  // dashed seat when it does not — and drilling into a node makes IT the context every new prompt
  // is cut under (parent_work_item on the dispatch).
  // The URL IS this pair (route.js): `/` = the projects level, `/<project>/<child>/…` = 'nodes' at
  // that depth. So both are seeded FROM the address on first paint — a refresh or a shared link
  // restores the level you were on, which a `?project=` URL could never say.
  const initialUrl = useRef(parsePath(typeof window === 'undefined' ? '/' : window.location.pathname));
  const [hiveMode, setHiveMode] = useState(initialUrl.current.project ? 'nodes' : 'projects');
  const [nodePath, setNodePath] = useState([]);      // [{id,title}] from the project root downward
  // Node segments from the address, held until the plan they name has actually loaded. The URL is
  // read on the first frame; `workItems` arrives an HTTP round-trip later, and only then can a slug
  // become a node. Also re-armed by popstate (Back/Forward) and by a project switch.
  const pendingNodes = useRef(initialUrl.current.nodes);
  const [workItems, setWorkItems] = useState([]);    // the selected project's plan (flat, from /work-items)
  // Bumped every time the plan is LOADED, including when it comes back empty. The URL resolution
  // below waits on this rather than on `workItems.length`: a project with no work items would
  // otherwise leave the address's segments pending forever, and the URL never normalised.
  const [workRev, setWorkRev] = useState(0);
  const [showDelivery, setShowDelivery] = useState(false); // DELIVERY TELEMETRY (cycle time, waste, gate waits)
  const [providers, setProviders] = useState([]);  // provider-token read model (masked) for the buttons
  const [showSetup, setShowSetup] = useState(false); // Project setup opened from "add provider"
  const [showConsoleSettings, setShowConsoleSettings] = useState(false); // ⚙ browser-local prefs (term engine)
  const [toasts, setToasts] = useState([]);        // async-dispatch progress notifications

  const [githubAccessState, setGithubAccessState] = useState(null); // {can_push, can_pr, default_branch, reason}
  const [githubOut, setGithubOut] = useState(null); // last push/PR outcome {kind, busy, pushed, opened, url, reason}
  const [menu, setMenu] = useState(null); // container context menu {x,y,c}
  const [loadBackupFor, setLoadBackupFor] = useState(null); // db container to restore a backup INTO
  const [shellFor, setShellFor] = useState(null); // container to open a docker-exec shell into

  // ── honeycomb shell ──────────────────────────────────────────────────────────
  const orientation = useOrientation();          // 'portrait' | 'landscape'
  const [honeySide, setHoneySide] = useState('a'); // which half is the honeycomb (flip swaps it)
  // whether the HARNESS hexagons are shown (default ON). Flipped OFF, the harness badges hide and the
  // connector wires trace straight from each git-graph commit dot to its xell — no harness cell to route
  // through. A view preference only: it changes nothing about the fleet or the payload.
  const [showHarness, setShowHarness] = useState(true);
  // honey pane's fraction of the two OUTER panes' combined size — the grip in the graph pane slides
  // this to move the centre divider (null → the CSS 3:2 default). Persisted per orientation.
  const [split, setSplit] = useState(null);
  useEffect(() => { setSplit(readSplit(orientation)); }, [orientation]);
  const [expandedId, setExpandedId] = useState(null); // the xell blown into a flower + action drawer
  // XELL SEARCH (hive/search.js): the 🔍 chip in the crumb strip, hotkey `/` or Ctrl/⌘+K. While a
  // query is set the honeycomb draws every matching xell of the project instead of one level.
  const [xellSearchOpen, setXellSearchOpen] = useState(false);
  const [xellQuery, setXellQuery] = useState('');
  const xellSearchRef = useRef(null);
  // XELLS ONLY: the honeycomb drops its levels and vacant seats and draws just the xells ASSIGNED to
  // an open work card, from every level. A view preference, remembered per browser.
  const [xellsOnly, setXellsOnly] = useState(() => {
    try { return localStorage.getItem('zeehive.hive.xellsOnly') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('zeehive.hive.xellsOnly', xellsOnly ? '1' : '0'); } catch { /* private mode */ }
  }, [xellsOnly]);
  const [termXell, setTermXell] = useState(null);  // cxell-zee terminal modal, opened from the flower
  const [msgXell, setMsgXell] = useState(null);    // message-composer modal, opened from the flower's 📨 button
  const [envXell, setEnvXell] = useState(null);    // environment panel (ticket #20) — see/pin/clear what a xell resolves to
  const [dbXell, setDbXell] = useState(null);      // dev-database panel — what it is bound to, and the re-bind after a loss
  const [directivesXell, setDirectivesXell] = useState(null); // manager-directives panel, opened from the flower's 🧭 button
  const [obsXell, setObsXell] = useState(null); // observability panel, opened from the flower's ◉ button (per-turn ledger)
  // ♻ swap composer, opened from the flower's BRANCH petal: replace the ZEE working this xell and
  // keep the xell (same branch, commits, containers, database, card). It carries the xell's diff so the
  // composer can warn about uncommitted work — the collect saves COMMITS, and only commits.
  const [swapXell, setSwapXell] = useState(null);
  const [termChoice, setTermChoice] = useState(null);  // ⌨ clicked → pick in-house vs deep-linked
  const [streamedXells, restreamXells, syncXells] = useStreamedXells(projectId);
  // hex screen positions published by HiveCanvas each draw. GraphPane + Connectors subscribe to a
  // per-frame "geometry changed" fire so a pan/zoom re-tracks the graph and re-routes the wires
  // WITHOUT re-rendering the whole app.
  const hexPosRef = useRef({});
  const harnessPosRef = useRef({});   // harness grid-cell centres (published by HiveCanvas, read by Connectors)
  const geomListeners = useRef(new Set());
  const subscribeGeom = useCallback((fn) => {
    geomListeners.current.add(fn);
    return () => geomListeners.current.delete(fn);
  }, []);
  const fireGeom = useCallback(() => {
    geomListeners.current.forEach((fn) => { try { fn(); } catch { /* listener detached mid-fire */ } });
  }, []);
  // shared hover: hovering a hex or a commit dot highlights the hex, its wire, and its dot together.
  // `harness` is the third focus target — hovering a harness badge lights up every xell that wears
  // it (and its through-traces), the mirror of a xell hover lighting up the harness it wears.
  // A ref + subscription (not state) so a hover doesn't re-render the whole app.
  const hoverRef = useRef({ id: null, commit: null, harness: null });
  const hoverListeners = useRef(new Set());
  const setHover = useCallback((h) => {
    const n = { id: h.id ?? null, commit: h.commit ?? null, harness: h.harness ?? null };
    const c = hoverRef.current;
    if (c.id === n.id && c.commit === n.commit && c.harness === n.harness) return;
    hoverRef.current = n;
    hoverListeners.current.forEach((fn) => { try { fn(); } catch { /* detached */ } });
  }, []);
  const subscribeHover = useCallback((fn) => {
    hoverListeners.current.add(fn);
    return () => hoverListeners.current.delete(fn);
  }, []);

  // open the container context menu at the cursor — passed down to each xell's ContainerChips.
  // onMenu stops propagation so opening one doesn't trip the document closer below.
  const openMenu = useCallback((e, c) => { e.preventDefault(); e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, c }); }, []);
  // The QUEENZEE node's terminal: a docker-exec shell into the queenzee's own server container
  // (tier 'prod', the row the terminal bridge resolves process roles into). Same ContainerTerminal
  // the inventory chips open, so the auth/gating is exactly the existing human-console door —
  // and the same tmux attach-or-create session retention (close the modal, reopen, still there).
  //
  // The node needs to SHOW a "no terminal" state BEFORE the click, not silently no-op after it,
  // so the terminal's availability is resolved here (into qzTerminal) and passed to HiveCanvas.
  // Three states:
  //   'ready'  — a prod server container is shellable (health 'up' for a real container): the
  //              node is live, clicking opens the shell.
  //   'down'   — a prod server container EXISTS but is not shellable. That is a REAL fault in the
  //              container-shell path (the bridge will refuse with "not running"), so the node
  //              says "server down" and the click still opens the shell to surface the bridge error
  //              rather than painting a "no terminal" badge over a genuine breakage.
  //   'none'   — no prod server container at all: the node is explicitly disabled ("no terminal"),
  //              and the click does nothing because there is nothing to shell into.
  const qzTerminal = useMemo(() => {
    const servers = fleet?.containers?.server || [];
    const ready = servers.find((c) => c.tier === 'prod' && c.shellable);
    if (ready) return { status: 'ready', container: ready };
    const present = servers.find((c) => c.tier === 'prod');
    if (present) return { status: 'down', container: present };
    return { status: 'none', container: null };
  }, [fleet]);
  const openQueenzeeTerminal = useCallback(() => {
    const c = qzTerminal.container;
    if (c) setShellFor(c);
  }, [qzTerminal]);
  // Close on any outside interaction — NO full-screen scrim (that could block the whole UI).
  // Effect is keyed on `menu`, so listeners attach only while a menu is open and after the
  // opening event has finished (so it can't immediately close itself).
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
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
  }, [menu]);
  const layoutRef = useRef(null);

  // Always-current selected project, so async fetches from a *previous* selection can be
  // dropped instead of clobbering the newly-selected project's data (fixes the switch race).
  // Written during render (not in an effect) so an in-flight fetch that resolves in the render→
  // effect window already sees the NEW selection — the effect-updated ref let the old project's
  // LAST update stream land one frame late and repaint the previous project's remnants.
  const projectIdRef = useRef(null);
  projectIdRef.current = projectId;
  // Debounce handle for streamChange — one pending re-read at a time, cleared when the next event
  // (or an explicit refresh) supersedes it. Lives in a ref so the debounce survives re-renders.
  const refreshTimer = useRef(null);
  // The IN-FLIGHT fleet fetch streamChange started ({ pid, promise }), plus whether another change
  // arrived while it flew. The debounce alone was not enough: the queenzee loops broadcast every
  // 4-30 s while a production snapshot took ~30 s, so every debounce window fired a NEW /api/fleet
  // request into a queue that never drained (~108 requests per 10 min, 19 browser-aborted). While
  // one fetch is in flight for the current project, later changes only mark fleetRefetchAgain and
  // ONE follow-up runs when it settles — the follow-up reads the freshest state, so no change is
  // lost. Refs, not state: this is plumbing, and a re-render must not reset it.
  const fleetFetch = useRef(null);
  const fleetRefetchAgain = useRef(false);
  // Which AI provider ACCOUNTS this project can dispatch on. Decides whether the single "+ prompt"
  // button is pressable (or the honest "add provider" fallback) — visibility IS the token store.
  // NB: read the fallback id off `fleet` (state), NOT the `project` const destructured from it
  // further down — referencing that in this deps array is a temporal-dead-zone crash that
  // white-screened the whole console on first render (found 2026-07-21).
  useEffect(() => {
    const pid = projectId || fleet?.project?.id;
    if (!pid) return;
    getProviderTokens(pid).then((t) => setProviders(Array.isArray(t) ? t : [])).catch(() => setProviders([]));
  }, [projectId, fleet?.project?.id, showSetup, showDispatch]);
  // GitHub access check: does the stored token let us push / open PRs to the remote?
  // Re-fetches when the project or the setup modal closes (the operator may have added a token there).
  useEffect(() => {
    const pid = projectId || fleet?.project?.id;
    if (!pid) { setGithubAccessState(null); return; }
    let live = true;
    githubAccess(pid).then((a) => { if (live) setGithubAccessState(a); })
      .catch(() => { if (live) setGithubAccessState(null); });
    return () => { live = false; };
  }, [projectId, fleet?.project?.id, showSetup]);
  // Latest project list, read from callbacks with stable identities (e.g. selectProject) so they
  // can resolve an id → project row for the URL without re-binding on every list change.
  const projectsRef = useRef([]);
  useEffect(() => { projectsRef.current = projects; }, [projects]);
  // …and the plan, for the same reason: Back/Forward must resolve the address's node segments
  // against the CURRENT plan from inside a listener that is not re-bound on every refetch.
  const workItemsRef = useRef([]);
  useEffect(() => { workItemsRef.current = workItems; }, [workItems]);
  // A CLICKED XELL NAME on a land/ship/seed card (XellLink.jsx) → focus that xell on the honeycomb.
  // Listened for ONCE here; the handler needs the plan levels computed below the loading guard, so
  // it is re-pointed every render through this ref rather than being a hook down there.
  const focusXellRef = useRef(null);
  useEffect(() => {
    const on = (e) => focusXellRef.current?.(e.detail || {});
    window.addEventListener(FOCUS_XELL_EVENT, on);
    return () => window.removeEventListener(FOCUS_XELL_EVENT, on);
  }, []);
  const applyFleet = useCallback((f) => {
    if (f && (!projectIdRef.current || f.project?.id === projectIdRef.current)) setFleet(f);
  }, []);

  const loadProjects = useCallback(async () => {
    const ps = await getProjects();
    setProjects(ps);
    return ps;
  }, []);

  // THE MEDIC BAY's list (stage 4). Fleet-wide, not project-scoped: a medic attends whatever pair
  // is broken, and the Bay is the one surface medics have (they are not xells, so the honeycomb
  // never shows them). medicRev bumps on every medic stream event so the Bay's OPEN panel re-reads
  // its ledger/transcript while a background turn runs.
  const [medics, setMedics] = useState([]);
  const [medicRev, setMedicRev] = useState(0);
  const loadMedics = useCallback(async () => {
    try {
      const m = await listMedics();
      setMedics(Array.isArray(m) ? m : []);
      setMedicRev((n) => n + 1);
    } catch { /* keep last */ }
  }, []);

  // The selected project's PLAN — the flat work-item list the honeycomb's node levels are computed
  // from. `pid` is explicit because the default project's id is only known from the fleet snapshot.
  const loadWorkItemsFor = useCallback(async (pid) => {
    if (!pid) return;
    try {
      const items = await listWorkItems(pid);
      // stale-guard, same rule as loadAll: never paint the previous project's plan
      if (!projectIdRef.current || projectIdRef.current === pid) {
        setWorkItems(Array.isArray(items) ? items : []);
        setWorkRev((n) => n + 1);   // the plan LOADED — even if it came back empty (see workRev)
      }
    } catch { /* keep last */ }
  }, []);

  // Load EVERYTHING for the selected project: the fleet snapshot, the git graph and the diffs.
  // This is the full-resolve path — a project switch, or a landing/ship (which moves main, so the
  // graph and diffs all change at once). Live churn routes through the cheaper streamChange below,
  // which re-reads only the read models that event type can have changed.
  const loadAll = useCallback(async () => {
    const pid = projectId;
    try {
      const [f, t, d] = await Promise.all([getFleet(pid), getTimeline(pid), getDiffs(pid)]);
      // STALE-GUARD: the selected project can change while this fetch is in flight (a switch, or the
      // previous project's LAST stream event). Drop the WHOLE batch — applying it would repaint the
      // previous project's timeline/diffs AND re-stream its xells into the honeycomb (the lingering
      // remnants across a switch).
      if (projectIdRef.current !== pid) return;
      applyFleet(f);
      if (t) setTimeline(t);
      if (d) setDiffs(d);
      syncXells(f?.xells || [], pid);   // adopt the snapshot's decorated xells — no extra NDJSON stream
      loadProjects();               // keep the switcher's xell counts fresh
      loadWorkItemsFor(pid || f?.project?.id);   // …and the plan the honeycomb's node levels read
      loadMedics();                 // the Medic Bay (fleet-wide — a full resolve refreshes it too)
      setVersion((v) => v + 1);
    } catch { /* keep last */ }
  }, [projectId, loadProjects, applyFleet, syncXells, loadWorkItemsFor, loadMedics]);

  // An EXPLICIT re-read (the caller just acted — dispatch, build, pause, a gate decision…): full.
  const refresh = useCallback(async () => {
    await loadAll();
  }, [loadAll]);

  // A LIVE stream event, debounced and type-scoped: this is the "stop spamming timeline, diffs and
  // fleet API requests" path. Most events (a zee's status, a container health flap) can only move
  // the FLEET snapshot, so they re-read fleet alone. A `land`/`ship`/`project` event moved main or
  // production, so those re-read the git graph and diffs too. Bursts of same-type events collapse
  // into one re-read, and a burst that overlaps an explicit refresh skips the stale one entirely.
  // ONE fleet fetch at a time for streamChange: if one is already in flight for this project,
  // record that another change arrived and let the settle-handler run a single follow-up instead
  // of stacking a new request per debounce window (the /api/fleet re-fetch storm). The follow-up
  // re-reads the freshest snapshot, so a change that landed mid-flight is never lost — it is
  // simply answered by the NEXT read instead of its own.
  const fetchFleetCoalesced = useCallback((pid) => {
    if (fleetFetch.current && fleetFetch.current.pid === pid) {
      fleetRefetchAgain.current = true;
      return fleetFetch.current.promise;
    }
    const promise = getFleet(pid).then((fl) => {
      if (projectIdRef.current !== pid) return;
      applyFleet(fl);
      syncXells(fl?.xells || [], pid);
    }).finally(() => {
      if (fleetFetch.current?.promise === promise) fleetFetch.current = null;
      if (fleetRefetchAgain.current) {
        fleetRefetchAgain.current = false;
        // same stale-guard as everywhere: a switch mid-flight drops the follow-up too
        if (projectIdRef.current === pid) fetchFleetCoalesced(pid).catch(() => {});
      }
    });
    fleetFetch.current = { pid, promise };
    return promise;
  }, [applyFleet, syncXells]);

  const streamChange = useCallback((type) => {
    const pid = projectIdRef.current;
    if (!pid) return;
    clearTimeout(refreshTimer.current);
    const git = GIT_TYPES.includes(type);
    const work = () => {
      if (pid !== projectIdRef.current) return;   // project switched while debouncing — drop it
      // The honeycomb renders from streamedXells (not fleet.xells), so the fresh snapshot must
      // ALSO adopt its xells into the honeycomb — the same sync onSnapshot does — or the hexagons
      // would go stale the moment a live event lands.
      const f = fetchFleetCoalesced(pid);
      if (git) {
        getTimeline(pid).then((t) => { if (projectIdRef.current === pid && t) { setTimeline(t); setVersion((v) => v + 1); } });
        getDiffs(pid).then((d) => { if (projectIdRef.current === pid && d) setDiffs(d); });
      }
      if (type === 'work') loadWorkItemsFor(pid);   // a plan change moves the honeycomb's node levels
      if (type === 'medic' || type === 'medic-action') loadMedics();   // the Bay's list + open panel
      f.catch(() => {});
      loadProjects();
    };
    refreshTimer.current = setTimeout(work, git ? 120 : 400);
  }, [fetchFleetCoalesced, loadProjects, loadWorkItemsFor, loadMedics]);

  // ── toast plumbing ───────────────────────────────────────────────────────────
  const dismissToast = useCallback((id) => setToasts((ts) => ts.filter((t) => t.id !== id)), []);
  // Upsert: create or update a toast by id. Used for progress where the same id emits
  // multiple events, and for one-shot notifications (dispatch, pause, etc.) whose ids
  // are always unique — so this single verb replaces the old "push then update" pattern.
  const upsertToast = useCallback((id, props) => {
    setToasts((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      if (idx >= 0) {
        const updated = [...ts];
        updated[idx] = { ...updated[idx], ...props };
        return updated;
      }
      return [...ts, { id, ...props }];
    });
  }, []);
  // Convenience for callers that pass { id, … } as one object (dispatch, pause, nudge, …).
  // Unpacks to upsertToast(id, rest) so the upsert pattern is shared.
  const pushToast = useCallback((t) => {
    if (t?.id) upsertToast(t.id, t);
  }, [upsertToast]);
  // Update-only for cases where the toast is guaranteed to already exist.
  const updateToast = useCallback((id, patch) =>
    setToasts((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t))), []);
  // Append a raw log line to a db-op panel card, creating a minimal running card if it does not
  // exist yet (a log event can race ahead of the first progress event). Capped so a chatty
  // pg_restore cannot eat the tab. Functional update, so bursts of lines never lose an append.
  const appendToastLine = useCallback((id, line) => {
    setToasts((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      if (idx < 0) {
        return [...ts, { id, kind: 'dbop', status: 'running', title: 'Database operation', body: 'working…', lines: [line] }];
      }
      const updated = [...ts];
      const cur = updated[idx];
      updated[idx] = { ...cur, lines: [...(cur.lines || []), line].slice(-400) };
      return updated;
    });
  }, []);

  // Live progress of db backup / restore / copy — maps SSE events to a WIDE persistent panel card
  // (kind 'dbop') in the notification stack, not a one-line toast. The card id is
  // `dbop-<op>-<id>` so all events for the same operation converge on one card. A running card
  // stays until it finishes; a finished/failed one lingers with its full log and a ✕ (and
  // auto-dismisses, so a settled job does not stack up forever).
  const onDbOpProgress = useCallback((p) => {
    if (!p?.op || !p?.id) return;
    const tid = `dbop-${p.op}-${p.id}`;
    if (p.status === 'finished') {
      upsertToast(tid, { kind: 'dbop', status: 'finished', title: `${capitalise(p.op)} complete`, body: p.msg, pct: 100, onRetry: null });
      setTimeout(() => dismissToast(tid), 15000);
    } else if (p.status === 'failed' || p.status === 'cancelled') {
      const label = p.status === 'cancelled' ? 'cancelled' : 'failed';
      upsertToast(tid, { kind: 'dbop', status: p.status, title: `${capitalise(p.op)} ${label}`, body: p.error || p.msg, pct: 0, onRetry: null });
      setTimeout(() => dismissToast(tid), 30000);
    } else {
      // running — upsert the card with the current phase + progress
      const title = p.label
        ? `${capitalise(p.op)} — ${p.label}`
        : `${capitalise(p.op)} in progress`;
      upsertToast(tid, { kind: 'dbop', status: 'running', title, body: p.msg, pct: p.pct ?? 0, onRetry: null });
    }
  }, [upsertToast, dismissToast]);

  // Raw output lines of the same operations — the actual pg_dump / pg_restore / docker log,
  // appended to the operation's toast so it reads like a build log (the ship card's live feed).
  const onDbOpLog = useCallback((p) => {
    if (!p?.op || !p?.id || p.line == null) return;
    appendToastLine(`dbop-${p.op}-${p.id}`, p.line);
  }, [appendToastLine]);

  // Fire-and-forget dispatch. The composer hands us the whole payload and closes IMMEDIATELY; the
  // slow bits (uploading pasted attachments, renaming the worktree, spawning + awaiting the zee)
  // run here and report through a toast. A failure keeps the payload in a Retry closure, so "no
  // ready xell available" et al. never lose the composed prompt even though the modal is already gone.
  const runDispatch = useCallback(async (payload) => {
    const id = `disp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nAtt = payload.images?.length || 0;   // `images` is the wire field's legacy name — any file
    // THE ROUTER PAYLOADS (139) ride the same fire-and-forget toast machinery: the composer closed
    // already, so progress/failure/Retry live here whichever door the payload goes through.
    //   via_router      → hand the RAW prompt to the live router (POST /api/router/route)
    //   deploy_router   → deploy the router zee (no prompt — provider/model only)
    //   redeploy_router → same xell, new zee (the "swap it with a better model" button)
    const routerVerb = payload.via_router ? 'route' : payload.deploy_router ? 'deploy'
      : payload.redeploy_router ? 'redeploy' : null;
    pushToast({ id, kind: 'progress',
      title: routerVerb === 'route' ? 'Routing your prompt…'
        : routerVerb ? `${routerVerb === 'redeploy' ? 'Redeploying' : 'Deploying'} the router…`
        : 'Dispatching a zee…',
      body: routerVerb === 'route'
        ? 'Handing the raw prompt to the router zee — it recomposes and dispatches.'
        : routerVerb ? 'Claiming a xell and spawning the router (prod read-only, no land/ship)…'
        : nAtt
        ? `Uploading ${nAtt} attachment${nAtt === 1 ? '' : 's'}, claiming a xell and spawning…`
        : 'Claiming a ready xell and spawning…' });
    // YIELD before the network call. dispatchTask() runs synchronously up to its first await —
    // JSON.stringify()-ing a multi-MB base64 screenshot blocks the main thread for that whole
    // serialization. If we call it inside the same click-handler tick, that blocking happens
    // BEFORE React commits the modal-close + toast, so the window appears to freeze exactly as
    // before. Two rAFs guarantee the browser has painted the closed modal and the progress toast
    // first; the heavy serialization then runs with the UI already updated.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      const r = routerVerb === 'route' ? await routePrompt(payload)
        : routerVerb === 'deploy' ? await deployRouter(payload)
        : routerVerb === 'redeploy' ? await redeployRouter(payload)
        : await dispatchTask(payload);
      updateToast(id, { kind: 'success', onRetry: null,
        title: routerVerb === 'route' ? 'Prompt routed' : routerVerb ? 'Router deployed' : 'Zee dispatched',
        body: routerVerb === 'route'
          ? `Handed to the router${r?.router?.slug ? ` in ${r.router.slug}` : ''}${r?.delivered === false ? ' — stored; it reads it on its next turn' : ' — it recomposes and dispatches'}.`
          : r?.slug ? `Running in ${r.slug}.` : 'The zee is on it.' });
      refresh();
      setTimeout(() => dismissToast(id), 7000);
    } catch (e) {
      updateToast(id, { kind: 'error', body: e?.message || String(e),
        title: routerVerb === 'route' ? 'Routing failed' : routerVerb ? 'Router deploy failed' : 'Dispatch failed',
        onRetry: () => { dismissToast(id); runDispatch(payload); } });
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  // Fire a prod backup from a db chip's "Back up now" menu item. Same async job as the backups
  // panel's button (POST /backups/run) — the server creates the running row and broadcasts
  // db-op-progress / db-op-log, which drive the LIVE panel card in the notification stack. No
  // "Starting…" toast here: the panel IS the progress. A refusal (already running, prod busy)
  // still surfaces as an error toast.
  const runBackupNow = useCallback(async (c) => {
    const id = `bk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      await runBackup(projectId || fleet?.project?.id);
      refresh();
    } catch (e) {
      pushToast({ id, kind: 'error', title: 'Backup not started',
        body: e?.error || e?.message || String(e) });
      setTimeout(() => dismissToast(id), 10000);
    }
    // Reads `fleet?.project`, NOT the destructured `project` — and this is not a style choice.
    // `const { project } = fleet` happens far below, after the `if (!fleet) return` early return;
    // a dep array is evaluated on EVERY render, so naming `project` here touched it in its temporal
    // dead zone and threw "Cannot access 'project' before initialization" on the first render. The
    // whole console rendered blank (2026-07-22). Moving this hook below that destructure is not the
    // fix either — it sits after an early return, and hooks must run unconditionally. `fleet` is
    // state declared at the top of the component, so it is always safe to reference here.
  }, [pushToast, dismissToast, refresh, projectId, fleet]);

  // Dispatch the infra-medic from a blocker condition on the NEEDS-YOU BAR — the same seam as
  // ProjectSetup's conditions row (POST /project-conditions/:id/dispatch-medic), surfaced where a
  // blocked project first shows up. A project whose pool stopped filling (a PROVISION-INFRA card, a
  // hand-written blocker) often has NO waiting xell — the fill just stops — so before this the bar
  // was the one screen that stayed silent about the exact thing it exists to say.
  //
  // WHAT ANSWERS THE BUTTON MOVED, THE BUTTON DID NOT (docs/medic-meta-plane-plan.md §5/§6, DR-7):
  // a medic is no longer a zee in a xell. By default (project.medic_plane='meta') the queenzee
  // creates a MEDIC — an in-process loop on its own plane, with no xell, no cage and no land gate —
  // briefed with the card VERBATIM, which reads the whole meta-DB and writes THAT project's CONFIG
  // rows on a GRANT-scoped postgres role. It shows up in the ⛑ MEDIC BAY, never in the honeycomb.
  // The rollback knob value ('manager-zee') still spawns the superseded manager zee, and the
  // receipt says which one answered. Dispatch takes seconds, so fire-and-forget toasts like a
  // dispatch; the bar's row button disables itself while this runs and swallows the throw (the
  // error toast already told the human why).
  const handleDispatchMedic = useCallback(async (cond) => {
    const id = `medic-${cond?.id || '?'}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: '⛑ Dispatching the medic…',
      body: 'A meta-plane medic, briefed with this condition verbatim — no xell, no cage.' });
    try {
      const r = await dispatchMedic(cond?.id);
      updateToast(id, { kind: 'success', onRetry: null, title: '⛑ Medic attending',
        body: r?.plane === 'manager-zee'
          ? `manager zee running in ${r.slug || 'a xell'} (the rollback plane) — it reads the card and drives the config.`
          : 'attending in the ⛑ Medic Bay — watch its actions there; it writes config rows, not code.' });
      refresh();
      setTimeout(() => dismissToast(id), 9000);
      return r;
    } catch (e) {
      updateToast(id, { kind: 'error', onRetry: null, title: 'Medic dispatch refused',
        body: e?.message || String(e) });
      setTimeout(() => dismissToast(id), 12000);
      throw e;
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  // Dispatch a medic from a CALLED emergency (medic_call, 251): the medic is briefed FROM THE CALL —
  // the blocked zee's own words + the evidence stamped at call time — and the call is linked and
  // marked attended. Same progress-toast contract as the condition dispatch.
  const handleDispatchCall = useCallback(async (call) => {
    const id = `medic-call-${call?.call_id || '?'}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: '⛑ Dispatching the medic…',
      body: `A meta-plane medic, briefed from ${call?.slug || 'the call'}'s own words — no xell, no cage.` });
    try {
      const r = await dispatchMedicFromCall(call?.call_id);
      updateToast(id, { kind: 'success', onRetry: null, title: '⛑ Medic attending from the call',
        body: 'attending in the ⛑ Medic Bay — its answer goes back to the calling zee as a message.' });
      refresh();
      setTimeout(() => dismissToast(id), 9000);
      return r;
    } catch (e) {
      updateToast(id, { kind: 'error', onRetry: null, title: 'Medic dispatch refused',
        body: e?.message || String(e) });
      setTimeout(() => dismissToast(id), 12000);
      throw e;
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  // A HUMAN says NO to a CALLED emergency — dismiss = DECLINE. The note is REQUIRED (it is what the
  // calling zee receives — a blocked zee is waiting on the answer, so "seen it" is not enough); the
  // decline goes back to the zee as a message. Declined is final; a still-blocked zee raises fresh.
  const handleDismissMedicCall = useCallback(async (call) => {
    const note = await showPrompt(
      `Decline ${call?.slug || 'this zee'}'s ⛑ medic call?\n\n`
      + 'Dismissing a CALL declines it — the note below is sent back to the blocked zee as a '
      + 'message, so it learns it is not getting a medic and why. This is final (like a medic\'s '
      + 'own decline); a still-blocked zee raises a fresh call.',
      { title: 'Decline the medic call', okLabel: 'Decline call', placeholder: 'Why not a medic? (the zee receives this)' });
    if (!note || !String(note).trim()) {
      if (note !== null) showAlert('A note is required — it is what the calling zee receives.', { variant: 'error' });
      return;
    }
    const id = `medic-dismiss-call-${call?.call_id || '?'}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: 'Declining the medic call…', body: 'The blocked zee will be told why.' });
    try {
      await dismissMedicCall(call?.call_id, String(note).trim());
      updateToast(id, { kind: 'success', onRetry: null, title: '⛑ Medic call declined',
        body: `${call?.slug || 'The zee'} has been told why — the ⛑ bar clears if nothing else is waiting.` });
      refresh();
      setTimeout(() => dismissToast(id), 8000);
    } catch (e) {
      updateToast(id, { kind: 'error', onRetry: null, title: 'Decline refused',
        body: e?.message || String(e) });
      setTimeout(() => dismissToast(id), 12000);
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  // A HUMAN says NO to a ROWLESS suggestion — an INFRA emergency row (a blocked zee behind an infra
  // fault) or a CONDITION dispatch card. The dismissal is fingerprinted on the exact text shown, so
  // the same fault stops nagging but a different fault raises again by itself. Optional reason.
  const handleDismissMedicSuggestion = useCallback(async (kind, target, text, label) => {
    const shown = String(text || '').trim();
    const reason = await showPrompt(
      `Dismiss the ⛑ medic dispatch for ${label || (kind === 'xell' ? 'this xell' : 'this condition')}?\n\n`
      + 'The same fault stops nagging the ⛑ bar. A DIFFERENT fault on the same xell (or an edited '
      + 'condition body) raises again by itself. You can undo this from the muted "dismissed" line.',
      { title: 'Dismiss this medic suggestion', okLabel: 'Dismiss', placeholder: 'Why? (optional — e.g. "fixing by hand")' });
    if (reason === null) return;   // cancelled
    const id = `medic-dismiss-${kind}-${target || '?'}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: 'Dismissing…', body: 'This exact fault stops nagging.' });
    try {
      await dismissMedicSuggestion(kind, target, shown, String(reason).trim() || null);
      updateToast(id, { kind: 'success', onRetry: null, title: 'Dismissed',
        body: 'The ⛑ bar clears if nothing else is waiting — UNDO is on the muted line.' });
      refresh();
      setTimeout(() => dismissToast(id), 8000);
    } catch (e) {
      updateToast(id, { kind: 'error', onRetry: null, title: 'Dismiss refused',
        body: e?.message || String(e) });
      setTimeout(() => dismissToast(id), 12000);
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  const handleUndoMedicDismissal = useCallback(async (dismissal) => {
    const id = `medic-undo-${dismissal?.id || '?'}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: 'Undoing dismissal…', body: 'The emergency raises again at the next snapshot.' });
    try {
      await undoMedicDismissal(dismissal?.id);
      updateToast(id, { kind: 'success', onRetry: null, title: 'UNDONE',
        body: 'The dismissed fault raises again in the ⛑ panel.' });
      refresh();
      setTimeout(() => dismissToast(id), 8000);
    } catch (e) {
      updateToast(id, { kind: 'error', onRetry: null, title: 'Undo refused',
        body: e?.message || String(e) });
      setTimeout(() => dismissToast(id), 12000);
    }
  }, [pushToast, updateToast, dismissToast, refresh]);

  // ── GitHub outbound (push / open PR) ───────────────────────────────────────
  // Same flow as ProjectSetup's BasicsSection — confirm, call API, report the outcome.
  const doGitHubPush = useCallback(async () => {
    const pid = projectId || fleet?.project?.id;
    if (!pid || !githubAccessState?.can_push) return;
    if (!(await showConfirm(
      `Push local ${fleet?.project?.main_branch || 'main'} of ${fleet?.project?.name} to the GitHub remote?\n\n`
      + `${fleet?.project?.remote_url || ''}\n\nThis publishes your local history to the remote (fast-forward only — a `
      + `diverged remote is refused, never force-pushed).`
      // ruleset pre-flight: GitHub will refuse this by RULE (GH013) — say so before the click
      + (githubAccessState?.push_rule_block ? `\n\n⚠ ${githubAccessState.push_rule_block}.` : ''),
      { title: 'Push to remote?', okLabel: 'Push' }))) return;
    setGithubOut({ busy: true, kind: 'push' });
    try {
      const r = await pushProject(pid);
      setGithubOut({ ...r, kind: 'push' });
    } catch (e) { setGithubOut({ kind: 'push', reason: e.message }); }
  }, [projectId, fleet?.project?.id, fleet?.project?.main_branch, fleet?.project?.name, fleet?.project?.remote_url, githubAccessState]);

  // Pull is fetch + fast-forward ONLY from the GitHub remote.
  const doGitHubPull = useCallback(async () => {
    const pid = projectId || fleet?.project?.id;
    if (!pid) return;
    setGithubOut({ busy: true, kind: 'pull' });
    try {
      const r = await pullProject(pid);
      setGithubOut({ ...r, kind: 'pull' });
    } catch (e) { setGithubOut({ kind: 'pull', reason: e.message }); }
  }, [projectId, fleet?.project?.id]);

  // Commit the xource's dirty work in ONE step (stage tracked changes, then commit) — the "commit
  // locally" door, so a human can commit their work and then push. Needs a message; confirmed first.
  const doGitHubCommit = useCallback(async () => {
    const pid = projectId || fleet?.project?.id;
    if (!pid) return;
    const msg = await showPrompt(
      `Commit the xource's dirty work (staged + unstaged tracked changes) on ${fleet?.project?.main_branch || 'main'}?\n\n`
      + 'Untracked files and .claude/ worktrees are left alone. After this you can ↑ Push or ⇅ PR.\n\n'
      + 'Commit message:',
      { title: 'Commit local work', okLabel: 'Commit', placeholder: 'e.g. feat: describe your change' });
    if (msg == null) return;
    if (!String(msg).trim()) { setGithubOut({ kind: 'commit', reason: 'a commit message is required' }); return; }
    setGithubOut({ busy: true, kind: 'commit' });
    try {
      const r = await commitXourceDirty(pid, String(msg).trim());
      setGithubOut({ ...r, kind: 'commit' });
    } catch (e) { setGithubOut({ kind: 'commit', reason: e.message }); }
  }, [projectId, fleet?.project?.id, fleet?.project?.main_branch]);

  const doGitHubPR = useCallback(async (merge = false) => {
    const pid = projectId || fleet?.project?.id;
    if (!pid || !githubAccessState?.can_pr) return;
    const headBranch = await showPrompt(
      `${merge ? 'Open a pull request and MERGE it' : 'Open a pull request'} from local ${fleet?.project?.main_branch || 'main'}.\n\n`
      + `A side branch is pushed to the remote and a PR is opened against ${githubAccessState?.default_branch || 'the default branch'}`
      + `${merge ? ', then merged into it on GitHub' : ''}. `
      + `Name the head branch (leave as-is for a generated name):`,
      { title: merge ? 'Open a pull request and merge?' : 'Open a pull request?',
        defaultValue: `zeehive/${fleet?.project?.main_branch || 'main'}`, okLabel: merge ? 'Open & merge' : 'Open PR' });
    if (headBranch === null) return;
    setGithubOut({ busy: true, kind: 'pr', merge });
    try {
      const opts = { headBranch: headBranch.trim() || undefined, merge };
      let r = await pullRequestProject(pid, opts);
      // A rule that scans the COMMITS (push protection, file size, signatures…) is not fixed by a
      // clean tip — offer the squashed snapshot, which needs neither a secret-scanning bypass nor a
      // rewrite of main. Only for the rules it can actually help with (squashHelps).
      if (squashHelps(r)) {
        setGithubOut({ ...r, kind: 'pr', merge });
        if (await showConfirm(squashOffer(r, fleet?.project?.main_branch || 'main'),
          { title: 'Open the PR from a squashed snapshot?', okLabel: 'Open squashed PR' })) {
          setGithubOut({ busy: true, kind: 'pr', merge });
          r = await pullRequestProject(pid, { ...opts, squash: true });
        }
      }
      setGithubOut({ ...r, kind: 'pr', merge });
    } catch (e) { setGithubOut({ kind: 'pr', merge, reason: e.message }); }
  }, [projectId, fleet?.project?.id, fleet?.project?.main_branch, githubAccessState]);

  // once: global logs, and pick the active project (persisted → first)
  useEffect(() => {
    getLogs().then((ls) => setLogs(ls));
    loadProjects().then((ps) => {
      // The URL wins (a shared/refreshed link is explicit intent) — the PATH first, then the legacy
      // `?project=` an old bookmark may still carry — then the last-used project from localStorage,
      // and only then the first project we can see.
      const fromPath = findProject(ps, initialUrl.current.project);
      const fromUrl = fromPath || findProject(ps, legacyProjectParam(window.location.search));
      const stored = localStorage.getItem(PROJECT_KEY);
      const picked = fromUrl || ps.find((p) => p.id === stored) || ps[0] || null;
      setProjectId(picked?.id || null);
      // An address that named a project — including the legacy param — is a request to be INSIDE
      // it; a bare `/` is the projects level, and stays there whatever we resolved to load.
      if (fromUrl) setHiveMode('nodes');
      if (!fromPath) pendingNodes.current = [];   // a legacy link carries no node path
    });
  }, [loadProjects]);

  // ── the URL ⇄ the level, both ways ───────────────────────────────────────────
  // STATE → URL. One idempotent effect: whatever the console is showing, the address says it. The
  // first write REPLACES (normalising `?project=x`, a stale node segment, or `/` into the address
  // of what actually rendered — none of which a human navigated to), and every later change PUSHES,
  // so Back walks the levels you drilled through. That is new: the `?project=` era deliberately
  // never touched history, because walking back through a query param nobody could read was noise.
  const urlNormalised = useRef(false);
  useEffect(() => {
    if (!projects.length) return;                       // nothing resolved yet — don't write a guess
    const name = projects.find((p) => p.id === projectId)?.name || null;
    const want = formatPath({
      project: hiveMode === 'nodes' ? name : null,
      nodes: hiveMode === 'nodes' ? pathSegments(workItems, nodePath) : [],
    });
    // Unresolved segments are still in flight (the plan has not loaded) — leave the address alone
    // rather than truncating a deep link the moment it is opened.
    if (pendingNodes.current.length && hiveMode === 'nodes') return;
    // We have now computed the address of what is really on screen, so the normalising write is
    // SPENT — whether or not it had anything to write. Flagging it only on an actual write was a
    // bug the browser found: open a deep link, where the address ALREADY matches, and the first
    // real navigation would still replaceState — no history entry, and Back left the console.
    const first = !urlNormalised.current;
    urlNormalised.current = true;
    const here = window.location.pathname + window.location.search;
    if (here === want) return;
    try {
      if (first) window.history.replaceState(null, '', want);
      else window.history.pushState(null, '', want);
    } catch { /* history unavailable — non-fatal */ }
  }, [projects, projectId, hiveMode, nodePath, workItems]);

  // URL → STATE, for Back/Forward only.
  //   • back into ANOTHER project → arm the segments and let the pending-slug resolution below run
  //     when that project's plan lands (the same path the first paint takes);
  //   • back into another LEVEL of the project already loaded → resolve at once from the plan we are
  //     holding. Waiting for a reload that will never come is what would freeze the address here.
  useEffect(() => {
    const onPop = () => {
      const at = parsePath(window.location.pathname);
      const p = findProject(projectsRef.current, at.project);
      setHiveMode(at.project ? 'nodes' : 'projects');
      setExpandedId(null);
      if (p && p.id !== projectId) {
        pendingNodes.current = at.nodes;
        setNodePath([]);
        setProjectId(p.id);
        localStorage.setItem(PROJECT_KEY, p.id);
        setWorkItems([]);
        return;
      }
      pendingNodes.current = [];
      setNodePath(resolveNodes(workItemsRef.current, at.nodes).nodes);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [projectId]);

  // The plan has arrived — turn the address's slugs into the nodePath they name. A segment that no
  // longer resolves (the node was deleted, or renamed since the link was made) lands on the longest
  // valid prefix, and the effect above then rewrites the address to what is actually on screen.
  // Keyed on workRev, not on the array: a project whose plan comes back EMPTY must still clear the
  // pending segments, or the address would stay frozen on a level that does not exist.
  useEffect(() => {
    if (!workRev || !pendingNodes.current.length) return;
    const { nodes } = resolveNodes(workItemsRef.current, pendingNodes.current);
    pendingNodes.current = [];
    setNodePath(nodes);
  }, [workRev]);

  // (re)load the selected project's data + subscribe to its live stream. Re-runs when the
  // selected project changes (projectId may be null on first paint → server uses the default).
  useEffect(() => {
    setConn('connecting');
    setTimeline(null); setDiffs({});   // don't show the previous project's git graph while loading
    loadAll();   // full resolve for the NEW project — timeline, diffs, fleet + the honeycomb's xells
    const unsub = subscribe(projectId, {
      // The snapshot delivers the WHOLE fleet read model (the server sends one per connection), so
      // it adopts the xells straight into the honeycomb — no separate NDJSON re-stream per event.
      onSnapshot: (f) => { applyFleet(f); syncXells(f?.xells || [], projectId); setConn('live'); },
      // Every later event names its type; re-read only what that type can have moved (fleet alone
      // for most; the git graph too for land/ship/project). Debounced, so a burst collapses.
      onChange: streamChange,
      onStatus: setConn,
      onLog: (l) => setLogs((prev) => [...prev.slice(-1999), l]),
      // Queenzee↔xell activity → the honeycomb's animated lines. The id makes each event unique so
      // HiveCanvas can drain exactly the ones it has not drawn yet (a burst of same-second events
      // for one xell must not collapse into a single line).
      onQueenzeeActivity: (a) => setQzActivity((prev) => [...prev.slice(-31), { ...a, _id: ++qzSeq.current }]),
      // Per-ship build feed, keyed by ship id, capped so a chatty build can't eat the tab.
      onShipLog: (l) => setShipLogs((prev) => ({ ...prev, [l.id]: [...(prev[l.id] || []).slice(-399), l] })),
      // Live progress of db backup / restore / copy — drives progress toasts.
      onDbOpProgress,
      // Raw command output lines of the same operations — appended to their toast as a build log.
      onDbOpLog,
    });
    return () => { clearTimeout(refreshTimer.current); unsub(); };
  }, [projectId, loadAll, streamChange, applyFleet, syncXells, onDbOpProgress, onDbOpLog]);

  const selectProject = useCallback((id) => {
    setProjectId(id);
    localStorage.setItem(PROJECT_KEY, id);
    // a project switch lands at ITS root level — the previous project's node path means nothing
    // here, and neither does an address still holding that project's segments
    pendingNodes.current = [];
    setHiveMode('nodes');
    setNodePath([]);
    setWorkItems([]);
    // …the URL follows from that state, in the sync effect above — one writer, so a switch, a drill
    // and a Back all produce the address the same way.
  }, []);

  const handleCreate = useCallback(async (body) => {
    const p = await createProject(body);
    await loadProjects();
    return p;
  }, [loadProjects]);

  const handleDelete = useCallback(async (id, force) => {
    const r = await deleteProject(id, force);
    const ps = await loadProjects();
    if (id === projectId) {
      const nextProject = ps[0] || null;
      const next = nextProject?.id || null;
      setProjectId(next);
      if (next) localStorage.setItem(PROJECT_KEY, next); else localStorage.removeItem(PROJECT_KEY);
      pendingNodes.current = [];
      setNodePath([]);
      if (!next) setHiveMode('projects');   // nothing left to be inside — the address is `/`
    }
    return r;
  }, [loadProjects, projectId]);

  // XELL SEARCH: a query belongs to ONE project's xells — switching project clears it.
  useEffect(() => { setXellQuery(''); setXellSearchOpen(false); }, [projectId]);
  // the hotkey (`/`, Ctrl/⌘+K or the find key Ctrl/⌘+F, never while typing elsewhere): opens the honeycomb's search box
  // and focuses it. From the projects level it drops into the selected project first — xells are
  // what is searched, and they live one level down.
  useEffect(() => {
    const onKey = (e) => {
      if (!isSearchHotkey(e) || honeyView !== 'hive') return;
      // Ctrl/⌘+F a SECOND time, from inside the box, is the browser's own find again — never trap it
      if (String(e.key).toLowerCase() === 'f' && document.activeElement === xellSearchRef.current) return;
      if (hiveMode === 'projects') {
        if (!projectId) return;
        setHiveMode('nodes'); setNodePath([]); setExpandedId(null);
      }
      e.preventDefault();
      setXellSearchOpen(true);
      setTimeout(() => { xellSearchRef.current?.focus(); xellSearchRef.current?.select(); }, 0);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [honeyView, hiveMode, projectId]);

  if (!fleet) return <div className="app"><p className="loading">Connecting to queenzee…</p></div>;

  const { project, status, containers } = fleet;

  // Sort xells left→right by commit recency: the LEADING one (base nearest the tip) goes
  // leftmost, so the timeline connectors fan out monotonically and never tangle.
  const order = {};
  if (timeline) {
    for (const tx of timeline.xells) {
      const ci = timeline.commits.findIndex((c) => c.hash === tx.base_commit);
      order[tx.id] = ci < 0 ? 9999 : ci;
    }
  }
  // Landings/PRs live on the card of the xell they concern, so route them there first. A landing
  // belongs to the xell that RAISED it ("approved — re-push"); a PR belongs to the xource being
  // ASKED, which is a different card entirely — that is the point of a PR.
  const shipByXell = {};
  for (const s of fleet.shipping || []) shipByXell[s.xell_id] ||= s;
  // The PROD-DATA asks (a zee asking for the production database, or for a landed seed file to be
  // run on production) live on the card of the xell that asked — the same reasoning as landings:
  // "wise-grove wants prod" is information about wise-grove, and it is decided next to that xell's
  // own diff and status. Before this they had no console surface at all.
  const prodBindByXell = {};
  for (const r of fleet.prod_bind || []) (prodBindByXell[r.xell_id] ||= []).push(r);
  const seedByXell = {};
  for (const r of fleet.prod_seed || []) (seedByXell[r.xell_id] ||= []).push(r);
  // A MANAGER zee's open "this xell is finished" suggestions, keyed by the xell they are ABOUT —
  // they render on that xell's chip, because that is the xell the decision reaps.
  const doneSuggestByXell = {};
  for (const r of fleet.done_suggestions || []) (doneSuggestByXell[r.target_xell_id] ||= []).push(r);

  // Dismissed notifications, by request id. The server records the dismissal (dismissed_at on the
  // row) so it survives reloads and SSE refreshes — receipts used to pop back on every refresh
  // because hiding them was view-only state. The local map is just optimism: the card disappears
  // on the click, not on the round-trip. Visibility only — the land reaper keeps working the row.
  const dismiss = (id) => {
    setDismissed((d) => ({ ...d, [id]: true }));
    dismissLanding(id).catch(() => setDismissed((d) => ({ ...d, [id]: false })));
  };
  // …with ONE exception, and it is the whole of #11's gap 2: a landing that HOLDS THE RUNWAY with zees
  // queued behind it is not a receipt, it is a blocker, and hiding it hid them too (the approach queue
  // renders under the card that owns the runway). Dismissal still does not free the ref — the gate's
  // runwayOccupant ignores dismissed_at on purpose — so the honest resolution is to stop hiding it
  // rather than to let a hidden card silently pass the next push through. See holdsRunway in Landing.jsx.
  const visible = (rs) => (rs || []).filter((r) => holdsRunway(r) || (!dismissed[r.id] && !r.dismissed_at));

  // Route each landing to the card that will actually RENDER it — which is not the same question as
  // "does it have a xell_id". The fleet only lists xells with status <> 'retired', so a landing
  // whose xell has since been reaped has an id, no card, and (once the top panel stopped taking
  // anything with an id) nowhere at all. That is how nimble-atlas-d6e6d4's approved landing went
  // invisible. Ask whether a card exists, not whether an id does.
  // The honeycomb's xells come from the lazy NDJSON stream (hexagons appear as data arrives); fall
  // back to the fleet snapshot if the stream hasn't produced anything yet (e.g. it errored).
  // FORCE-CLEAR on switch: during a project switch the stream is reset to empty while the OLD
  // project's fleet snapshot still sits in state (applyFleet won't overwrite it until the NEW
  // project's snapshot arrives). Falling back to that stale fleet paints the previous project's
  // xells on the canvas — the "remnants that linger". So only use the fleet fallback when it
  // actually belongs to the selected project; otherwise show nothing until the new data lands.
  const fleetMatchesSelection = !projectId || fleet.project?.id === projectId;
  // The needs-you bar's PROJECT blocker chip: this project's CURRENT CONDITIONS that a human can act
  // on there — a PROVISION-INFRA card (the auto seam: the pool stopped filling this pair) or a
  // hand-written blocker/note a human added because the project cannot build or provision. The
  // rolling CODE fact ("main does not build since <sha>") is EXCLUDED — it says the machine CAN
  // build, so a code fault is that project's crew, never the config-medic, and it gets no ⛑ here
  // (the SAME predicate as the ProjectSetup row button — one eligibility rule across both surfaces).
  // Guarded by fleetMatchesSelection so a mid-switch stale snapshot never paints the previous
  // project's cards under the new project's name.
  const projectBlockers = fleetMatchesSelection
    ? (fleet.conditions || []).filter((c) => !String(c.body || '').startsWith('main does not build since'))
    : [];
  // THE MEDIC EMERGENCY (server-computed, lib/fleet.js): the zees currently blocked by an INFRA
  // fault. This is the ⛑ dispatch affordance's ONE gate — "the point of medic is emergency
  // response. a dispatch button should only show when a zee is being blocked" (the medic-rework's
  // follow-up directive). With this empty, conditions render as INFORMATION (the editor keeps its
  // list) and no medic button appears anywhere.
  const medicEmergency = fleetMatchesSelection ? (fleet.medic_emergency || []) : [];
  // A HUMAN's active dismissals (medic_dismissal, 253) — the receipts CURRENTLY suppressing a
  // would-be emergency (a matched infra row or condition card). The needs-you panel renders these as
  // a muted "N dismissed · UNDO" line, so hiding a real emergency is never a one-way door.
  const medicDismissals = fleetMatchesSelection ? (fleet.medic_dismissals || []) : [];
  // CALLED emergencies (medic_call, 251) — the subset of medicEmergency where a zee called in its
  // own words (source 'called'). These brief a medic FROM THE CALL, so they need no condition line.
  const calledCalls = medicEmergency.filter((e) => e.source === 'called');
  // No per-xell project filter here, and no teardown either: the fleet stream, the fleet snapshot
  // and the SSE updates are all scoped to ONE project on the server (`WHERE x.project_id = $1`), so
  // a xell that reaches this render path is this project's by construction. What a project SWITCH
  // can still do is deliver yesterday's data late, and that is a STALENESS question, not a scoping
  // one — it is answered where the data lands: the streamed map is KEYED by project, so a switch
  // paints that project's hexes straight out of its own map (no clear, no rebuild) while a late
  // stream or snapshot updates the map it belongs to. The fleet fallback is the one place with no
  // key of its own — `fleet` is a single snapshot in state — so it is used only while that snapshot
  // actually belongs to the selected project.
  const gridXells = streamedXells.length ? streamedXells : (fleetMatchesSelection ? (fleet.xells || []) : []);
  const carded = new Set(gridXells.map((x) => x.id));
  // THE APPROACH QUEUE, by ref (067). One runway per ref, so the queue belongs under the card that
  // is holding it up — keyed the same way, and never merged into `landing` (a holding row is not a
  // card, and putting it there would raise the second question the runway exists to prevent).
  const holdingByRef = {};
  for (const h of fleet.holding || []) (holdingByRef[h.ref] ||= []).push(h);
  const queueFor = (r) => holdingByRef[r?.ref] || [];
  // Attached to the ROW at routing time rather than threaded down as a prop: a LandCard renders in
  // three different component trees, and the queue has to arrive in all of them.
  const withQueue = (r) => ({ ...r, queue: queueFor(r) });

  const landingByXell = {};
  const prsByRef = {};
  const orphanLandings = [];
  const refsWithCard = new Set();
  for (const r of fleet.landing || []) {
    if (r.kind === 'pull') { (prsByRef[r.ref] ||= []).push(r); continue; }
    refsWithCard.add(r.ref);
    if (r.xell_id && carded.has(r.xell_id)) (landingByXell[r.xell_id] ||= []).push(withQueue(r));
    else orphanLandings.push(withQueue(r));   // no xell (gate could not match the sha), or its xell is gone
  }
  // Holders whose runway has NO card to sit under. This should be a blink — the tower clears the
  // queue the moment the runway frees — but if a clearance ever fails to land, those zees would be
  // waiting with nothing on any screen, which is precisely the invisibility this protocol must not
  // introduce. So they get rendered somewhere rather than nowhere.
  const orphanQueues = Object.entries(holdingByRef)
    .filter(([ref]) => !refsWithCard.has(ref))
    .map(([ref, queue]) => ({ ref, queue }));
  const prsFor = (x) => prsByRef[`refs/heads/${x.remote_source?.ref || ''}`]
    // production IS local main, so PRs against main are production's to answer. Its remote_source
    // is origin (what it tracks), which is NOT what it receives work on — hence the special case.
    || (x.is_production ? prsByRef[`refs/heads/${project.main_branch || 'main'}`] : null)
    || [];

  // Sort: things WAITING ON YOU, then things that are alive, then everything else. The old order
  // was by base commit, which is stable and meaningless to look at — a held landing could sit
  // below four idle pool xells. Ties keep the commit order, so the rail's connectors stay sane.
  const rank = (x) => {
    if ((landingByXell[x.id]?.length || 0) + prsFor(x).length > 0) return 0;
    const live = ['spawning', 'online', 'working'].includes(x.zee_status)
      || ['working', 'claimed', 'awaiting-done'].includes(x.status);
    return live ? 1 : 2;
  };
  const xells = [...gridXells].sort((a, b) =>
    (rank(a) - rank(b)) || ((order[a.id] ?? 9999) - (order[b.id] ?? 9999)));

  // ── the honeycomb's WORK-NODE hierarchy: what THIS level's hexagons are ───────
  // Top level ('projects'): one hexagon per project — the root work_nodes. Inside a project
  // ('nodes'): the children of the context node (nodePath's tail, or the project root), each drawn
  // as its live xell when one is assigned, or as a vacant work-node seat when not; PLUS, at the
  // root level only, every xell carrying no open card (the provisioned pool, managers, the router,
  // production). A xell assigned to a deeper node shows at ITS level, not here. The cards pane, the
  // git graph and the wires keep reading the FULL xell list — only the honeycomb is levelled.
  const TERMINAL_WORK = ['done', 'cancelled'];
  const openItems = (workItems || []).filter((i) => i.kind !== 'project' && !TERMINAL_WORK.includes(i.status));
  const rootWorkItem = (workItems || []).find((i) => i.kind === 'project') || null;
  const workItemById = new Map((workItems || []).map((i) => [i.id, i]));
  const nodeChildCount = new Map();
  for (const i of openItems) if (i.parent_id) nodeChildCount.set(i.parent_id, (nodeChildCount.get(i.parent_id) || 0) + 1);
  const ctxItemId = hiveMode === 'nodes'
    ? (nodePath.length ? nodePath[nodePath.length - 1].id : rootWorkItem?.id || null) : null;
  // Is an open item REACHABLE by drilling — every ancestor up to the project root itself open?
  // A xell assigned to an open item under a done/cancelled parent has no level anyone can open:
  // the terminal parent never renders, so the child (and its xell) was counted by the statusline
  // yet drawn NOWHERE — the "says 16 of 18 but I only see a few" miscount report. Those xells
  // must surface at the ROOT level instead of vanishing (hive/level.js holds the rule).
  const openItemById = new Map(openItems.map((i) => [i.id, i]));
  // every live xell standing anywhere BENEATH each open node (not just its children) — a node
  // hexagon carries it as work_xells and draws the "xells inside" beacon from it
  const xellsUnder = descendantXells(openItems, xells, rootWorkItem?.id);
  // XELL SEARCH: a query flattens the levels — every xell of the project, on whatever node, that
  // holds ALL the keywords (hive/search.js). Only xells are searched; vacant seats are not drawn.
  const searchTerms = hiveMode === 'nodes' ? searchTokens(xellQuery) : [];
  const searching = searchTerms.length > 0;
  const onlyAssigned = hiveMode === 'nodes' && xellsOnly;
  const flatHive = searching || onlyAssigned;   // either one replaces the level with a flat xell list
  let hiveCells;
  if (flatHive) {
    const openItemByXell = new Map(openItems.filter((i) => i.xell_id).map((i) => [i.xell_id, i]));
    hiveCells = xells
      .map((x) => {
        const it = openItemByXell.get(x.id);
        return it ? { ...x, work_item: it, work_children: nodeChildCount.get(it.id) || 0, work_xells: xellsUnder.get(it.id) || [] } : x;
      })
      .filter((x) => (!onlyAssigned || x.work_item) && xellMatches(x, searchTerms));
  } else if (hiveMode === 'projects') {
    // The fleet streams ONE project at a time — the SELECTED one — so only that project's hexagon can
    // carry its xells as the status-dot legend under the count ("5 xells" → 5 coloured dots, each the
    // colour its own hexagon would be painted one level down). The other project hexagons have no xells
    // loaded, so they keep the bare count until the viewer is actually looking at them.
    const selFleet = projectId ? gridXells : [];
    hiveCells = (projects || []).map((p) => ({
      id: `proj:${p.id}`, hex_kind: 'project', slug: p.name, project: p,
      project_xells: p.id === projectId ? selFleet : null,
    }));
  } else {
    const xellById = new Map(xells.map((x) => [x.id, x]));
    const openXellItem = new Set(openItems.map((i) => i.xell_id).filter(Boolean));
    const openItemByXell = new Map(openItems.filter((i) => i.xell_id).map((i) => [i.xell_id, i]));
    const level = ctxItemId ? openItems.filter((i) => i.parent_id === ctxItemId) : [];
    const seen = new Set();
    hiveCells = [];
    // the opened node's OWN xell first — clicking a work node opens its flower, so its zee leads the level
    if (nodePath.length && ctxItemId) {
      const ctxItem = workItemById.get(ctxItemId);
      const zx = ctxItem?.xell_id ? xellById.get(ctxItem.xell_id) : null;
      if (zx) { seen.add(zx.id); hiveCells.push({ ...zx, work_item: ctxItem, work_children: nodeChildCount.get(ctxItem.id) || 0, work_xells: xellsUnder.get(ctxItem.id) || [] }); }
    }
    for (const it of level) {
      const zx = it.xell_id ? xellById.get(it.xell_id) : null;
      if (zx && !seen.has(zx.id)) {
        seen.add(zx.id);
        hiveCells.push({ ...zx, work_item: it, work_children: nodeChildCount.get(it.id) || 0, work_xells: xellsUnder.get(it.id) || [] });
      } else if (!zx) {
        hiveCells.push({ id: `wn:${it.id}`, hex_kind: 'worknode', slug: it.title, work_item: it,
                         work_children: nodeChildCount.get(it.id) || 0, work_xells: xellsUnder.get(it.id) || [], project_id: it.project_id });
      }
    }
    if (!nodePath.length) {
      for (const x of xells) {
        if (seen.has(x.id)) continue;
        const it = openXellItem.has(x.id) ? openItemByXell.get(x.id) : null;
        // a xell on a REACHABLE deeper node shows at ITS level, not here; a xell on an
        // UNREACHABLE node (terminal/missing parent) surfaces at root rather than nowhere
        if (it && itemReachable(it, openItemById, rootWorkItem?.id)) continue;
        hiveCells.push(it
          ? { ...x, work_item: it, work_children: nodeChildCount.get(it.id) || 0, work_xells: xellsUnder.get(it.id) || [] }
          : x);
      }
    }
  }
  // How many of the project's xells this LEVEL actually draws — the statusline reconciles its
  // whole-project count against this, so "16 of 18 in use" over five hexagons reads as levelling,
  // not as a miscount. Projects mode draws no xells at all, so the chip stays silent there.
  const levelXellCount = hiveMode === 'nodes' ? hiveCells.filter((c) => !c.hex_kind).length : null;
  // (a search is not a level: what it hides is said by its own "N of M match" chip, not this one)
  const otherLevelXells = levelXellCount != null && !flatHive ? Math.max(0, xells.length - levelXellCount) : 0;

  // FOCUS A XELL from a gate card's name: switch the pane to the honeycomb, drill to the level its
  // open work item is drawn at (the item's open ancestors below the project root — the same rule
  // itemReachable levels by; an unreachable or itemless xell is drawn at the root), clear a search
  // that could hide it, and bloom its flower. A xell not in this project's fleet (retired, or another
  // project's) cannot be drawn, so say that rather than doing nothing.
  focusXellRef.current = ({ id, slug }) => {
    const x = (id && xells.find((xx) => xx.id === id)) || (slug && xells.find((xx) => xx.slug === slug)) || null;
    if (!x) {
      showAlert(`${slug || 'That xell'} is not on this project's honeycomb — it may be retired, or in another project.`);
      return;
    }
    const it = openItems.find((i) => i.xell_id === x.id) || null;
    const path = it && itemReachable(it, openItemById, rootWorkItem?.id)
      ? (it.ancestor_ids || []).filter((aid) => aid !== it.id && aid !== rootWorkItem?.id && openItemById.has(aid))
          .map((aid) => ({ id: aid, title: openItemById.get(aid).title }))
      : [];
    setHoneyView('hive');
    setHiveMode('nodes');
    setNodePath(path);
    setXellQuery(''); setXellSearchOpen(false);
    setExpandedId(x.id);
  };
  // drill into a project: select it and land at its root level
  const openProjectLevel = (p) => {
    if (!p?.id) return;
    if (p.id !== projectId) selectProject(p.id);
    else { setHiveMode('nodes'); setNodePath([]); }
    setExpandedId(null);
  };
  // drill into a work node: it becomes the context (new prompts are cut under it); its own live
  // xell — if it has one — opens as the flower at the new level
  const openNodeLevel = (item) => {
    if (!item?.id) return;
    setHiveMode('nodes');
    setNodePath((path) => {
      const at = path.findIndex((n) => n.id === item.id);
      return at >= 0 ? path.slice(0, at + 1) : [...path, { id: item.id, title: item.title }];
    });
    const zx = item.xell_id ? xells.find((x) => x.id === item.xell_id) : null;
    setExpandedId(zx ? zx.id : null);
  };
  // the vacant seat's "assign zee" chip → deploy a fresh worker onto the card (the board's verb)
  const assignNodeZee = async (item) => {
    if (!item?.id) return;
    if (!(await showConfirm(`Deploy a zee onto “${item.title}”?\n\nSpawns a real worker, briefed from the card itself, `
      + 'and assigns it — the same deploy the board runs.', { okLabel: 'Deploy' }))) return;
    const id = `deploy-${item.id}-${Date.now()}`;
    pushToast({ id, kind: 'progress', title: `Deploying a zee onto “${item.title}”…`,
      body: 'Claiming a ready xell and spawning — briefed from the card itself.' });
    try {
      const r = await deployWorkItem(item.id, {});
      updateToast(id, { kind: 'success', title: 'Zee deployed', onRetry: null,
        body: r?.xell?.slug ? `Running in ${r.xell.slug}.` : 'The zee is on it.' });
      refresh();
      setTimeout(() => dismissToast(id), 7000);
    } catch (e) {
      updateToast(id, { kind: 'error', title: 'Deploy failed', body: e?.message || String(e),
        onRetry: () => { dismissToast(id); assignNodeZee(item); } });
    }
  };
  // A WORK NODE's own verbs (hive/workNode.js): deploy a zee onto it, or close it (done/cancel)
  // through the item's ordinary PATCH — the server validates the transition. Closing the node you
  // are standing in steps back up a level: a finished node is no longer drawn, so it has no level.
  const runNodeAction = async (verb, item) => {
    if (!item?.id) return;
    if (verb === 'deploy') { assignNodeZee(item); return; }
    const liveXell = item.xell_id ? xells.find((xx) => xx.id === item.xell_id) || null : null;
    const status = verb === 'done' ? 'done' : verb === 'cancel' ? 'cancelled' : null;
    if (!status) return;
    const msg = workNodeConfirm(verb, item, { liveXell, openChildren: nodeChildCount.get(item.id) || 0 });
    if (!(await showConfirm(msg, { okLabel: verb === 'done' ? `Mark ${item.kind} done` : `Cancel ${item.kind}`,
      cancelLabel: 'Keep it open', variant: verb === 'cancel' ? 'danger' : 'info' }))) return;
    try {
      await patchWorkItem(item.id, { status, actor: 'human@console' });
      setNodePath((path) => {
        const at = path.findIndex((n) => n.id === item.id);
        return at >= 0 ? path.slice(0, at) : path;
      });
      const id = `wi-${status}-${item.id}-${Date.now()}`;
      pushToast({ id, kind: 'success', title: `${item.kind} ${status}`, onRetry: null, body: `“${item.title}” is ${status}.` });
      setTimeout(() => dismissToast(id), 5000);
      refresh();
    } catch (e) { showAlert(e?.message || String(e), { variant: 'error' }); }
  };

  // ── the '+ hexagon' create menu's actions ────────────────────────────────────
  // kind ∈ 'prompt'|'manager'|'ticket' (main level) | 'project'|'activity'|'task' (work_node sub).
  // Each opens the SAME surface the toolbar buttons do — the + menu is a second door, not a second
  // policy. The one genuinely new path is 'project' INSIDE a project: a NESTED project, whose
  // folder is confined to the parent's repo_root and whose git behavior is forced (ProjectSetup's
  // CreateForm renders the choice). Activity/task cut under the current node (server owns legality).
  //
  // NOT useCallback — and do not "restore" the memoization by hoisting this above the early return.
  // This declaration sits BELOW the `if (!fleet) return <loading/>` guard (~line 947): a hook here
  // runs only on renders where fleet is loaded, so the first (loading) render runs fewer hooks than
  // the next and React blanks the whole console — "Rendered more hooks than during the previous
  // render" (minified #310). Hoisting it above the guard is not a fix either: the dep array would
  // have to name `project`, which is destructured from `fleet` AFTER that return, so it throws a TDZ
  // ReferenceError on every render. A stable identity is not worth a blank console — plain function.
  const handlePlusAction = async (kind) => {
    switch (kind) {
      case 'prompt': setShowDispatch({}); return;
      case 'manager': setShowManagerMint(true); return;
      // the + hexagon's TICKET option switches the pane to the tracker's TICKETS view — the menu
      // asks for the ticket composer, so it names the view rather than "wherever you left it".
      case 'ticket': setHoneyView('tickets'); return;
      case 'project': {
        // Inside a project (hiveMode 'nodes') the new project is NESTED — confine its folder to the
        // parent's repo_root and force the git-behavior choice. At the top level it is a plain new
        // project (the existing "＋ add provider" CreateForm, untouched).
        if (hiveMode === 'nodes') {
          const parent = rootWorkItem;   // the current project's root work_item (title = project name)
          setNestedProject({
            parent_id: parent?.id || null,              // the work_node this was opened from (display)
            parent_project_id: project?.id || null,     // the PERSISTED parent link (migration 263)
            parent_name: parent?.title || project?.name || '',
            parent_repo_root: project?.repo_root || '',
          });
        } else {
          setNestedProject(null);
        }
        setSetupCreate(true);
        setShowSetup(true);
        return;
      }
      case 'activity':
      case 'task': {
        const parentId = ctxItemId;   // the current node, or the project root at a project's level
        if (!parentId) {
          showAlert(`Open a node first — a new ${kind} is cut under the current node, and none is open.`, { variant: 'error' });
          return;
        }
        const title = await showPrompt(`New ${kind} under the current node`, { okLabel: 'Create', placeholder: 'title' });
        if (!title || !title.trim()) return;
        try {
          await createWorkItem({ project: projectId || project?.id, parent_id: parentId, kind, title: title.trim() });
          const id = `wi-${kind}-${Date.now()}`;
          pushToast({ id, kind: 'success', title: `${kind} created`, onRetry: null,
            body: `“${title.trim()}” is queued under the current node.` });
          setTimeout(() => dismissToast(id), 5000);
          refresh();
        } catch (e) { showAlert(e?.message || String(e), { variant: 'error' }); }
        return;
      }
      default: return;
    }
  };

  const expandedXell = expandedId ? xells.find((x) => x.id === expandedId) : null;
  const prodIds = xells.filter((x) => x.is_production).map((x) => x.id);  // graph tracks their median
  // The manager↔crew relation for the DOM surfaces (hive/crew.js — the SAME grouping the honeycomb, the
  // wires and the graph read; live crew only). Computed once here and handed down, not re-derived per row.
  const crewOfFleet = crewLinks(xells);

  // Open a xell's session in the right surface — the honeycomb flower's click target, and the
  // drawer card's. Web sessions open a tab; desktop-protocol sessions deep-link into Claude Desktop.
  const openSession = (x) => {
    if (!x?.viewer_url || x.is_production) return;
    // A cxell zee's viewer is an ssh:// terminal, not a URL a browser can open — open the
    // in-house terminal modal directly (the bloom center and shift+click both land here).
    if (x.viewer_kind === 'ssh-terminal') { setTermXell(x); return; }
    if (x.viewer_kind === 'desktop-protocol') openProtocol(x.viewer_url);
    else window.open(x.viewer_url, '_blank', 'noopener');
  };

  // The flower's canvas action buttons dispatch here (HiveCanvas onAction) — same verbs the old DOM
  // toolbar/drawer ran, with the same confirmations, so nothing changed but WHERE they are clicked.
  const handleFlowerAction = async (kind, x, diff) => {
    if (!x) return;
    // READ-ONLY, so it comes BEFORE the production guard: the flower's two diffstat petals open the
    // diff viewer, and "what has production drifted to?" is a question worth answering on prod too.
    if (kind === 'srcdiff' || kind === 'owndiff') {
      const own = kind === 'owndiff';
      if (own && x.is_production) return;                    // prod has no working tree
      showDiff({ kind: 'xell', xellId: x.id, diffKind: own ? 'own' : 'source',
        title: `${x.slug} · ${own ? 'uncommitted' : 'source diff'}`,
        subtitle: own ? 'work since its own last checkpoint — not yet committed'
          : x.is_production ? 'what is deployed vs the origin mirror'
          : 'everything this xell adds over its fork point — what would land' });
      return;
    }
    if (x.is_production) return;
    const src = x.remote_source?.ref || 'its xource';
    if (kind === 'terminal') { setTermChoice(x); return; }   // ask: in-house vs deep-linked
    // ⟳ CAGE — restart the cxell container. The SAME handler the xell card and the terminal modal
    // call (web/src/cage.js): it probes the live cage first and owns every confirm and refusal, so
    // the three surfaces cannot drift into three different policies.
    if (kind === 'cage') { restartXellCage(x, refresh); return; }
    if (kind === 'message') { setMsgXell(x); return; }       // open the long-text/file composer
    if (kind === 'directives') { setDirectivesXell(x); return; } // read the manager⇄worker conversation
    if (kind === 'database') {
      // THE DEV DATABASE panel: what this xell is bound to, which of the three losses it has (if
      // any), and one button per DEV mode to give it a database again without re-provisioning the
      // xell. Production couplings are deliberately not offered there (see XellDatabase.jsx).
      setDbXell(x);
      return;
    }
    if (kind === 'env') {
      // Opens the ENVIRONMENT panel (ticket #20): which environment this xell resolved to and why,
      // its var names, and the pin/clear. The raw .zeehive.env dump this used to show is still one
      // click away inside it — but the file alone could not answer "why is it unchanged?", which is
      // the question that actually gets asked.
      setEnvXell(x);
      return;
    }
    if (kind === 'observability') {
      // THE PER-TURN LEDGER — the observability panel. Read-only: the server's turn-ledger rows
      // (zee_turn) with their play-by-play events. Opened from the flower's ◉ button and the
      // right-click context menu.
      setObsXell(x);
      return;
    }
    if (kind === 'build') {
      if (x.stack.some(isBusy)) { showAlert('A container is busy (building/restoring) — wait for it to finish.'); return; }
      buildXell(x.id, false).catch(buildErr); return;
    }
    if (kind === 'done') {
      // the work item this xell carries — open first, else its most recent closed one, so mark-done
      // asks whether an open task is finished and NAMES one that is already closed (hive/workNode.js)
      const workItem = xellWorkItem(x, workItems);
      markXellDone(x, diff, refresh, { landing: landingByXell[x.id], prs: prsFor(x), ship: shipByXell[x.id], workItem });
      return;
    }
    // ✓ the xell's TASK done (context menu) — closes the card only; the xell is not torn down
    if (kind === 'workDone') {
      const item = x.work_item || openItems.find((i) => i.xell_id === x.id) || null;
      if (item) runNodeAction('done', item);
      return;
    }
    // ♻ SWAP — done's cheaper neighbour: keep the xell, change who is in it. The composer collects
    // the persona (and an optional brief); the server owns every refusal, so nothing is pre-checked
    // here beyond opening the right modal.
    if (kind === 'swap') { setSwapXell({ ...x, diff }); return; }
    // 🛟 RESCUE — the RESCUE arm of the quarantine decision (ticket #81): clears the quarantine so a
    // fresh agent can be dispatched into the same worktree/branch. The opposite of done/reap — the
    // branch and its unlanded work are KEPT. Idempotent server-side, so a stale click is a no-op.
    if (kind === 'rescue') {
      if (!(await showConfirm(`Rescue ${x.slug}?\n\nClears its quarantine so a fresh agent can be `
        + `dispatched into the same worktree and branch. Its unlanded work stays intact — this is the `
        + `"rescue the branch" arm; done/cleanup is the "reap the cage" arm that deletes them.`,
        { okLabel: 'Rescue' }))) return;
      const id = `xrescue-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Rescuing ${x.slug}…` });
      rescueXell(x.id).then((r) => {
        if (r?.ok) updateToast(id, { kind: 'success', title: `Rescued ${x.slug}`, onRetry: null,
          body: r?.cleared ? 'quarantine cleared — you can dispatch a fresh agent'
            : 'was not quarantined — nothing to clear' });
        else updateToast(id, { kind: 'error', title: 'Rescue refused', onRetry: null,
          body: r?.error || 'server refused' });
        setTimeout(() => dismissToast(id), 6000);
        refresh();
      }).catch((e) => { updateToast(id, { kind: 'error', title: 'Rescue failed', body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 6000); });
      return;
    }
    if (kind === 'push' || kind === 'land') {
      if (!(await showConfirm(`Land ${x.slug} → ${src}?\n\nThis runs the same gated push a zee runs. Unless a human has ALREADY `
        + `approved this exact commit, the gate HOLDS it and raises it for verification — expected, not a failure. `
        + `Your commits stay on the branch either way.`, { okLabel: 'Land' }))) return;
      pushXell(x.id).then((r) => { if (r?.landed === false) showAlert(r.reason || 'push held at the gate'); refresh(); })
        .catch((e) => showAlert('Push failed: ' + (e?.message || e), { variant: 'error' })); return;
    }
    if (kind === 'ship') {
      if (!(await showConfirm(`Ship ${x.slug} to PRODUCTION?\n\nThis files a ship request. It is REFUSED unless the work is `
        + `already landed on main; a human then approves it in the ship panel, and the queenzee deploys from main.\n\n`
        + `A ship is FLEET-WIDE: it deploys the CURRENT TIP of main — every landing on main at that moment, `
        + `not only ${x.slug}'s work. The ship card names the sha and the migrations that ride with it.`,
        { variant: 'danger', okLabel: 'Request ship' }))) return;
      const id = `ship-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Requesting ship of ${x.slug}…` });
      requestShipXell(x.id, `ship ${x.slug} from the dashboard`).then((r) => {
        if (r?.ok) updateToast(id, { kind: 'success', title: 'Ship requested', onRetry: null,
          body: r?.note || 'awaiting approval in the ship panel' });
        else updateToast(id, { kind: 'error', title: 'Ship refused', body: r?.reason || 'not landed', onRetry: null });
        setTimeout(() => dismissToast(id), 7000);
        refresh();
      }).catch((e) => { updateToast(id, { kind: 'error', title: 'Ship failed', body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 7000); });
      return;
    }
    if (kind === 'pause') {
      // Optimistic update: set local state immediately so the flower shows play
      x.hive_status = 'occ-paused';
      x.hive_status_label = 'paused';
      x.xell_paused = true;
      setVersion((v) => v + 1);
      const id = `xpause-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Pausing ${x.slug}…` });
      pauseXell(x.id).then((r) => {
        if (r?.ok) updateToast(id, { kind: 'success', title: `Paused ${x.slug}`, onRetry: null,
          body: r?.counts?.interrupted ? `${r.counts.interrupted} turn(s) interrupted` : 'marked as paused' });
        else updateToast(id, { kind: 'error', title: 'Pause not delivered', onRetry: null,
          body: r?.reason || 'server refused' });
        setTimeout(() => dismissToast(id), 6000);
        refresh();
      }).catch((e) => { updateToast(id, { kind: 'error', title: 'Pause failed', body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 6000); });
      return;
    }
    if (kind === 'resume') {
      // Optimistic update: set local state immediately so the flower shows pause
      x.hive_status = 'occ-working';
      x.hive_status_label = 'working';
      x.xell_paused = false;
      setVersion((v) => v + 1);
      const id = `xresume-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Resuming ${x.slug}…` });
      resumeXell(x.id).then((r) => {
        if (r?.ok) updateToast(id, { kind: 'success', title: `Resumed ${x.slug}`, onRetry: null,
          body: r?.counts?.nudged ? `${r.counts.nudged} zee(s) called back` : 'marked as active' });
        else updateToast(id, { kind: 'error', title: 'Resume not delivered', onRetry: null,
          body: r?.reason || 'server refused' });
        setTimeout(() => dismissToast(id), 6000);
        refresh();
      }).catch((e) => { updateToast(id, { kind: 'error', title: 'Resume failed', body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 6000); });
      return;
    }
    if (kind === 'nudge') {
      const id = `nudge-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Nudging ${x.slug}…`, body: 'typing “status?” into its live session' });
      nudgeXell(x.id).then((r) => {
        if (r?.nudged) updateToast(id, { kind: 'success', title: `Nudged ${x.slug}`, onRetry: null,
          body: `typed “${r.sent || 'status?'}” into its live session over SSH` });
        else updateToast(id, { kind: 'error', title: 'Nudge not delivered', onRetry: null,
          body: r?.reason || r?.error || 'no live zee to reach' });
        setTimeout(() => dismissToast(id), 6000);
      }).catch((e) => { updateToast(id, { kind: 'error', title: 'Nudge failed', body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 6000); });
      return;
    }
    // The context menu's HELD-GATE rows: send the literal 'zee land'/'zee ship' into the zee's live
    // session (the same operator-message door the 📨 composer uses). Only reachable from the context
    // menu, and only when the gate is holding — see xellContextMenuItems.
    if (kind === 'sendLand' || kind === 'sendShip') {
      const verb = kind === 'sendLand' ? 'land' : 'ship';
      const id = `sendverb-${x.id}-${Date.now()}`;
      pushToast({ id, kind: 'progress', title: `Sending “zee ${verb}” to ${x.slug}…`,
        body: 'typing it into its live session' });
      sendXellMessage(x.id, { text: `zee ${verb}` }).then((r) => {
        if (r?.sent) updateToast(id, { kind: 'success', title: `Sent “zee ${verb}” to ${x.slug}`, onRetry: null,
          body: 'typed into its live session over SSH' });
        else updateToast(id, { kind: 'error', title: `“zee ${verb}” not delivered`, onRetry: null,
          body: r?.reason || r?.error || 'no live zee to reach' });
        setTimeout(() => dismissToast(id), 7000);
      }).catch((e) => { updateToast(id, { kind: 'error', title: `“zee ${verb}” failed`, body: e?.message || String(e), onRetry: null });
        setTimeout(() => dismissToast(id), 7000); });
      return;
    }
    if (kind === 'pull') {
      const dirty = diff?.dirty || 0;
      if (!(await showConfirm(`Pull ${src} into ${x.slug}?\n\nMerges ${src} into ${x.slug}'s working tree on disk`
        + `${x.zee_status === 'working' ? ' — its zee is still working in there' : ''}.`
        + (dirty > 0 ? `\n\n⚠ ${dirty} uncommitted file(s): this will be REFUSED (commit or stash first).` : ''),
        { okLabel: 'Pull' }))) return;
      pullXell(x.id).then((r) => { if (r?.merged === false) showAlert(r.reason || 'pull refused'); refresh(); })
        .catch((e) => showAlert('Pull failed: ' + (e?.message || e), { variant: 'error' })); return;
    }
    if (kind === 'pr') {
      if (!(await showConfirm(`Raise a PR from ${x.slug} → ${src}?\n\nNothing moves now: it appears on ${src}'s card, and a `
        + `human accepts it there.`, { okLabel: 'Raise PR' }))) return;
      prXell(x.id).then(refresh).catch((e) => showAlert('PR failed: ' + (e?.message || e), { variant: 'error' })); return;
    }
  };

  // Three panes: the honeycomb, the git graph as the exact centre divider, and the control panels.
  // Landscape → three columns, portrait → three rows; the graph stays centred while flip swaps which
  // side is honeycomb vs panels. Connector wires bridge each xell's commit dot (graph) to its hex.
  return (
    <div className={`hive-split o-${orientation} honey-${honeySide}`} ref={layoutRef}>
      <section className="hive-pane honey" style={split != null ? { flex: `${split} 1 0` } : undefined}>
        {/* THE VIEW SELECTOR — what this pane draws: the honeycomb, or one of the work tracker's
            views over the same plan (tickets · reflections · board · timeline). The tracker used to
            be a full-screen modal; a modal made the plan somewhere you GO, and the honeycomb is the
            plan with zees standing on it. Floats over the pane exactly like the breadcrumb, so the
            canvas geometry (absolute, inset 0) is untouched. */}
        <div className="hive-views" data-testid="hive-views">
          {HONEY_VIEWS.map((v) => (
            <button key={v.id} className={`hive-view${honeyView === v.id ? ' on' : ''}`}
                    data-testid={`hive-view-${v.id}`} title={v.title}
                    onClick={() => setHoneyView(v.id)}>{v.label}</button>
          ))}
        </div>
        {/* the LEVEL breadcrumb: where in the work-node tree this honeycomb is, and the way back up.
            Every new prompt is cut under the level you are standing on (parent_work_item). It is the
            HONEYCOMB's navigation, so it goes with the honeycomb. */}
        {honeyView === 'hive' && (
        <div className="hive-crumbs">
          <button className={`hive-crumb${hiveMode === 'projects' ? ' on' : ''}`}
                  onClick={() => { setHiveMode('projects'); setExpandedId(null); }}>⬢ projects</button>
          {hiveMode === 'nodes' && (
            <>
              <span className="hive-crumb-sep">›</span>
              <button className={`hive-crumb${!nodePath.length ? ' on' : ''}`}
                      onClick={() => { setNodePath([]); setExpandedId(null); }}>{project.name || '…'}</button>
              {nodePath.map((n, i) => (
                <React.Fragment key={n.id}>
                  <span className="hive-crumb-sep">›</span>
                  <button className={`hive-crumb${i === nodePath.length - 1 ? ' on' : ''}`}
                          onClick={() => { setNodePath(nodePath.slice(0, i + 1)); setExpandedId(null); }}>
                    {n.title}</button>
                </React.Fragment>
              ))}
              {/* THE NODE'S OWN VERBS — standing inside a task/activity, act on IT without leaving
                  for the board: deploy a zee onto it (when none is live on it), mark it done, cancel
                  it. The list is hive/workNode.js's, so the bar and its test cannot drift. */}
              {nodePath.length > 0 && (() => {
                const ctxItem = workItemById.get(ctxItemId);
                const liveXell = ctxItem?.xell_id ? xells.find((xx) => xx.id === ctxItem.xell_id) || null : null;
                const acts = workNodeActions(ctxItem, { liveXell });
                if (!acts.length) return null;
                return (
                  <span className="hive-node-acts" data-testid="hive-node-actions">
                    {acts.map((a) => (
                      <button key={a.kind} className={`hive-crumb hive-node-act${a.tone === 'danger' ? ' danger' : ''}`}
                              data-testid={`hive-node-act-${a.kind}`} title={a.title}
                              onClick={() => runNodeAction(a.kind, ctxItem)}>{a.label}</button>
                    ))}
                  </span>
                );
              })()}
              {/* XELL SEARCH — the 🔍 chip opens a keyword box (hotkey `/`, Ctrl/⌘+K or Ctrl/⌘+F). Every
                  keyword must match (slug, branch, task, zee, harness, runtime, model, status, card
                  title); while set, the honeycomb draws the matches from EVERY level. */}
              {/* the FIND tools take their own row under the crumbs: a deep crumb trail would otherwise
                  push them under the view chips on the right */}
              <span className="hive-crumbs-break" />
              {/* XELLS ONLY — a toggle: just the xells assigned to a work card, from every level */}
              <button className={`hive-crumb hive-xells-only${xellsOnly ? ' on' : ''}`} data-testid="xells-only-btn"
                      title={xellsOnly ? 'Showing only xells assigned to a work card (every level) — click to show the level again'
                        : 'Show only the xells assigned to a work card, from every level (hides vacant seats and unassigned xells)'}
                      onClick={() => setXellsOnly((v) => !v)}>◉ xells only</button>
              {xellSearchOpen || xellQuery ? (<>
                <span className={`hive-search${searching && !hiveCells.length ? ' none' : ''}`}
                      data-testid="xell-search">
                  <span className="hive-search-ico">🔍</span>
                  <input ref={xellSearchRef} className="hive-search-input" data-testid="xell-search-input"
                         type="search" placeholder="search xells…" value={xellQuery} autoFocus
                         onChange={(e) => setXellQuery(e.target.value)}
                         onBlur={() => { if (!xellQuery.trim()) setXellSearchOpen(false); }}
                         onKeyDown={(e) => {
                           if (e.key === 'Escape') {
                             // own the Escape: the canvas's window handler would also close the
                             // flower / reset the view
                             e.stopPropagation();
                             setXellQuery(''); setXellSearchOpen(false); e.currentTarget.blur();
                           } else if (e.key === 'Enter' && hiveCells.length === 1 && !hiveCells[0].hex_kind) {
                             setExpandedId(hiveCells[0].id);   // one match → open its flower
                           }
                         }} />
                  {searching && (
                    <span className="hive-search-count" data-testid="xell-search-count"
                          title="xells of this project matching every keyword, across all levels">
                      {hiveCells.length} of {xells.length}</span>
                  )}
                  <button className="hive-search-clear" title="clear the search (Esc)"
                          onClick={() => { setXellQuery(''); setXellSearchOpen(false); }}>✕</button>
                </span>
              </>) : (
                <button className="hive-crumb hive-search-btn" data-testid="xell-search-btn"
                        title="Search & filter xells by keyword  ( / · Ctrl+K · Ctrl+F )"
                        onClick={() => {
                          setXellSearchOpen(true);
                          setTimeout(() => xellSearchRef.current?.focus(), 0);
                        }}>🔍</button>
              )}
            </>
          )}
        </div>
        )}
        {/* THE WORK TRACKER, in the pane rather than over it. Mounted only for a work view: the
            honeycomb's canvas and this share one pane, and a tracker kept alive behind the canvas
            would keep polling a screen nobody is looking at. */}
        {honeyView !== 'hive' && (
          <WorkConsole projectId={projectId || project.id} projectName={project.name}
                       tab={honeyView} onTabChange={setHoneyView}
                       onClose={() => setHoneyView('hive')} />
        )}
        {honeyView === 'hive' && (
        <HiveCanvas xells={hiveCells} diffs={diffs} timeline={timeline} orientation={orientation} honeySide={honeySide}
                    machines={fleet.machines} onOpenSession={openSession} onAction={handleFlowerAction}
                    onContainerMenu={openMenu}
                    expandedId={expandedId} onExpand={setExpandedId}
                    hexPosRef={hexPosRef} harnessPosRef={harnessPosRef} onGeometry={fireGeom}
                    hoverRef={hoverRef} setHover={setHover} subscribeHover={subscribeHover}
                    showHarness={showHarness} redrawKey={version}
                    queenzeeActivity={qzActivity}
                    shipping={fleet.shipping || []}
                    onOpenProject={openProjectLevel} onOpenNode={openNodeLevel} onNodeAssign={assignNodeZee}
                    onNodeAction={(verb, item) => (verb === 'open' ? openNodeLevel(item) : runNodeAction(verb, item))}
                    onPlusAction={handlePlusAction}
                    onQueenzeeTerminal={openQueenzeeTerminal}
                    qzTerminalStatus={qzTerminal.status}
                    onQueenzeeLogs={() => setShowTerm(true)} />
        )}
        {/* The per-xell actions (build/pull/push/PR/terminal/mark-done) are drawn ON the flower now
            and hit-tested there — no DOM toolbar. The cxell-zee terminal is the one piece that needs
            DOM, so it opens as a modal from the flower's ⌨ button. */}
        {termChoice && (
          <div className="term-choice-back" onClick={() => setTermChoice(null)}>
            <div className="term-choice" onClick={(e) => e.stopPropagation()}>
              <div className="tc-title">Attach to <b>{termChoice.slug}</b></div>
              <button className="tc-opt" onClick={() => { setTermXell(termChoice); setTermChoice(null); }}>
                <span className="tc-ico">🖥</span>
                <span><b>In-house terminal</b><small>live xterm in the dashboard (SSH → tmux)</small></span>
              </button>
              <button className="tc-opt" disabled={!termChoice.viewer_url}
                      onClick={() => { openProtocol(termChoice.viewer_url); setTermChoice(null); }}>
                <span className="tc-ico">🔗</span>
                <span><b>Deep-linked terminal</b>
                  <small>{termChoice.viewer_url ? 'open ssh:// in your own terminal app' : 'no ssh url for this xell'}</small></span>
              </button>
              <button className="tc-cancel" onClick={() => setTermChoice(null)}>cancel</button>
            </div>
          </div>
        )}
        {/* xellId lights the terminal's 💬 talk composer — the door that reaches this zee even while
            it is mid-turn (the pane is a read-only feed then, so typing reaches nobody). */}
        {termXell && (
          <ZeeTerminal zeeId={termXell.zee_id} slug={termXell.slug} viewerUrl={termXell.viewer_url}
                       xellId={termXell.id}
                       onClose={() => setTermXell(null)} />
        )}
        {envXell && (
          <XellEnvironment xell={envXell} onClose={() => setEnvXell(null)} onChanged={refresh} />
        )}
        {dbXell && (
          <XellDatabase xell={dbXell} onClose={() => setDbXell(null)} onChanged={refresh} />
        )}
        {directivesXell && (
          <Directives xell={directivesXell} onClose={() => setDirectivesXell(null)} />
        )}
        {obsXell && (
          <XellObservability xell={obsXell} onClose={() => setObsXell(null)} />
        )}
        {msgXell && (
          <MessageComposer xell={msgXell} initialText={msgXell.initialText || ''} onClose={() => setMsgXell(null)}
                           onSent={(r) => { const id = `msg-${msgXell.id}-${Date.now()}`;
                             // WHICH delivery — the server decided it from the zee's state
                             // (lib/zee-turn.js), and the three do not promise the same thing:
                             // only 'typed' means it is reading this in the session you can watch.
                             const said = r?.delivery === 'resumed'
                               ? 'its turn had ended — the queenzee RESUMED its session with your message as the prompt'
                               : r?.delivery === 'queued'
                                 ? 'it is MID-TURN — QUEUED in its cxell, typed in the moment the turn ends'
                                 : 'typed into its live session';
                             pushToast({ id, kind: 'success', title: `Message sent to ${msgXell.slug}`, onRetry: null,
                               body: r?.attachments?.length ? `${said} · ${r.attachments.length} attachment(s) in its .zee-inbox` : said });
                             setTimeout(() => dismissToast(id), 6000); }} />
        )}
        {/* ♻ SWAP THE ZEE — the console half of `zee swap`. FIRE-AND-FORGET, like the dispatch
            composer: the swap collects the outgoing cage's commits, recreates the cage and spawns a
            zee, which takes seconds, so the modal closes at once and a toast carries the outcome.
            A REFUSAL is the server's own sentence, verbatim — "swap refused" with no reason would
            send a human hunting for a rule (an open landing card, a persona of the wrong type) that
            the answer already named. */}
        {swapXell && (
          <SwapZee xell={swapXell} projectId={projectId} diff={swapXell.diff || null}
                   onClose={() => setSwapXell(null)}
                   onSwap={(payload) => {
                     const x = swapXell;
                     setSwapXell(null);
                     const id = `swap-${x.id}-${Date.now()}`;
                     pushToast({ id, kind: 'progress', title: `Swapping the zee in ${x.slug}…`,
                       body: `collecting its commits, then caging a ${payload.harness} zee on the same branch` });
                     swapXellZee(x.id, payload).then((r) => {
                       updateToast(id, { kind: 'success', onRetry: null,
                         title: `${x.slug} now wears ${r?.harness?.key || payload.harness}`,
                         body: r?.message || 'the incoming zee was briefed that it inherited this xell' });
                       setTimeout(() => dismissToast(id), 9000);
                       refresh();
                     }).catch((e) => {
                       updateToast(id, { kind: 'error', title: `Swap refused · ${x.slug}`,
                         body: e?.message || String(e), onRetry: null });
                       setTimeout(() => dismissToast(id), 14000);
                       refresh();
                     });
                   }} />
        )}
      </section>

      {/* `xells` rides along to BOTH the graph and the wires so the manager↔crew relation is drawn
          from the same fleet list the honeycomb uses (hive/crew.js) — three views, one grouping. */}
      <GraphPane timeline={timeline} xells={xells} orientation={orientation} honeySide={honeySide}
                 hexPosRef={hexPosRef} prodIds={prodIds} expandedId={expandedId} subscribeGeom={subscribeGeom}
                 hoverRef={hoverRef} setHover={setHover} subscribeHover={subscribeHover}
                 showHarness={showHarness} onToggleHarness={() => setShowHarness((s) => !s)}
                 onFlip={() => setHoneySide((s) => (s === 'a' ? 'b' : 'a'))}
                 onReposition={(e) => beginPaneReposition(e, { layoutRef, orientation, honeySide, setSplit })}
                 xource={fleet.xource || null}
                 projectId={projectId || project?.id || null}
                 onXourceChanged={refresh} />

      {/* The wires bridge a commit dot on the graph to its HEXAGON, so they only mean anything while
          the honeycomb is the pane's view: hexPosRef keeps the last positions after the canvas
          unmounts, and drawing to them would hang wires over the board. */}
      {honeyView === 'hive' && (
        <Connectors timeline={timeline} xells={xells} layoutRef={layoutRef} version={version}
                    hexPosRef={hexPosRef} harnessPosRef={harnessPosRef} orientation={orientation} honeySide={honeySide}
                    expandedId={expandedId} prodIds={prodIds} subscribeGeom={subscribeGeom}
                    hoverRef={hoverRef} subscribeHover={subscribeHover} showHarness={showHarness} />
      )}

      <section className="hive-pane panels" style={split != null ? { flex: `${1 - split} 1 0` } : undefined}>
      <div className="content">
      <header className="topbar">
        <div className="proj">
          <span className="k">Project:</span> <b>{project.name}</b>
          <ProjectMenu projects={projects} currentId={projectId || project.id}
                       onSelect={selectProject} onCreate={handleCreate} onDelete={handleDelete}
                       onChanged={loadProjects} />
          <span className="k folder">Folder:</span> <span className="mono">{project.repo_root}</span>
        </div>
        <div className="right">
          {/* GitHub remote: push / PR buttons — only surface when the token allows outbound. */}
          {(fleet?.project?.remote_url) && (
            <span className="gh-btns" title={`GitHub: ${fleet?.project?.remote_url}`}>
              <a className="gh-link" href={fleet?.project?.remote_url} target="_blank" rel="noreferrer"
                 title="Open the GitHub remote in your browser">⑂</a>
              <button className={`gh-btn ${githubOut?.kind === 'pull' && githubOut?.busy ? 'busy' : ''}`}
                      disabled={githubOut?.busy}
                      onClick={doGitHubPull}
                      title="Fetch + fast-forward from the GitHub remote">↓ Pull</button>
              <button className={`gh-btn ${githubOut?.kind === 'commit' && githubOut?.busy ? 'busy' : ''}`}
                      disabled={githubOut?.busy}
                      onClick={doGitHubCommit}
                      title="Commit the xource's dirty work (staged + unstaged tracked changes) on main — then ↑ Push or ⇅ PR">⚑ Commit</button>
              {githubAccessState?.can_push && (
                <button className={`gh-btn ${githubOut?.kind === 'push' && githubOut?.busy ? 'busy' : ''}`}
                        disabled={githubOut?.busy}
                        onClick={doGitHubPush}
                        title={githubAccessState?.push_rule_block
                          ? `⚠ ${githubAccessState.push_rule_block}`
                          : 'Push local main to the GitHub remote (fast-forward only)'}>
                  {githubAccessState?.push_rule_block ? '↑ Push ⚠' : '↑ Push'}</button>
              )}
              {githubAccessState?.can_pr && (
                <button className={`gh-btn ${githubOut?.kind === 'pr' && githubOut?.busy ? 'busy' : ''}`}
                        disabled={githubOut?.busy}
                        onClick={() => doGitHubPR(false)}
                        title="Push a side branch and open a pull request on GitHub">⇅ PR</button>
              )}
              {githubAccessState?.can_pr && (
                <button className={`gh-btn ${githubOut?.kind === 'pr' && githubOut?.busy ? 'busy' : ''}`}
                        disabled={githubOut?.busy}
                        onClick={() => doGitHubPR(true)}
                        title="Open a PR AND merge it into the default branch on GitHub">⇅ PR ⟳</button>
              )}
              {/* The probe ANSWERED and said no: say why, instead of the PR button just vanishing
                  ("I can't do a pull request" with nothing on screen to explain it). */}
              {githubAccessState && !githubAccessState.can_pr && (
                <button className="gh-btn blocked"
                        onClick={() => showAlert(`⇅ PR is unavailable for this project.\n\n${githubAccessState.reason || 'the GitHub token cannot open PRs on this repo'}.`,
                          { title: 'Why can’t I open a pull request?', variant: 'error' })}
                        title={`⇅ PR unavailable — ${githubAccessState.reason || 'the GitHub token cannot open PRs on this repo'}`}>⇅ PR ⚠</button>
              )}
              {githubOut && !githubOut.busy && (
                <a className={`gh-out${!githubOut.pushed && !githubOut.opened && !githubOut.pulled && githubOut.kind !== 'commit' ? ' bad' : ''}`}
                   href={githubOut?.url || null} target="_blank" rel="noreferrer"
                   title={githubOut?.pushed ? 'Pushed successfully'
                     : githubOut?.opened ? (githubOut?.merge?.merged ? 'PR opened & merged' : 'PR opened')
                     : githubOut?.pulled ? (githubOut?.state === 'up-to-date' ? 'Remote already up to date' : 'Pulled from remote')
                     : githubOut?.kind === 'commit' ? (githubOut?.ok ? `Committed ${githubOut?.short || ''} on main — now ↑ Push or ⇅ PR` : (githubOut?.reason || 'commit failed'))
                     : githubOut?.reason || 'result'}>
                  {githubOut?.pushed || githubOut?.pulled ? '✓'
                    : githubOut?.opened ? `#${githubOut?.number || '✓'}`
                    : githubOut?.kind === 'commit' ? (githubOut?.ok ? '✓' : '✗')
                    : '✗'}
                </a>
              )}
            </span>
          )}
          {/* the flip button now lives IN the middle graph pane, opposite the ⎇ branch label */}
          {/* No runtime toggle here: WHICH AI answers a prompt is decided in the composer
              (or by the router on a router-gated fleet), opened from the single "+ prompt" button. */}
          {/* The phone-first mobile chat UI — a same-tab switch to the SAME address under /m, so the
              project (and the node path you are on) survive the hop: /a/b/c → /m/a/b/c. */}
          <a className="cs-mobile"
             href={formatPath({ mobile: true, project: project.name,
                                nodes: pathSegments(workItems, nodePath) })}
             title="Open the phone-first mobile chat UI">📱 Mobile</a>
          {/* Console settings (browser-local): terminal engine xterm↔wterm, etc. Not project setup. */}
          <button type="button" className="cs-gear" data-testid="console-settings-btn"
                  title="Console settings — terminal engine and other browser-local preferences"
                  onClick={() => setShowConsoleSettings(true)}>⚙</button>
          <span className={`conn ${conn}`}>{conn === 'live' ? '● live' : '○ ' + conn}</span>
        </div>
      </header>
      {showConsoleSettings && <ConsoleSettings onClose={() => setShowConsoleSettings(false)} />}

      <div className="statusline" data-testid="statusline">
        {/* FIRST in the line, before anything that starts work: the one control that stops all of it.
            Its own state is also the answer to "why is nothing happening?", which is the question the
            rest of this line cannot answer while the fleet is paused.
            With a project selected, this operates on the PROJECT (project_pause), not the whole fleet. */}
        <FleetPause pause={fleet.project_pause || fleet.pause}
                    projectId={projectId || project.id} onChanged={refresh}
                    pushToast={pushToast} dismissToast={dismissToast} />
        <span className="k">Status:</span>{' '}
        {/* The count is the WHOLE PROJECT (every non-retired xell in the meta-DB, production
            excluded) while the honeycomb draws ONE LEVEL of the work-node tree — so fewer hexagons
            than this is levelling, not a miscount. The title says so, and the "on other levels"
            chip beside it reconciles the two numbers whenever they differ. */}
        <span title={'Counted from the meta-DB: every non-retired xell of this project (production excluded). '
          + '"In use" = working, claimed, idle or awaiting-done. The honeycomb draws one level of the '
          + 'work-node tree, so it can show fewer hexagons than this count — see the "on other levels" chip.'}>
          <b>{status.inUse}</b> of <b>{status.total}</b> xells in use
        </span>
        <span className="sub"> ({status.working} active · {status.ready} ready)</span>
        {otherLevelXells > 0 && (
          <span className="sub" data-testid="level-hidden-xells"
                title={`The honeycomb shows ${levelXellCount} xell hexagon(s) on this level of the work-node tree; `
                  + `the project's other ${otherLevelXells} xell(s) sit on other levels — drill into a node `
                  + `(or use the crumb strip) to see them. The counts on the left are the whole project.`}>
            {' · '}{otherLevelXells} on other levels
          </span>
        )}
        {/* GATEWAY REACHABILITY at the address cages are actually given — a WORD, never a shade, and
            the address is named when it is down. This is the surface that says "the port cages point
            at is closed" instead of making it look like every provider is down. It rides the same
            fleet poll as everything else here (getFleet → gateway_health, the cached verdict of the
            health-monitor's best-effort probe) — no extra request, and a probe failure never fails
            this render (gatewayHealthWord handles unknown/missing state, the chip just says so). */}
        {fleet.gateway_health && (() => {
          const gw = gatewayHealthWord(fleet.gateway_health);
          return (
            <span className={`gateway-health ${gw.kind}`} data-testid="gateway-health" title={gw.why}>
              {' · '}{gw.chip}
            </span>
          );
        })()}
        {/* MESH CONTROL PLANE — is the routing substrate up? Sits beside the gateway chip because
            it is the other half of the same question ("is our own infrastructure answering?"), and
            it is ALWAYS rendered: the point of the card is that a human must not have to already
            suspect the mesh to learn it is gone. Mesh DOWN is an outage (the fleet falls back to
            legacy ports) and renders as a loud danger pill; not-set-up is a quiet neutral chip; up
            is a calm green chip; a read that failed says so muted rather than crying wolf
            (MeshStatus.jsx / meshStatus.js). Click-through opens the queenzee-host machine's Mesh
            panel — the surface that configures and stands the plane up. */}
        <MeshStatusChip machines={fleet.machines}
                        onOpenMesh={(key) => setMeshFocus((f) => ({ key, n: (f?.n || 0) + 1 }))} />
        {/* PROD CLOUDFLARE TUNNEL — online? (TunnelStatus.jsx). Nothing until a token is connected in
            Project setup → Providers; when configured but not online, a ↻ checks again / starts it. */}
        <TunnelStatusChip projectId={projectId || project.id} />

        {/* PUBLIC REACHABILITY — the OTHER HALF of the tunnel chip above, and the only chip that
            asks its question from OUTSIDE: does production answer at the hostnames
            it claims, and is what answers actually our build? A configured tunnel told the console
            nothing until this existed (live 2026-09-24: "tunnel online", no DNS record, route
            origin pointing at a localhost the tunnel container never shared with the webapp). Loud
            only when a CLAIMED hostname is demonstrably not serving production; a LAN site with no
            domains, and a read that failed, both stay quiet (IngressStatus.jsx / ingressStatus.js).
            Click-through opens the project's setup, where ingress is configured. */}
        <IngressStatusChip projectId={projectId}
                           onOpenSite={() => setShowSetup(true)} />

        {/* FLEET-CUMULATIVE BURN — spend only (tokens + $). Remaining provider quotas are the
            SEPARATE "limits" chip below — deliberately not mixed, so the two questions stay clear. */}
        {fleet.fleet_burn?.fleet && (fleet.fleet_burn.fleet.tokens > 0 || fleet.fleet_burn.fleet.cost > 0
            || (fleet.fleet_burn.by_provider || []).length > 0) && (
          <span className="fleetburn" data-testid="fleet-burn"
                title={fleetBurnTitle(fleet.fleet_burn)}>
            {' · '}fleet burn: <b>{fmtTok(fleet.fleet_burn.fleet.tokens)} tok · {fmtUsd(fleet.fleet_burn.fleet.cost)}</b>
            {(fleet.fleet_burn.by_provider || []).length > 0 && (
              <span className="fleetburn-by-provider" data-testid="fleet-burn-by-provider">
                {(fleet.fleet_burn.by_provider || []).map((p) => (
                  <span key={p.provider} className="fleetburn-prov" data-provider={p.provider}
                        title={providerBurnTitle(p)}>
                    {' · '}<span className="fleetburn-prov-name">{p.provider}</span>
                    {' '}<b>{fmtTok(p.tokens)}/{fmtUsd(p.cost)}</b>
                  </span>
                ))}
              </span>
            )}
          </span>
        )}

        {/* The prewarmed-pool knob, right here in the status line so it never hides in project
            settings. Per-machine pool sizes (matrix column headers) replace this project-wide
            target ONLY when a machine is explicitly configured for the project — EITHER knob
            (dev_priority>0 or pool_size>0); a process-runner project needs the QUEENZEE-HOST
            machine configured, since only that row governs it (queenzee/pool.js). With NO
            per-machine config this knob still governs — machine-aware by DEFAULT means the
            pool spends this target on the project's default machine
            (docs/default-machine-pooling-decision-record.md) — so it stays visible. Mirrors
            the server's own reconcileProject branch. */}
        {!(fleet.machines || []).some((m) => m.enabled && (m.dev_priority > 0 || m.pool_size > 0)
            && ((project.manifest?.roles?.server?.runner || project.manifest?.tiers?.spinoff?.runner) !== 'process'
                || m.is_queenzee_host))
          && <PoolTarget pool={fleet.pool} projectId={projectId || project.id} />}
        <AutoApprove project={project} projectId={projectId || project.id} onChanged={refresh} />
        {/* ONE "+ prompt" BUTTON — opens the composer with no pinned harness. The router layer
            (Dispatch.jsx → routerGate) recomposes the prompt and decides provider/model/mode/
            harness itself on a router-gated fleet; on a fleet with no router feature the human
            picks the persona inside the composer. Persona-level policy is enforced there (and in
            Custom deployment), not by a row of per-persona toolbar buttons.

            Visibility is still the token store: no dispatchable ACCOUNT at all → the one honest
            button is "add provider", straight into Project setup. Every account paused → this
            button stays, disabled, carrying the reason — a control that vanishes reads as
            "it disappeared". */}
        {(() => {
          if (!hasAnyAccount(providers)) {
            return (
              <button className="new-prompt-btn" data-testid="add-provider-btn"
                      title="No AI provider connected — add a Claude, Codex, or Kimi token to dispatch zees"
                      onClick={() => { setSetupCreate(false); setNestedProject(null); setShowSetup(true); }}>＋ add provider</button>
            );
          }
          // Whether the single button can be pressed is a pure decision — promptButton() —
          // so it is testable in plain node and every surface that offers "start a zee" agrees.
          const btn = promptButton(providers);
          const why = btn.blocked
            ? btn.blocked
            : 'Compose a prompt and dispatch a zee into a ready xell'
              + (btn.runsOn.length ? `\nruns on: ${btn.runsOn.map((p) => p.label || p.provider).join(', ')}` : '');
          return (
            <button className="new-prompt-btn" data-testid="new-prompt-btn"
                    disabled={!!btn.blocked} title={why}
                    onClick={() => setShowDispatch({})}>
              ＋ prompt
            </button>
          );
        })()}
        {/* ADD A MANAGER ZEE — unlimited, and only from here: a manager coordinates workers, holds
            production READ-ONLY and cannot push to the xource, and `zee dispatch` refuses the role
            so managers can never mint managers. Sits beside the prompt button because it is the
            same act one level up: starting an agent. */}
        {/* It opens the SAME composer the "+ prompt" button does (Dispatch, manager variant) — a
            manager's programme is a prompt, and it used to get a one-line input box. The PERSONA is
            chosen inside it (one manager button for the fleet), and the provider/account/model
            choices follow from that persona's model policy exactly as they do for a worker — the
            composer reads them itself. */}
        <AddManagerButton projectId={projectId || project.id} projectName={project.name}
                          onAdded={refresh} />
        {/* THE WORK TRACKER — tickets in, a plan on a board, a timeline over it — is NOT a button
            here anymore: it is a VIEW of the honeycomb pane, picked with the selector drawn on that
            pane (data-testid="hive-view-board"). One door, where the work is shown. */}
        {/* DELIVERY TELEMETRY — the same altitude as the work tracker, and the other half of the
            same question: the tracker says what work exists, this says how that work is actually
            going (cycle time, rework, what dies, what a landing costs, how long a human takes).
            Read-only, portalled like every other heavyweight surface. */}
        <button className="dt-btn-open" data-testid="delivery-btn"
                title="Open delivery telemetry — cycle time, turn deaths, cost per landing, rework, gate waits"
                onClick={() => setShowDelivery(true)}>◷ delivery</button>
        {showDelivery && (
          <DeliveryTelemetry projectId={projectId || project.id} projectName={project.name}
                             onClose={() => setShowDelivery(false)} />
        )}
        <button className="term-btn" data-testid="term-btn" title="Open queenzee terminal"
                onClick={() => setShowTerm(true)}>▚_</button>
      </div>

      {/* THE BAR — the one thing on the page that can't wait for you to scroll: a zee blocked on a
          human. A pointer, not a copy; clicking a chip expands that xell's flower + action drawer. */}
      <NeedsYouBar xells={xells} links={crewOfFleet} landingByXell={landingByXell} prsFor={prsFor} onJump={setExpandedId}
                   prodBindByXell={prodBindByXell} seedByXell={seedByXell}
                   doneSuggestByXell={doneSuggestByXell}
                   workItemForXell={(id) => xellWorkItem({ id }, workItems)}
                   blockers={projectBlockers} blockersProjectName={project?.name || ''}
                   medicEmergency={medicEmergency} medicDismissals={medicDismissals}
                   onDispatchMedic={handleDispatchMedic}
                   onDismissMedicCall={handleDismissMedicCall}
                   onDismissMedicSuggestion={handleDismissMedicSuggestion}
                   onUndoMedicDismissal={handleUndoMedicDismissal}
                   calls={calledCalls} onDispatchCall={handleDispatchCall}
                   expandedId={expandedId} onDecided={refresh} onDismiss={dismiss} visible={visible} />

      {/* THE MEDIC BAY — its own surface, directly under the needs-you bar (the two answer the same
          question: what is waiting on a human). Medics are NOT xells, so they are in no snapshot and
          no honeycomb; the Bay reads /api/medics itself and hides entirely when no medic exists.
          Clicking a dispatched worker jumps to that worker's REAL hexagon. */}
      <MedicBay medics={medics} onChanged={loadMedics} bump={medicRev} onOpenXell={setExpandedId}
                calls={calledCalls} />

      <LandingPanel landing={orphanLandings} onDecided={refresh} orphanQueues={orphanQueues} />

      {/* PRODUCTION DATA — a zee asking for the live prod database, or for a landed seed file to be
          run on it, plus the receipt of every seed that ran. Live asks render on their xell's chip
          above; this carries the ones with no chip (reaped xell) and the finished receipts. */}
      <ProdAsksPanel bind={(fleet.prod_bind || []).filter((r) => !carded.has(r.xell_id))}
                     seeds={(fleet.prod_seed || []).filter((r) => !carded.has(r.xell_id)
                       || ['seeded', 'failed'].includes(r.status))}
                     onDecided={refresh} />

      {/* VISUAL VERIFICATION — a zee built its webapp and OFFERED the live link to a human in the
          console (a human turned it on at dispatch time). Not a gate: there is nothing to approve,
          only a link to open (or a card to dismiss). The small panel carries every open offer. */}
      <VisualVerifyPanel offers={fleet.visual_verify_offers} onDone={refresh} />

      {/* XOURCE CLEAN-UP — a manager asked for the main checkout to be reset because a mangled
          tree is wedging every landing and ship. A decision (approve → the queenzee cleans) or a
          recent receipt, exactly like the prod-data asks. */}
      <XourceCleanPanel requests={fleet.xource_clean} onDone={refresh} />

      {/* MANAGER MINT — a ROUTER asked for another MANAGER zee (149). The router sees a raw prompt
          before anyone has sized it, so it is the zee that spots a PROGRAMME rather than a task; it
          may ask, and only a human may say yes. Approve → the queenzee adds the manager itself. */}
      <ManagerMintPanel requests={fleet.manager_mint} onDone={refresh} />

      {/* CREDENTIAL INJECTION — the queenzee raised a request (a human rotated an account; a zee
          died on a 401) and a human decides here. Approve → the queenzee injects the current key
          into the named live cages and re-runs the adapter's auth setup. A decision or a recent
          receipt, exactly like xource-clean and the prod-data asks. */}
      <CredentialInjectPanel requests={fleet.credential_inject} onDone={refresh} />

      {/* Production: ship approvals + the prod lock's countdown. Same altitude as landings —
          both are decisions only a human may make, and both block a zee until made. */}
      <ShipPanel shipping={fleet.shipping} prodLock={fleet.prod_lock} shipLogs={shipLogs}
                 refused={fleet.ship_refused} projectId={projectId || project.id} onDecided={refresh}
                 onForwardToZee={(xell, text) => setMsgXell({ ...xell, initialText: text })} />

      {/* THE LANDING PAD — every landing + shipment in one chronological FIFO queue, with the item
          the queenzee is processing right now spinning. A view of the runway, not a decision. */}
      <LandingPad pad={fleet.landing_pad} />

      <BackupsPanel backup={fleet.backup} projectId={projectId || project.id} />

      {/* The inventory as a role × machine MATRIX: one column per machine, so what-runs-where is
          the panel's shape. Chips sit where they RUN; the ⇄ marker says where they compile. */}
      <MachineMatrix machines={fleet.machines} containers={containers}
                     projectId={projectId || project.id}
                     spinoffIsProcess={(project.manifest?.roles?.server?.runner
                       || project.manifest?.tiers?.spinoff?.runner) === 'process'}
                     onMenu={openMenu} onChanged={refresh} meshFocus={meshFocus} />

      {/* The decision UI (held landing / open PR, with Approve/Reject) now renders INLINE under the
          "waiting on you" bar when its chip is clicked — next to nothing else, and the flower on the
          canvas highlights the same xell. No whole-xell drawer at the bottom of the page anymore. */}
      </div>
      </section>
      {showTerm && <Terminal logs={logs} onClose={() => setShowTerm(false)} />}
      {showDispatch && (
        <Dispatch projectId={projectId || project.id} projectName={project.name}
                  onClose={() => setShowDispatch(false)}
                  onDispatch={(payload) => {
                    setShowDispatch(false);
                    // the prompt is cut under the honeycomb level it was written from: the new
                    // work_node becomes a child of the opened node (server default: project root)
                    runDispatch({ ...payload,
                      ...(hiveMode === 'nodes' && nodePath.length
                        ? { parent_work_item: nodePath[nodePath.length - 1].id } : {}) });
                  }} />
      )}
      {/* the + hexagon's MANAGER option — the SAME Dispatch composer, manager variant, that
          AddManagerButton opens; a second door to the same mint. */}
      {showManagerMint && (
        <Dispatch manager projectId={projectId || project.id} projectName={project.name}
                  onClose={() => setShowManagerMint(false)}
                  onDispatch={async (payload) => {
                    setShowManagerMint(false);
                    try {
                      await addManagerZee(payload);
                      refresh();
                      const id = `mgr-${Date.now()}`;
                      pushToast({ id, kind: 'success', title: 'Manager zee added', onRetry: null,
                        body: 'A manager was minted — it will study the project and propose a programme.' });
                      setTimeout(() => dismissToast(id), 6000);
                    } catch (e) { showAlert(e?.message || String(e), { variant: 'error' }); }
                  }} />
      )}
      {/* the + hexagon's PROJECT option: a plain new project at top level; a NESTED project (folder
          confined to the parent's repo_root, git behavior forced) inside a project. `project={null}`
          (setupCreate) puts ProjectSetup in CREATE mode; the nested context rides `nested` so the
          CreateForm can confine and force. The "+ add provider" button keeps setupCreate=false → the
          legacy edit-the-selected-project behaviour. */}
      {showSetup && (
        <ProjectSetup project={setupCreate ? null : project} nested={nestedProject}
                      medicEmergency={medicEmergency} medicDismissals={medicDismissals}
                      onDismissMedicSuggestion={handleDismissMedicSuggestion}
                      onUndoMedicDismissal={handleUndoMedicDismissal}
                      onClose={() => { setShowSetup(false); setNestedProject(null); setSetupCreate(false); }}
                      onChanged={refresh} onSelect={(id) => selectProject(id)} />
      )}
      <Toasts toasts={toasts} onDismiss={dismissToast} />
      <ContainerMenu menu={menu} onClose={() => setMenu(null)}
                     projectName={project.name} onDecommissioned={refresh}
                     onLoadBackup={(c) => setLoadBackupFor(c)}
                     onBackup={runBackupNow}
                     onShell={(c) => setShellFor(c)} />
      {/* docker-exec shell into a container, opened from its chip's context menu */}
      {shellFor && <ContainerTerminal c={shellFor} onClose={() => setShellFor(null)} />}
      {/* Backup selector opened from a db container's "Load backup…" menu item — the same all-backups
          modal the panel uses, but pre-aimed at the container the menu was on so the picked backup
          restores straight into it. */}
      {loadBackupFor && (
        <BackupsModal projectId={projectId || project.id} initialTargetId={loadBackupFor.id}
                      onClose={() => setLoadBackupFor(null)} />
      )}
    </div>
  );
}

// How many ready xells queenzee pre-warms for this project (pool_config.target_ready).
// Takes effect only when the pool maintainer is running (POOL_ENABLED != false).
function PoolTarget({ pool, projectId }) {
  const [n, setN] = useState(pool?.target_ready ?? 0);
  useEffect(() => { setN(pool?.target_ready ?? 0); }, [pool?.target_ready]);
  const set = (v) => {
    const clamped = Math.max(0, Math.min(50, v));
    setN(clamped);
    setPoolTarget(clamped, projectId);
  };
  return (
    <span className="pooltarget"
          title="How many ready (pre-warmed) xells the queenzee keeps in the pool. Requires the pool maintainer running (POOL_ENABLED=true).">
      <span className="k">pool target:</span>
      <button className="step" onClick={() => set(n - 1)} disabled={n <= 0} aria-label="fewer">−</button>
      <b data-testid="pool-target">{n}</b>
      <button className="step" onClick={() => set(n + 1)} aria-label="more">＋</button>
    </span>
  );
}

// Operator policy: auto-approve landings, ships, seeds and auto-DONE. Independent switches —
// landing→main is far lower stakes than shipping→prod or seeding→prod, so they toggle separately.
// Enabling ships/seeds/done asks first (ships and seeds put data/code LIVE, done tears xells down,
// all with no human review). Reads the flags off the project row in the fleet snapshot.
function AutoApprove({ project, projectId, onChanged }) {
  const [busy, setBusy] = useState(false);
  const set = async (field, checked) => {
    if (checked) {
      if (field === 'auto_approve_ship'
        && !(await showConfirm('Auto-approve PRODUCTION ships?\n\nEvery ship request will deploy to prod immediately with NO human review. The queenzee still only builds landed work from main, but nobody signs off per ship.',
          { variant: 'danger', okLabel: 'Enable auto-approve' }))) return;
      if (field === 'auto_approve_seed'
        && !(await showConfirm('Auto-approve PRODUCTION seeds?\n\nEvery seed request will run its SQL against the live production database immediately with NO human reading it. The queenzee still only runs files already on main from server/sql/seeds/, but nobody reviews per seed.',
          { variant: 'danger', okLabel: 'Enable auto-seed' }))) return;
      if (field === 'auto_done'
        && !(await showConfirm('Auto-done xells?\n\nA DONE SUGGESTION from a MANAGER zee will be confirmed immediately with NO human review — marking the task done and tearing that xell down. A worker\'s own `zee done` still needs a human. The reap\'s own guards (e.g. an actively-working xell) still apply.',
          { variant: 'danger', okLabel: 'Enable auto-done' }))) return;
      if (field === 'auto_dispatch_medic'
        && !(await showConfirm('Auto-DISPATCH the medic?\n\nA zee\'s medic call will be dispatched to the medic plane immediately with NO human click — the same call that would otherwise park as a CALLED emergency for a human to dispatch from the ⛑ panel. It goes through the SAME dispatch seam as the ⛑ button (same refusals, and still nothing for a call that already has a live medic).',
          { variant: 'danger', okLabel: 'Enable auto-dispatch' }))) return;
    }
    setBusy(true);
    try { await updateProject(projectId, { [field]: checked }); onChanged?.(); }
    catch (e) { showAlert('Auto-approve change failed: ' + e.message, { variant: 'error' }); }
    finally { setBusy(false); }
  };
  const Switch = ({ field, label, title, danger }) => (
    <label className={`autoappr${project?.[field] ? ' on' : ''}${danger ? ' danger' : ''}`} title={title}>
      <input type="checkbox" checked={!!project?.[field]} disabled={busy}
             data-testid={`auto-${field}`} onChange={(e) => set(field, e.target.checked)} />
      {label}
    </label>
  );
  return (
    <span className="autoappr-group" data-testid="auto-approve">
      <span className="k">auto-approve:</span>
      <Switch field="auto_approve_land" label="landings"
              title="Automatically approve every push to main — the landing gate lets it through with no human review." />
      <Switch field="auto_approve_ship" label="ships" danger
              title="Automatically approve every production ship — code goes LIVE with no human review (still built from landed main)." />
      <Switch field="auto_approve_seed" label="seeds" danger
              title="Automatically approve every production seed — SQL runs on the LIVE database with no human reading it (still only files already on main, from server/sql/seeds/)." />
      <Switch field="auto_done" label="done" danger
              title="Automatically confirm a MANAGER's done suggestion — the xell is marked done and torn down with no human review (a worker's own `zee done` still needs a human)." />
      <Switch field="auto_dispatch_medic" label="medics" danger
              title="Automatically DISPATCH the medic for a zee's medic call that has no live medic to attach to — the call no longer parks as a CALLED emergency for a human click. Same dispatch seam and refusals as the ⛑ button." />
    </span>
  );
}

// Hand a custom-scheme URL (e.g. claude://resume?session=…) to the OS protocol handler.
// Using an anchor click instead of window.open avoids leaving a blank about:blank tab,
// and unlike setting window.location it never unloads this single-page app.
function openProtocol(url) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Confirm-and-tear-down. Goes through the task when there is one; otherwise reaps the xell
// directly — a xell can legitimately have no task row (a dispatched zee that reported done), and
// gating the only teardown button on task_id stranded those forever. Extracted from the drawer
// card so the flower toolbar's "mark done" runs the EXACT same confirm flow, not a second one that
// could drift out of sync with what it warns about.
async function markXellDone(x, diff, onDone, ctx = {}) {
  // ctx = { landing, prs, ship } — the card has these in scope and passes them so the "in use"
  // gate below can fire; the flower toolbar calls with none, which just degrades to inUse=0.
  const { landing, prs, ship, workItem } = ctx;
  // Teardown deletes the worktree AND the branch, so anything not landed on main dies with it.
  // Spell out exactly what is at stake BEFORE asking — a generic "cannot be undone" let a single
  // click destroy a working xell that had an uncommitted file in it.
  const unlanded = diff && (diff.ahead > 0 || diff.dirty > 0);
  // A xell awaiting a human decision (a held landing, an open PR into it, or an in-flight ship)
  // is NOT idle — decommissioning it throws that decision away, and a shipping xell holds prod.
  // Treat any of these as "in use": warn hard and demand the same typed-name confirmation as
  // unlanded work. (The reaper withdraws open ships and refuses one it is actively deploying —
  // this stops the click before it gets there.)
  const heldLanding = (landing || []).filter((r) => r.status === 'pending').length;
  const openPr = (prs || []).filter((r) => r.status === 'pending').length;
  const pendingShip = ship && ['pending', 'approved', 'shipping'].includes(ship.status) ? ship.status : null;
  const inUse = heldLanding + openPr > 0 || !!pendingShip;
  const inUseText = inUse
    ? `\n\n⚠ THIS XELL IS WAITING ON A DECISION:\n` +
      (heldLanding ? `   • ${heldLanding} landing held for approval\n` : '') +
      (openPr ? `   • ${openPr} open PR into this xell\n` : '') +
      (pendingShip ? `   • a production ship is ${pendingShip}${pendingShip !== 'pending' ? ' (may hold the prod lock)' : ''}\n` : '') +
      `   Tearing it down cancels that.\n`
    : '';
  const atStake = unlanded
    ? `\n\n⚠ THIS XELL HAS WORK THAT IS NOT ON MAIN:\n` +
      (diff.ahead > 0 ? `   • ${diff.ahead} commit(s) not landed on main\n` : '') +
      (diff.dirty > 0 ? `   • ${diff.dirty} uncommitted file(s) in the worktree\n` : '') +
      `   This work will be PERMANENTLY LOST.\n`
    : (inUse ? '' : '\n\n(Nothing unlanded — its work is already on main.)\n');
  // ACTIVE = a zee is still in there; the server needs `force` to touch it. It is NOT, on its own,
  // a reason for more friction: marking done is the human's job (House rule 4), and a live zee
  // whose work is already on main loses nothing when it goes — you just restart it.
  const active = !!x.zee_id && (x.cli_active === true || ['spawning', 'online', 'working'].includes(x.zee_status));
  // THE WORK ITEM IS A SEPARATE DECISION, AND IT IS ASKED FIRST — ALWAYS. Tearing the xell down says
  // nothing about whether the task/activity it carried is finished, and the card's own status is not
  // an answer either (a zee may have closed it — that is its claim, not the human's decision). So
  // the human answers Yes/No for every task/activity, open or closed; Cancel stops the whole
  // mark-done with nothing touched. The answer is APPLIED only after the teardown succeeds
  // (markDone and reapXell both THROW on a refusal): Yes closes an open card, No reopens a closed one.
  let itemAnswer = null;
  if (shouldAskWorkItemDone(workItem)) {
    itemAnswer = await showChoice(workItemDoneQuestion(workItem, x.slug),
      { title: `Is the ${workItem.kind} completed?`, choices: workItemChoices(workItem), cancelLabel: 'Cancel' });
    if (!itemAnswer) return;   // neither answer — stop; nothing torn down, the card untouched
  }
  const itemTo = workItemStatusFor(workItem, itemAnswer);
  const taskLine = workItemTeardownLine(workItem, itemAnswer);
  const ok = await showConfirm(
    `${x.task_id ? 'Mark done' : 'Decommission'} "${x.slug}"?` + taskLine +
    (active ? `\n\nIts zee is still ${x.zee_status}${x.cli_active ? ' (really active)' : ''} — this kills the agent mid-task.\n` : '') +
    inUseText +
    atStake +
    `\nThis removes its worktree, branch, and per-xell containers, and decommissions its zee` +
    `${x.holds_prod_lock ? ' (it currently HOLDS the prod lock)' : ''}.\nThis cannot be undone.`,
    { variant: 'danger', okLabel: x.task_id ? 'Mark done' : 'Decommission' });
  if (!ok) return;
  // The hard gate — a typed-name confirmation — fires whenever something real is at stake:
  //   • a LIVE zee is in there (active): a claimed xell with a running agent must never go on a
  //     single click — that exact accident (a live claimed xell reaped) is why this gate exists;
  //   • unlanded work that would be LOST;
  //   • a pending decision (landing/PR/ship) that would be CANCELLED.
  // A clean, idle/pooled xell with none of these still costs only the single confirm above.
  if (unlanded || inUse || active) {
    const typed = await showPrompt(
      `"${x.slug}" is not safe to remove without confirmation:\n` +
      (active ? `  • its zee is still ${x.zee_status}${x.cli_active ? ' (really active)' : ''} — this kills it mid-task\n` : '') +
      (diff?.ahead > 0 ? `  • ${diff.ahead} commit(s) not landed\n` : '') +
      (diff?.dirty > 0 ? `  • ${diff.dirty} uncommitted file(s)\n` : '') +
      (heldLanding ? `  • ${heldLanding} landing held for approval\n` : '') +
      (openPr ? `  • ${openPr} open PR\n` : '') +
      (pendingShip ? `  • a production ship is ${pendingShip}\n` : '') +
      (taskLine ? `${taskLine.trim()}\n` : '') +
      `\nProceeding is irreversible. To confirm, type: done`,
      { variant: 'danger', placeholder: 'type: done', okLabel: 'Confirm', title: 'Type to confirm' });
    if ((typed || '').trim().toLowerCase() !== 'done') { if (typed !== null) showAlert('Not confirmed — type "done" to proceed. Nothing was touched.'); return; }
  }
  try {
    const r = x.task_id ? await markDone(x.task_id, 'mark', active) : await reapXell(x.id, 'human-cleanup', active);
    if (itemTo) {
      try { await patchWorkItem(workItem.id, { status: itemTo, actor: 'human@console' }); }
      catch (e) {
        showAlert(`"${x.slug}" was retired, but its ${workItem.kind} “${workItem.title}” could NOT be set to ${itemTo}:\n\n`
          + `${e?.message || e}\n\nSet it from its node in the honeycomb, or on the board.`, { variant: 'error' });
      }
    }
    // The xell is retired either way, but don't let a half-teardown pass as clean: if the folder
    // survived (something still holds it open — usually the zee's own session), say so.
    const orphan = r?.orphaned_worktree || r?.reap?.orphaned_worktree;
    if (orphan) {
      showAlert(`"${x.slug}" was retired, but its worktree could NOT be removed:\n\n${orphan}\n\n` +
            `Something still has it open — usually that zee's session in Claude Code. ` +
            `Close the session, then run Clean up again.`, { variant: 'error' });
    }
    onDone();
  } catch (err) { showAlert('Cleanup failed: ' + (err?.message || err), { variant: 'error' }); }
}

// XellCard — the old whole-xell DOM card — was DELETED (TKT-29-3AB6). It was the
// fleet's pre-canvas view: 330 lines of complete-looking UI that nothing rendered, tree-shaken out
// of the production bundle, still collecting tickets (the crew cue #28) aimed at a surface a human
// never met. The flower (HiveCanvas) is the fleet view now. A DOM alternative for accessibility is
// ticket #41, and it will be DESIGNED there rather than this code resurrected. The helpers that
// existed only to serve the card (BuildAllButton, DeviceSlot, shipState, XourceActions, SourceRow,
// Row, shortSid, base, and the dead api.js wrappers that only it called — attachXellDevice,
// detachXellDevice, revealWorktree) went with it; the shared ones it also touched (crewLinks,
// CrewChip, the harness-health words, markXellDone, ZeeTerminal, PrCard, LandCard…) are still used
// by the honeycomb, the wires, the graph and the waiting-on-you bar.
// One line at the top of the page naming every xell that is waiting on a human. Clicking a chip
// EXPANDS that xell's flower (highlighting it on the canvas) AND drops its decision card(s) — the
// held landing / open PR, with the Approve/Reject buttons — inline right below the bar, so the
// judgement is made next to its own commits without hunting for a card at the bottom of the page.
function NeedsYouBar({ xells, links, landingByXell, prsFor, onJump, expandedId, onDecided, onDismiss, visible,
                       prodBindByXell = {}, seedByXell = {}, doneSuggestByXell = {}, workItemForXell = () => null,
                       blockers = [], blockersProjectName = '', medicEmergency = [],
                       medicDismissals = [],
                       onDispatchMedic = null, onDismissMedicCall = null,
                       onDismissMedicSuggestion = null, onUndoMedicDismissal = null,
                       calls = [], onDispatchCall = null }) {
  // A PROJECT's blockers are a decision on the bar WITHOUT a xell to key it on — the pool stopped
  // filling the pair, so there may be no waiting xell at all (which is exactly why this needed a
  // line of its own). They get a sibling open state and their own dispatch spinner, not the
  // xell-chip machinery.
  const [blockersOpen, setBlockersOpen] = useState(false);
  const [dispatching, setDispatching] = useState(null);
  const projectLabel = blockersProjectName || 'this project';
  // A CALLED medic call is an emergency even with no condition blockers (medic_call, 251): the
  // server folds it into fleet.medic_emergency as source:'called', and the bar must show it with a
  // dispatch button — a human dispatches; nothing auto-spawns.
  const calledCalls = medicEmergency.filter((e) => e.source === 'called');
  const waiting = xells.map((x) => {
    const held = (landingByXell[x.id] || []).filter((r) => r.status === 'pending').length;
    const prs = (prsFor(x) || []).filter((r) => r.status === 'pending').length;
    // A zee's TEND ping: it asked for a human in the console. No approve/reject — the chip just
    // takes you to it; the zee (or you) clears the tend once handled.
    //
    // Read from x.tend, NOT from hive_status. The hexagon pill can only show ONE word, so any newer
    // signal that outranks tend there (the env alert, #44) would have silently emptied this line of
    // a tend that is still open — the bar and the pill answer different questions, and the bar's is
    // "everything waiting on you", not "the single most urgent thing".
    const tend = x.tend?.open ? 1 : 0;
    // ENV RECONCILE FAILED on a LIVE xell (#44): the queenzee refused to write this xell's
    // .zeehive.env and the zee kept running on the old one. Nobody in the xell raised it and nobody
    // in the xell can clear it, so if it is not on this line it is on no line at all — which is the
    // entire bug: the only previous signal was one line in a boot digest.
    const envAlert = x.env_alert?.open ? 1 : 0;
    const envWhy = envAlert ? (x.env_alert?.reason || null) : null;
    const envFull = envAlert ? (x.env_alert?.full || x.env_alert?.reason || null) : null;
    // …and WHY: the brief reason the zee gave when it raised the tend (fleet: x.tend.reason). The
    // whole point of being called is knowing what you were called for — without it this line could
    // only say "somebody wants you", and the human had to open the session to find out what for.
    const tendWhy = tend ? (x.tend?.reason || null) : null;
    // …and the WHOLE thing, when the brief line is only its head. The chip stays one line (it has
    // no room), but the opened ask must be readable in full: a tend clipped to "…re-tasking a
    // manager wi…" with the rest nowhere is barely better than no reason at all.
    const tendFull = tend ? (x.tend?.full || x.tend?.reason || null) : null;
    // PROD DATA: "bind me to the production database" / "run this landed seed file on production".
    // These are held gates exactly like a landing — the zee cannot proceed until a human answers —
    // so they belong in the one line that says who is waiting on you.
    const bind = (prodBindByXell[x.id] || []).filter((r) => r.status === 'pending').length;
    const seed = (seedByXell[x.id] || []).filter((r) => r.status === 'pending').length;
    // A manager suggested this xell is done. It is a real decision waiting on a human — and the only
    // one raised by another AGENT, so if it were not counted here nobody would ever answer it.
    const doneSug = (doneSuggestByXell[x.id] || []).filter((r) => r.status === 'pending').length;
    // A landing that HOLDS THE RUNWAY with zees queued behind it, after a human already approved it and
    // nothing landed (#11 gap 2). It is not "awaiting approval", so nothing counted it — and if it was
    // also dismissed it was on no screen at all, while the queue behind it waited on a card that had
    // been hidden. It is the one approved landing that genuinely waits on a human: decide it, or let
    // the zee withdraw it. Pending occupants are already counted as `held`.
    const blocking = (landingByXell[x.id] || []).filter((r) => r.status === 'approved' && holdsRunway(r));
    const blocked = blocking.length;
    const blockedBy = blocking[0]?.holders || 0;
    return { x, held, prs, tend, tendWhy, tendFull, envAlert, envWhy, envFull,
      bind, seed, doneSug, blocked, blockedBy,
      // envAlert is APPENDED rather than slotted in beside tend: test/prod-asks-console.test.mjs
      // pins the head of this sum literally (`n: held + prs + tend + bind + seed`) to prove a
      // prod-only ask still reaches this line, and a new term in the middle breaks that reading
      // without breaking anything real. Order in a sum is arbitrary; that assertion is not.
      n: held + prs + tend + bind + seed + doneSug + blocked + envAlert };
  }).filter((w) => w.n > 0);
  if (!waiting.length && !blockers.length && !calledCalls.length) return null;

  const go = (id) => { setBlockersOpen(false); onJump?.(id === expandedId ? null : id); };  // click the open one again to collapse
  const open = waiting.find((w) => w.x.id === expandedId);
  // One ⛑ click: hand the condition to the App-level dispatcher (progress toast + refresh) and spin
  // this row while the manager zee spawns. Refusals are toasted by the dispatcher; the catch here
  // just clears the spinner (the throw is swallowed so nothing silently proceeds on a refusal).
  const dispatchOne = async (c) => {
    if (!onDispatchMedic || dispatching) return;
    setDispatching(c.id);
    try { await onDispatchMedic(c); }
    catch { /* the dispatcher's error toast already told the human why */ }
    finally { setDispatching(null); }
  };
  // A CALLED emergency dispatches FROM THE CALL (brief = the zee's own words + evidence).
  const dispatchCallOne = async (c) => {
    if (!onDispatchCall || dispatching) return;
    setDispatching(c.id);
    try { await onDispatchCall(c); }
    catch { /* the dispatcher's error toast already told the human why */ }
    finally { setDispatching(null); }
  };
  // The Dismiss controls — a human can say NO to each of the three ask-places. A CALL is DECLINED
  // (note → the calling zee); an INFRA/condition suggestion is fingerprinted (same fault hides,
  // a different fault re-raises). All App-level: they own the prompt + toast + refresh.
  const dismissCallOne = (c) => { if (onDismissMedicCall) onDismissMedicCall(c); };
  const dismissInfraOne = (e) => { if (onDismissMedicSuggestion) onDismissMedicSuggestion('xell', e.xell_id, e.why, e.slug); };
  const dismissCondOne = (c) => { if (onDismissMedicSuggestion) onDismissMedicSuggestion('condition', c.id, String(c.body || ''), 'this condition'); };
  const undoOne = (d) => { if (onUndoMedicDismissal) onUndoMedicDismissal(d); };
  // pending decisions, PLUS an approved landing that is wedging the runway — that one is a decision
  // again (see `blocked` above), and holdsRunway is why it survives `visible` even when dismissed.
  const landings = open
    ? visible(landingByXell[open.x.id]).filter((r) => r.status === 'pending' || holdsRunway(r)) : [];
  const prs = open ? visible(prsFor(open.x)).filter((r) => r.status === 'pending') : [];
  const binds = open ? (prodBindByXell[open.x.id] || []).filter((r) => r.status === 'pending') : [];
  const seeds = open ? (seedByXell[open.x.id] || []).filter((r) => r.status === 'pending') : [];
  const doneSugs = open ? (doneSuggestByXell[open.x.id] || []).filter((r) => r.status === 'pending') : [];

  return (
    <section className="needsyou">
      <div className="ny-row">
        <span className="ny-t">⚠ waiting on you:</span>
        {/* THE MEDIC EMERGENCY — FIRST, ahead of every xell. The medic is EMERGENCY RESPONSE, so
            this chip (and the ⛑ dispatch buttons behind it) render ONLY while a LIVE ZEE is
            actually blocked by an infra fault (fleet.medic_emergency — failing db preflight,
            failing provision proof, an INFRA-classed build failure) OR a zee CALLED for a medic in
            its own words (medic_call, 251 — source 'called', an emergency by definition). The
            conditions list alone is NOT a reason to render it: a condition is information, and a
            bar full of ticket-shaped medic cards trains eyes to skip the one that is a real
            emergency (the follow-up directive, 2026-09-02). An infra dispatch still needs a
            condition LINE to brief the medic with; a CALLED emergency briefs the medic from the
            call, so no condition line is needed for it. */}
        {medicEmergency.length > 0 && (blockers.length > 0 || calledCalls.length > 0) && (
          <button key="__proj-blockers__" className={`ny-chip proj${blockersOpen ? ' active' : ''}`}
                  onClick={() => { setBlockersOpen((v) => !v); if (expandedId) onJump?.(null); }}
                  title={`${medicEmergency.length} zee(s) on ${projectLabel} need the ⛑ medic (${medicEmergency.map((e) => e.slug).join(', ')}). Click to review and dispatch a medic (a meta-plane loop, not a xell).`}>
            ⚠ {projectLabel}
            <span className="ny-n">{medicEmergency.length} zee{medicEmergency.length === 1 ? '' : 's'} · ⛑ medic</span>
          </button>
        )}
        {waiting.map((w) => (
          <button key={w.x.id} className={`ny-chip ${w.x.id === expandedId ? 'active' : ''}`} onClick={() => go(w.x.id)}
                  title={`${[w.held && `${w.held} landing held`, w.prs && `${w.prs} PR`, w.bind && 'wants the PRODUCTION database', w.seed && 'wants production SEEDED', w.blocked && `an APPROVED landing is holding the runway with ${w.blockedBy} zee(s) queued behind it — it never landed`, w.tend && `tend (needs a human)${w.tendFull ? `: ${w.tendFull}` : ''}`, w.envAlert && `.zeehive.env could NOT be reconciled and a zee is live in it${w.envFull ? `: ${w.envFull}` : ''}`].filter(Boolean).join(' · ')} — click to review`}>
            {w.x.slug}
            {/* WHOSE crew is asking. A held landing from a crew member is a different decision from one
                by a lone xell — there is an agent whose plan it belongs to — and this line was the one
                place a human meets that ask. Same words as the card and the canvas (hive/crew.js). */}
            {links && <CrewChip x={w.x} links={links} />}
            <span className="ny-n">{[
              w.held > 0 && `${w.held} landing${w.held === 1 ? '' : 's'}`,
              w.prs > 0 && `${w.prs} PR${w.prs === 1 ? '' : 's'}`,
              w.bind > 0 && '⚠ wants PROD DB',
              w.seed > 0 && `⚠ seed prod (${w.seed})`,
              w.doneSug > 0 && '⬢ manager says done',
              w.blocked > 0 && `⛔ holds the runway${w.blockedBy ? ` · ${w.blockedBy} queued` : ''}`,
              w.tend > 0 && `🖐 tend${w.tendWhy ? `: ${clip(w.tendWhy, 60)}` : ''}`,
              w.envAlert > 0 && `⚠ env NOT reconciled${w.envWhy ? `: ${clip(w.envWhy, 60)}` : ''}`,
            ].filter(Boolean).join(' · ')}</span>
          </button>
        ))}
      </div>
      {open && (
        <div className="ny-decision">
          {landings.map((r) => <LandCard key={r.id} req={r} onDone={onDecided} onDismiss={onDismiss} />)}
          {prs.map((r) => <PrCard key={r.id} req={r} onDone={onDecided} onDismiss={onDismiss} />)}
          {binds.map((r) => <ProdBindCard key={r.id} req={r} onDone={onDecided} />)}
          {seeds.map((r) => <SeedCard key={r.id} req={r} onDone={onDecided} />)}
          {doneSugs.map((r) => <DoneSuggestionCard key={r.id} req={r} onDone={onDecided} workItem={workItemForXell(open.x.id)} />)}
          {open.tend > 0 && landings.length === 0 && prs.length === 0 && binds.length === 0
            && seeds.length === 0 && doneSugs.length === 0 && (
            <div className="ny-note">🖐 <b>{open.x.slug}</b> raised a <b>tend</b> — its zee asked for a human
              {open.tendFull ? <>: <b className="ny-why">{open.tendFull}</b></> : ' (it gave no reason)'}.
              {' '}Open its session for the detail; it clears when the zee reports working or runs <code>zee tend --clear</code>.</div>
          )}
          {/* The env alert's opened form. Unconditional on the other cards, unlike the tend note
              above: this one is not a request competing for the same slot, it is a statement about
              the machine underneath a xell that may ALSO have a landing held. There is no button
              because there is nothing here a click can decide — the fix is to re-point the xell's
              database, and the next reconcile lowers it by itself. */}
          {open.envAlert > 0 && (
            <div className="ny-note" data-testid="env-alert-note">⚠ <b>{open.x.slug}</b>: the queenzee could
              {' '}<b>NOT reconcile its .zeehive.env</b>, and a zee is live in it — so it is still running on
              whatever that file already said
              {open.envFull ? <>: <b className="ny-why">{open.envFull}</b></> : ' (no reason was recorded)'}.
              {' '}{open.x.env_alert?.count > 1
                ? `Reported on ${open.x.env_alert.count} reconciles, first seen ${fmtAgo(open.x.env_alert.since)}.`
                : 'Reported on the last reconcile.'}
              {' '}Nothing was rewritten — changing a running zee's DSN underneath it is the more dangerous act.
              {' '}Fix the cause (usually: re-point this xell&apos;s database) and the next reconcile clears this;
              the zee cannot.</div>
          )}
        </div>
      )}
      {/* The MEDIC EMERGENCY's opened form — sibling to the xell decision above. Gated the same
          way as its chip: it exists ONLY while a live zee is blocked (medicEmergency non-empty).
          It leads with WHO is blocked and WHY (the emergency), then the condition lines a medic
          can be briefed with; the CODE fact is excluded at the call site, matching ProjectSetup. */}
      {blockersOpen && medicEmergency.length > 0 && (
        <div className="ny-decision" data-testid="ny-medic-decision">
          <div className="ny-blocked-zees" data-testid="ny-blocked-zees">
            {medicEmergency.map((e) => (
              <div key={e.xell_id} className="ny-blocker-head">
                <b>⛔ {e.slug}</b>{e.zee_name ? ` (${e.zee_name})` : ''}
                <span className="pc"> — {e.why}</span>
                {/* A CALLED emergency is declined on its own card below (a declined call says why to the
                    calling zee). An INFRA suggestion has no row and no zee to answer to — dismissing it
                    hides THIS fault by its fingerprint; a different fault re-raises by itself. */}
                {e.source !== 'called' && (
                  <button type="button" className="pill pill-ghost"
                          onClick={() => dismissInfraOne(e)}
                          title="Dismiss this suggestion: the same infra fault stops nagging you (a different fault re-raises by itself). The zee stays blocked and NOTHING is dispatched — dismissing hides the ask, it does not fix the fault. Undo is on the dismissed line below.">
                    ✕ Dismiss
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="ny-note" data-testid="ny-medic-note">
            {calledCalls.length > 0
              ? <>The zee{calledCalls.length === 1 ? ' above' : 's above'} <b>called the ⛑ medic in its own
                  words</b> on <b>{projectLabel}</b> — a CALLED emergency, an emergency by definition. The
                  <b> ⛑ medic</b> is <b>not a zee in a xell</b>: a loop on the <b>meta plane</b> (no worktree,
                  no cage, no land gate). Dispatching from a call briefs it <b>from the call</b> (the zee&apos;s
                  own words + the infra evidence stamped at call time). <span className="ny-why">Nothing
                  auto-spawns — a human dispatches; the answer goes back to the calling zee as a message.</span></>
              : <>The zee{medicEmergency.length === 1 ? ' above is' : 's above are'} <b>blocked by an infra
                  fault</b> on <b>{projectLabel}</b> — this is the medic&apos;s emergency. The <b>⛑ medic</b>
                  {' '}is <b>not a zee in a xell</b>: it is a loop on the <b>meta plane</b> (the queenzee&apos;s own
                  process — no worktree, no cage, no land gate). Briefed with the line verbatim and this project
                  as its target, it reads the <b>whole meta-DB</b>, <b>writes this project&apos;s config rows</b>
                  {' '}— machines, pools, manifest cache, shared dev db — on a GRANT-scoped postgres role, and
                  dispatches a real Zeehive worker only when the fix needs <b>code</b>. It sees Zeehive&apos;s source
                  read-only and never touches another project&apos;s code. <span className="ny-why">Nothing
                  auto-spawns — watch it in the ⛑ Medic Bay; delete the line once it confirms the pair builds again.</span></>}
          </div>
          {calledCalls.map((c) => (
            <div key={c.call_id} className="ny-blocker ny-called" data-testid={`ny-called-${c.call_id}`}>
              <div className="ny-blocker-head">
                <span className="ny-blocker-date">[<b>{String(c.created_at || '').slice(0, 10)}</b>]</span>
                <b>⛑ {c.slug}</b>{c.zee_name ? ` (${c.zee_name})` : ''}
                <span className="pc"> · {c.kind || 'other'} call{Array.isArray(c.evidence) && c.evidence.length ? ` · ${c.evidence.length} evidence item${c.evidence.length === 1 ? '' : 's'}` : ' · no infra evidence'}</span>
                <button type="button" className="pill" disabled={!!dispatching}
                        onClick={() => dispatchCallOne(c)}
                        title="Dispatch the medic FROM THE CALL (the zee's own words + evidence brief the loop). Nothing auto-spawns — this click is the dispatch.">
                  {dispatching === c.call_id ? '⛑ dispatching…' : '⛑ Dispatch medic'}
                </button>
                <button type="button" className="pill pill-ghost"
                        onClick={() => dismissCallOne(c)}
                        title="DECLINE the call — a note is required and is sent back to the calling zee as a message (exactly how the medic's own decline reads). The call closes 'declined'. It does NOT dispatch a medic and does not fix the underlying fault.">
                  ✕ Decline
                </button>
              </div>
              <div className="ny-blocker-body">{c.reason}</div>
              {Array.isArray(c.evidence) && c.evidence.length > 0 && (
                <div className="ny-called-evidence">
                  {c.evidence.map((ev, i) => (
                    <div key={i} className="ny-called-ev">[{ev.trust}] {ev.label}: {String(ev.detail || '').slice(0, 300)}</div>
                  ))}
                </div>
              )}
            </div>
          ))}
          {blockers.map((c) => (
            <div key={c.id} className="ny-blocker" data-testid={`ny-blocker-${c.id}`}>
              <div className="ny-blocker-head">
                <span className="ny-blocker-date">[<b>{String(c.updated_at || c.created_at || '').slice(0, 10)}</b>]</span>
                <button type="button" className="pill" disabled={!!dispatching}
                        onClick={() => dispatchOne(c)}
                        title="Dispatch the medic (a meta-plane loop — no xell, no cage) to fix this project's meta-DB config so the machine×project pair stops being broken">
                  {dispatching === c.id ? '⛑ dispatching…' : '⛑ Dispatch medic'}
                </button>
                <button type="button" className="pill pill-ghost"
                        onClick={() => dismissCondOne(c)}
                        title="Dismiss this suggestion: the same condition text stops nagging you (a changed condition re-raises by itself). Nothing is dispatched and the condition line is NOT deleted — dismissing hides the ask, it does not fix the fault. Undo is on the dismissed line below.">
                  ✕ Dismiss
                </button>
              </div>
              <div className="ny-blocker-body">{c.body}</div>
            </div>
          ))}
          {/* Muted way back: every dismissal in THIS panel session. Only rows whose fingerprint still
              matches what would be shown are live (fleet marks them _active), so this line is exactly
              the currently-silenced suggestions — and each UNDO deletes that one row, making the ask
              come back on the next refresh. Hiding a real emergency with no way back is a footgun. */}
          {medicDismissals.length > 0 && (
            <div className="ny-dismissed" data-testid="ny-medic-dismissed">
              <span className="ny-dismissed-label">✕ {medicDismissals.length} dismissed</span>
              {medicDismissals.map((d) => (
                <span key={d.id} className="ny-dismissed-one" title={`Dismissed ${d.dismissed_at ? fmtAgo(d.dismissed_at) : ''} by ${d.dismissed_by || 'a human'}. This hides only the exact text shown — a different fault re-raises by itself.`}>
                  <b>{d.display || d.target_id}</b>
                  {d.reason ? <span className="ny-why"> — {String(d.reason).slice(0, 80)}</span> : null}
                  <button type="button" className="undolink" onClick={() => undoOne(d)}>UNDO</button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// A PR waiting on THIS xource. It renders on the card being ASKED — production for work aimed at
// main, a parent xell for a child's work — because the side receiving the code is the side that
// decides to take it.
function PrCard({ req, onDone, onDismiss }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(true);
  const commits = Array.isArray(req.commits) ? req.commits : [];
  const stat = req.stat || {};

  const accept = async () => {
    if (!(await showConfirm(
      `Accept ${req.xell_slug}'s PR into ${(req.ref || '').replace('refs/heads/', '')}?\n\n`
      + `This fast-forwards to ${String(req.new_sha).slice(0, 10)} — the exact commit listed here. `
      + `It cannot pull in anything you haven't read: if it is no longer a fast-forward, it is `
      + `refused rather than merged.`, { okLabel: 'Accept PR' }))) return;
    setBusy(true); setErr(null);
    try {
      const r = await acceptPull(req.id);
      if (r?.ok === false) setErr(r.reason || 'refused');
      else onDone?.();
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className={`land-card pr${open ? '' : ' mini'}`}>
      <div className="land-head">
        <button className="land-toggle" onClick={() => setOpen((v) => !v)}
                title={open ? 'Collapse' : 'Show the commits'} aria-expanded={open}>
          {open ? '▾' : '▸'}
        </button>
        <span className="land-what">
          <b>{req.xell_slug || 'a xell'}</b> asks to land into{' '}
          <b>{(req.ref || '').replace('refs/heads/', '')}</b>
        </span>
        {/* No ✕ while it is pending: an unanswered PR is somebody waiting on you. Collapse it if it
            is in the way — that keeps it on the card, which a dismiss would not. */}
      </div>
      {!open ? (
        <div className="land-mini">
          {String(req.new_sha).slice(0, 10)} · {commits.length} commit{commits.length === 1 ? '' : 's'} · awaiting your Accept
        </div>
      ) : (
        <>
          <div className="land-meta">{String(req.new_sha).slice(0, 10)}</div>
          {/* Same as a held landing: the stat opens the patch you are being asked to accept. */}
          <button className="land-stat difflink" data-testid="pr-diff"
                  title="Read the diff — the exact lines this PR would bring in"
                  onClick={(e) => {
                    e.stopPropagation();
                    showDiff({ kind: 'land', landId: req.id,
                      title: `${req.xell_slug || 'a xell'} → ${(req.ref || '').replace('refs/heads/', '')}`,
                      subtitle: `PR · ${String(req.new_sha).slice(0, 10)} · ${commits.length} commit${commits.length === 1 ? '' : 's'}` });
                  }}>
            {commits.length} commit{commits.length === 1 ? '' : 's'}
            {stat.files != null && <> · {stat.files}f <span className="ins">+{stat.insertions}</span>/<span className="del">−{stat.deletions}</span></>}
            <span className="difflink-hint">view diff</span>
          </button>
          <ul className="land-commits">
            {commits.slice(0, 8).map((c) => (
              <li key={c.short}>
                <code>{c.short}</code> {c.subject}{' '}
                <span className="land-author">{c.author}</span>
                {c.door && <span className="land-door" title={`committer: ${c.committer || ''} <${c.committer_email || ''}>`}>
                  · {c.door}{c.committer && c.door !== c.committer ? ` / ${c.committer}` : ''}
                </span>}
              </li>
            ))}
            {commits.length > 8 && <li className="land-more">…and {commits.length - 8} more</li>}
          </ul>
          {err && <div className="land-err">{err}</div>}
          <div className="land-actions">
            <button className="land-approve" disabled={busy} onClick={accept}>
              {busy ? '…' : 'Accept PR'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
