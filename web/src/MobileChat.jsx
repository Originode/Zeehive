import React, { useEffect, useRef, useState } from 'react';
import {
  getFleet, getDiffs, getProjects, dispatchTask,
  getXellObservability, getTurnEvents, getXellMessages, sendXellMessage,
  getXellConversation,
  nudgeXell, pauseXell, resumeXell, buildXell, pullXell, pushXell, prXell, requestShipXell,
} from './api.js';
import { hiveColor, hiveStatusLabel } from './hive/status.js';
import { xellContextMenuItems } from './hive/HiveCanvas.jsx';
import ZeeTerminal from './ZeeTerminal.jsx';
import { findProject, formatPath, legacyProjectParam, parsePath } from './route.js';
import { projectTreeRows, projectTreeLabel } from './projectTree.js';
import { searchTokens } from './hive/search.js';
import {
  MOB_FILTERS, MOB_SORTS, isFilterKey, isSortKey, visibleXells, filterCounts, chatItemMatches, fmtAgo,
  deliveryNote,
} from './mobileList.js';
import { writeSharedClip, chatTranscript, copyToOs } from './sharedClip.js';
import MobileRequests from './MobileRequests.jsx';
// Re-exported so a render test can assert the menu is exactly the hexagon's list.
export { xellContextMenuItems } from './hive/HiveCanvas.jsx';

// ────────────────────────────────────────────────────────────────────────────────
// MOBILE CHAT UI — /m/<project>[/<child>/<child>…]
//
// A phone-first, read-heavy surface over the same API the console uses. No gates, no
// admin panels: one box per xell, a prompt button to deploy a zee, and tapping a box
// opens a detail screen with a clean per-turn observability ledger and a chat input
// that talks to the xell's live cxell zee (the same /xells/:id/message door as the
// console's 📨 composer). A terminal button deep-links into the xell's viewer_url
// (ssh:// for a cxell zee) so an operator can jump into the raw session.
//
// Deliberately plain polling (every 5s) rather than the console's SSE subscribe: this
// page is meant to be small and self-contained, and the fleet read model is cheap.
// ────────────────────────────────────────────────────────────────────────────────

const XELL_PARAM = 'xell';
const TERM_PARAM = 'term';   // /m/<project>?term=<xellId> — the full-screen terminal tab
const QUERY_PARAM = 'q';
const PROJECT_KEY = 'zeehive.project';
const FILTER_KEY = 'zeehive.mob.filter';
const SORT_KEY = 'zeehive.mob.sort';
const THINK_KEY = 'zeehive.mob.thinking';
const POLL_MS = 5000;

const readStored = (key, valid, fallback) => {
  try { const v = localStorage.getItem(key); return valid(v) ? v : fallback; } catch { return fallback; }
};
const store = (key, v) => { try { localStorage.setItem(key, v); } catch { /* private mode — non-fatal */ } };

// Poll while the page is VISIBLE only. A phone with /m left open in a background tab used to keep
// hitting the API every 5s; now a hidden page stops, and coming back refreshes at once.
function useVisiblePoll(fn, ms, deps) {
  useEffect(() => {
    let iv = null;
    const start = () => { if (iv == null) { fn(); iv = setInterval(fn, ms); } };
    const stop = () => { if (iv != null) { clearInterval(iv); iv = null; } };
    const onVis = () => (document.hidden ? stop() : start());
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVis);
    return () => { stop(); document.removeEventListener('visibilitychange', onVis); };
  }, deps);   // eslint-disable-line react-hooks/exhaustive-deps
}

// Escape closes a sheet — a hardware keyboard (or a desktop browser at /m) expects it.
function useEscape(onEscape) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  useEffect(() => {
    const h = (e) => { if (e.key === 'Escape') ref.current?.(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
}

const readParam = (key) => {
  try { return new URLSearchParams(window.location.search).get(key); } catch { return null; }
};

// The project comes from the PATH now — /m/<project>/… — with the legacy `?project=` still read for
// an old link. The node segments after it are the console's work-node path (route.js): this screen
// has no node hierarchy to drill, so it CARRIES them untouched rather than dropping them, and a
// /m/a/b/c link stays a /a/b/c link when a human hops back to the console.
const readProjectToken = () =>
  parsePath(window.location.pathname).project || legacyProjectParam(window.location.search);
const carriedNodes = () => parsePath(window.location.pathname).nodes;

// Keep the URL in step WITHOUT adding history entries, so Back does not walk through
// every xell box you tapped. `path` (when given) replaces the pathname; params still ride the query
// — a selected XELL is not a work node, so it stays a param rather than inventing a segment for it.
const writeParams = (params, path) => {
  try {
    const url = new URL(window.location.href);
    if (path) url.pathname = path;
    for (const [k, v] of Object.entries(params)) {
      if (v == null || v === '') url.searchParams.delete(k);
      else url.searchParams.set(k, v);
    }
    url.searchParams.delete('project');   // the legacy param — the path says it now
    window.history.replaceState(null, '', url);
  } catch { /* history unavailable — non-fatal */ }
};

// Hand a custom-scheme URL (ssh://, claude://…) to the OS protocol handler. An anchor
// click instead of window.open avoids a blank tab and never unloads the app.
function openProtocol(url) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ── tiny formatters (same shapes the console uses) ────────────────────────────────
// The full console's address for this page: the same project and node path, without /m.
const consoleHref = (projectName) =>
  formatPath({ mobile: false, project: projectName || null, nodes: projectName ? carriedNodes() : [] });

const fmtUsd = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toFixed(4)}`);
const fmtTok = (v) => {
  const n = Number(v || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
};
const fmtDur = (a, b) => {
  if (!a || !b) return '—';
  const s = (new Date(b) - new Date(a)) / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
};
const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
const fmtDt = (d) => (d ? new Date(d).toLocaleString() : '—');
const clip = (s, n = 90) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const shortBranch = (b) => {
  const s = String(b || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
};
const kindIcon = (k) => ({ spawn: '🚀', resume: '↻', interactive: '⌨' }[k] || '·');
const statusLabel = (s) => ({ started: 'running', ended: 'done', errored: 'errored', paused: 'paused' }[s] || s || '—');

// ── the mobile chat app ──────────────────────────────────────────────────────────
// The FULL-SCREEN TERMINAL tab's address: the same /m/<project> page with ?term=<xell id>. It stays
// under /m on purpose — a bare /<segment> is a project name in the console's URL scheme (route.js),
// so a new top-level prefix could shadow a real project.
export const terminalHref = (projectName, xellId) =>
  `${formatPath({ mobile: true, project: projectName || null })}?${TERM_PARAM}=${encodeURIComponent(xellId)}`;

// /m is two pages: the list/detail chat, or — with ?term= — one xell's in-house terminal, maximised.
export default function MobileChat() {
  const termId = readParam(TERM_PARAM);
  return termId ? <TerminalPage xellId={termId} /> : <MobileList />;
}

// ── the full-screen terminal tab ─────────────────────────────────────────────────
// The console's own live terminal (ZeeTerminal → SSH → tmux, with the 💬 talk composer and file
// explorer), opened ALREADY MAXIMISED in its own browser tab so a phone gets the whole screen.
// The xell row comes from the same fleet read model the list polls (we need its zee_id).
export function TerminalPage({ xellId }) {
  const [x, setX] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const ps = await getProjects();
        const p = findProject(ps, readProjectToken()) || null;
        const f = await getFleet(p?.id || null);
        const hit = (f?.xells || []).find((r) => r.id === xellId);
        if (dead) return;
        if (!hit) setErr('This xell is not in the fleet any more (retired or reaped).');
        else if (!hit.zee_id) setErr(`${hit.slug} has no zee attached — there is no session to open.`);
        else { setX(hit); try { document.title = `⌨ ${hit.slug} — ZEEHIVE`; } catch {} }
      } catch (e) { if (!dead) setErr(e.message || String(e)); }
    })();
    return () => { dead = true; };
  }, [xellId]);
  // Closing the terminal closes the tab it was opened in; a tab the script did not open cannot be
  // closed by script, so fall back to this xell's chat screen.
  const close = () => {
    try { window.close(); } catch { /* not ours to close */ }
    setTimeout(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete(TERM_PARAM);
      url.searchParams.set(XELL_PARAM, xellId);
      window.location.replace(url.toString());
    }, 150);
  };
  if (x) {
    return <ZeeTerminal zeeId={x.zee_id} slug={x.slug} viewerUrl={x.viewer_url} xellId={x.id}
                        startFull onClose={close} />;
  }
  return (
    <div className="mob mob-termpage">
      {err
        ? <div className="mob-err">⚠ {err} <button className="mob-btn ghost" onClick={close}>Back to chat</button></div>
        : <div className="mob-empty">Opening terminal…</div>}
    </div>
  );
}

function MobileList() {
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState(null);
  const [fleet, setFleet] = useState(null);
  const [xells, setXells] = useState([]);
  const [diffs, setDiffs] = useState({});
  const [selId, setSelId] = useState(null);
  const [err, setErr] = useState(null);
  const [notice, setNotice] = useState(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [promptText, setPromptText] = useState('');
  const [dispatching, setDispatching] = useState(false);
  // search / filter / sort — the query rides the URL (?q=) so a filtered list is a shareable link;
  // the chip and the sort are a per-device preference (localStorage).
  const [query, setQuery] = useState(() => readParam(QUERY_PARAM) || '');
  const [filter, setFilter] = useState(() => readStored(FILTER_KEY, isFilterKey, 'all'));
  const [sort, setSort] = useState(() => readStored(SORT_KEY, isSortKey, 'urgent'));
  const [lastOk, setLastOk] = useState(null);   // when the fleet poll last answered
  const [now, setNow] = useState(Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const searchRef = useRef(null);

  // The mobile page owns the FULL viewport. Mark <html>/<body> so rules that must NOT leak
  // into the desktop console (height:100%, overflow-x, text-size-adjust) can scope to /m.
  // Also tell the browser the layout viewport should SHRINK when the on-screen keyboard opens
  // (interactive-widget=resizes-content) so the composer stays above it — scoped here and
  // restored on unmount, so the desktop console keeps its current viewport behaviour. Browsers
  // that do not know the prop ignore it.
  useEffect(() => {
    const el = document.documentElement;
    const body = document.body;
    const prevEl = el.className;
    const prevBody = body.className;
    el.className += ' mob-page';
    body.className += ' mob-page';
    let meta = null; let prevContent = null;
    try {
      meta = document.querySelector('meta[name="viewport"]');
      if (meta) { prevContent = meta.getAttribute('content'); meta.setAttribute('content', 'width=device-width, initial-scale=1.0, interactive-widget=resizes-content'); }
    } catch { /* meta unavailable — non-fatal */ }
    return () => {
      el.className = prevEl; body.className = prevBody;
      try { if (meta && prevContent != null) meta.setAttribute('content', prevContent); } catch {}
    };
  }, []);

  // Load the project list and pick the active project: URL param wins, then the
  // last-used project, then the first.
  useEffect(() => {
    let dead = false;
    getProjects()
      .then((ps) => {
        if (dead) return;
        setProjects(ps);
        const fromUrl = findProject(ps, readProjectToken());
        const stored = localStorage.getItem(PROJECT_KEY);
        const picked = fromUrl || ps.find((p) => p.id === stored) || ps[0] || null;
        setProjectId(picked?.id || null);
        // Normalise the address: fill in a bare /m, and rewrite a legacy /m?project=x as a path.
        if (picked) {
          writeParams({}, formatPath({ mobile: true, project: picked.name,
                                       nodes: fromUrl ? carriedNodes() : [] }));
        }
      })
      .catch((e) => { if (!dead) setErr(e.message); });
    return () => { dead = true; };
  }, []);

  // Poll the fleet read model for the selected project (paused while the page is hidden).
  const pidRef = useRef(projectId);
  pidRef.current = projectId;
  const loadFleet = async () => {
    const pid = pidRef.current;
    if (!pid) return;
    try {
      const f = await getFleet(pid);
      if (pidRef.current !== pid) return;   // the project switched while this was in flight
      setFleet(f);
      setXells(f.xells || []);
      setLastOk(Date.now());
      setErr(null);
    } catch (e) { if (pidRef.current === pid) setErr(e.message); }
  };
  useVisiblePoll(loadFleet, POLL_MS, [projectId]);
  // tick the "updated Ns ago" line
  useEffect(() => { const iv = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(iv); }, []);
  const refresh = async () => {
    setRefreshing(true);
    try { await Promise.all([loadFleet(), loadDiffs(projectId)]); } finally { setRefreshing(false); }
  };

  // Keep ?q= in step with the search box (replaceState: typing must not flood history).
  useEffect(() => { writeParams({ [QUERY_PARAM]: query.trim() || null }); }, [query]);
  const chooseFilter = (k) => { setFilter(k); store(FILTER_KEY, k); };
  const chooseSort = (k) => { setSort(k); store(SORT_KEY, k); };

  // `/` or Ctrl/⌘+K focuses the search box on a hardware keyboard (the console's 🔍 keys).
  useEffect(() => {
    const h = (e) => {
      if (selId) return;
      const t = e.target;
      const editable = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(String(t.tagName || '')));
      if (((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') || (e.key === '/' && !editable)) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [selId]);

  // The per-xell diffstats (fed to the hexagon's context menu for land/ship readiness).
  // Loaded once per project and refreshed when the ⋮ menu opens — the console only
  // re-reads these on git events, not on every fleet poll.
  const loadDiffs = async (pid) => {
    try { const d = await getDiffs(pid); setDiffs(d || {}); } catch { /* keep last */ }
  };
  useEffect(() => {
    if (projectId) loadDiffs(projectId);
  }, [projectId]);

  // Pick up a deeplinked ?xell= id when the project resolves.
  useEffect(() => {
    setSelId(readParam(XELL_PARAM) || null);
  }, [projectId]);

  // The phone's BACK gesture closes the detail screen instead of leaving /m: opening a xell PUSHES
  // one history entry, and popstate reads the selection back out of the URL. A deep-linked xell
  // (nothing was pushed) still closes with the in-app ← — that just clears the param.
  const pushedRef = useRef(false);
  useEffect(() => {
    const onPop = () => { pushedRef.current = false; setSelId(readParam(XELL_PARAM) || null); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const openXell = (id) => {
    setSelId(id);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set(XELL_PARAM, id);
      window.history.pushState(null, '', url);
      pushedRef.current = true;
    } catch { writeParams({ [XELL_PARAM]: id }); }
  };
  const closeXell = () => {
    if (pushedRef.current) { pushedRef.current = false; window.history.back(); return; }
    setSelId(null); writeParams({ [XELL_PARAM]: null });
  };

  const selected = selId ? xells.find((x) => x.id === selId) : null;
  // The selected xell was retired/reaped — drop back to the list.
  useEffect(() => {
    if (selId && fleet && !selected) setSelId(null);
  }, [selId, selected, fleet]);

  const project = projects.find((p) => p.id === projectId) || null;

  const selectProject = (id) => {
    setProjectId(id || null);
    if (id) localStorage.setItem(PROJECT_KEY, id);
    else localStorage.removeItem(PROJECT_KEY);
    // a project switch drops the previous project's node segments — they mean nothing here
    writeParams({ [XELL_PARAM]: null },
                formatPath({ mobile: true, project: projects.find((p) => p.id === id)?.name || null }));
  };

  const deploy = async () => {
    const task = promptText.trim();
    if (!task) { setNotice('Write a prompt first.'); return; }
    setDispatching(true); setNotice(null); setErr(null);
    try {
      await dispatchTask({ project: projectId, task });
      setNotice('Zee dispatched — it will appear as a box below.');
      setPromptText(''); setPromptOpen(false);
    } catch (e) { setErr(e.message || String(e)); }
    finally { setDispatching(false); }
  };

  const status = fleet?.status || null;
  const shown = visibleXells(xells, { query, filter, sort });
  const counts = filterCounts(xells, query);
  const narrowed = !!query.trim() || filter !== 'all';

  return (
    <div className="mob">
      {selected ? (
        <XellDetail xell={selected} projectName={project?.name} diffs={diffs}
                    fleet={fleet} onDecided={refresh}
                    refreshDiffs={() => loadDiffs(projectId)}
                    onBack={closeXell} />
      ) : (
        <div className="mob-list">
          <header className="mob-top">
           <div className="mob-top-row">
            <div className="mob-top-l">
              <span className="mob-logo">◇</span>
              <div className="mob-top-txt">
                <div className="mob-title">ZEEHIVE</div>
                {projects.length > 1 ? (
                  <select className="mob-proj" value={projectId || ''}
                          onChange={(e) => selectProject(e.target.value)}
                          aria-label="project">
                    {/* a sub-project is listed UNDER its parent (migration 263) — the same
                        indented label the console's project switcher draws */}
                    {projectTreeRows(projects).map((row) => (
                      <option key={row.project.id} value={row.project.id}>{projectTreeLabel(row)}</option>
                    ))}
                  </select>
                ) : project ? (
                  <div className="mob-proj-static">{project.name}</div>
                ) : null}
              </div>
            </div>
            <div className="mob-top-r">
              {/* Back to the full console — a same-tab switch to the SAME address without /m (the
                  console's 📱 Mobile link is the other direction), so project + node path survive. */}
              <a className="mob-icon-btn mob-console-link" href={consoleHref(project?.name)}
                 aria-label="switch to the full console" title="Full console">🖥</a>
              <button className={`mob-icon-btn${refreshing ? ' spin' : ''}`} onClick={refresh}
                      aria-label="refresh" title="refresh">↻</button>
              <button className="mob-new" onClick={() => setPromptOpen((v) => !v)} aria-expanded={promptOpen}>
                <span className="mob-new-ic">{promptOpen ? '✕' : '＋'}</span><span className="mob-new-lbl">new zee</span>
              </button>
            </div>
           </div>

            {/* SEARCH — the console's keyword match (hive/search.js): slug, branch, task, zee,
                harness, model, status, card title; every keyword must hit. */}
            <div className="mob-search" role="search">
              <span className="mob-search-ic" aria-hidden="true">🔍</span>
              <input ref={searchRef} className="mob-search-in" type="search" value={query}
                     placeholder="Search xells, tasks, branches…" aria-label="search xells"
                     enterKeyHint="search" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                     onChange={(e) => setQuery(e.target.value)}
                     onKeyDown={(e) => {
                       if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur(); }
                       if (e.key === 'Enter') e.currentTarget.blur();   // drop the phone keyboard
                     }} />
              {query && (
                <button className="mob-search-clear" onClick={() => { setQuery(''); searchRef.current?.focus(); }}
                        aria-label="clear search">✕</button>
              )}
            </div>

            <div className="mob-chips" role="tablist" aria-label="filter xells">
              {MOB_FILTERS.map((f) => (
                <button key={f.key} role="tab" aria-selected={filter === f.key}
                        className={`mob-chip${filter === f.key ? ' on' : ''}${f.key === 'attention' && counts[f.key] ? ' hot' : ''}`}
                        onClick={() => chooseFilter(f.key)}>
                  {f.label}<span className="mob-chip-n">{counts[f.key] ?? 0}</span>
                </button>
              ))}
            </div>
          </header>

          {promptOpen && (
            <div className="mob-prompt">
              <textarea
                className="mob-prompt-ta"
                placeholder="What should the zee do?"
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                rows={3}
                autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); deploy(); } }}
              />
              <div className="mob-prompt-actions">
                <button className="mob-btn" onClick={deploy} disabled={dispatching || !promptText.trim()}>
                  {dispatching ? 'Deploying…' : 'Deploy zee'}
                </button>
              </div>
            </div>
          )}

          {notice && <div className="mob-notice" onClick={() => setNotice(null)}>{notice} <span className="mob-x">✕</span></div>}
          {err && <div className="mob-err" onClick={() => setErr(null)}>⚠ {err} <span className="mob-x">✕</span></div>}

          {/* LAND / SHIP REQUESTS — the human gates, answerable from the phone (MobileRequests.jsx) */}
          <MobileRequests fleet={fleet} onDone={refresh} onOpenXell={openXell} />

          <div className="mob-count">
            <span className="mob-count-txt">
              {status
                ? (narrowed ? `${shown.length} of ${xells.length} shown · ` : '') + `${status.working} working · ${status.total} xells`
                : project ? 'loading…' : ''}
              {lastOk && <span className="mob-ago"> · {fmtAgo(Math.max(0, now - lastOk))}</span>}
            </span>
            <select className="mob-sort" value={sort} onChange={(e) => chooseSort(e.target.value)}
                    aria-label="sort xells">
              {MOB_SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </div>

          <div className="mob-boxes">
            {shown.map((x) => (
              <XellBox key={x.id} x={x} onClick={() => openXell(x.id)} />
            ))}
            {!xells.length && fleet && !err && <div className="mob-empty">No xells yet — deploy one.</div>}
            {!!xells.length && !shown.length && (
              <div className="mob-empty">
                No xells match{query.trim() ? <> “{query.trim()}”</> : null}
                {filter !== 'all' ? <> in {MOB_FILTERS.find((f) => f.key === filter)?.label}</> : null}.
                <div><button className="mob-btn ghost mob-empty-btn"
                             onClick={() => { setQuery(''); chooseFilter('all'); }}>Show all</button></div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── list: one box per xell ──────────────────────────────────────────────────────
export function XellBox({ x, onClick }) {
  const color = hiveColor(x.hive_status);
  const label = hiveStatusLabel(x);
  const total = x.stack?.length || 0;
  const up = x.stack?.filter((c) => c.health === 'up').length || 0;
  const task = x.zee_title || x.task_text || null;
  return (
    <button className="mob-box" onClick={onClick} style={{ borderLeftColor: color }}>
      <span className="mob-box-head">
        <span className="mob-box-name">{x.slug}</span>
        <span className="mob-badge" style={{ background: color, color: '#0d1017' }}>{label}</span>
      </span>
      {task && <span className="mob-box-task">{clip(task, 100)}</span>}
      <span className="mob-box-foot">
        <span className="mono mob-branch">{shortBranch(x.branch) || '—'}</span>
        <span className="mob-box-meta">
          {x.burn?.cost ? `$${Number(x.burn.cost).toFixed(2)}` : '$0.00'} · {fmtTok(x.burn?.tokens)} tok
          {total ? ` · ${up}/${total} up` : ''}
        </span>
      </span>
    </button>
  );
}

// ── detail: header + tabs (Activity / Chat) ─────────────────────────────────────
export function XellDetail({ xell, projectName, diffs, refreshDiffs, onBack, fleet = null, onDecided = null }) {
  const [tab, setTab] = useState('chat');
  const [turns, setTurns] = useState([]);
  const [msgs, setMsgs] = useState([]);
  // The zee's CAPTURED CONVERSATION — the actual text the zee's model produced during its turns
  // (assistant feed events classified at capture time into conversation vs thinking). Rendered in
  // the Chat tab so the zee's speech surfaces WITHOUT the zee making any tool call.
  const [convo, setConvo] = useState([]);
  const [openTurn, setOpenTurn] = useState(null);
  const [termOpen, setTermOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [directivesOpen, setDirectivesOpen] = useState(false);
  const [err, setErr] = useState(null);

  // Polled while the page is visible (useVisiblePoll); a response for a xell we already left is dropped.
  const idRef = useRef(xell.id);
  idRef.current = xell.id;
  const loadAll = () => {
    const id = xell.id;
    const live = () => idRef.current === id;
    getXellObservability(id, { limit: 30 }).then((r) => { if (live()) setTurns(r.turns || []); })
      .catch((e) => { if (live()) setErr(e.message); });
    getXellMessages(id).then((r) => { if (live()) setMsgs(r || []); })
      .catch((e) => { if (live()) setErr(e.message); });
    getXellConversation(id, { limit: 50 }).then((r) => { if (live()) setConvo(r?.items || []); })
      .catch((e) => { if (live()) setErr(e.message); });
  };
  useVisiblePoll(loadAll, POLL_MS, [xell.id]);

  const color = hiveColor(xell.hive_status);
  const label = hiveStatusLabel(xell);

  // The ⋮ menu reuses the HEXAGON's own context menu — the same items and labels a
  // right-click on the xell's hexagon shows (xellContextMenuItems in hive/HiveCanvas.jsx),
  // fed the same per-xell diff so land/ship readiness matches. Actions that live in a
  // console-only panel (diff viewer, env panel, swap picker, the done flow) hand off to
  // the full console in a new tab; the rest dispatch here.
  const menuItems = xellContextMenuItems(xell, diffs?.[xell.id]);
  const onSurface = (kind) => {
    setMenuOpen(false);
    if (kind === 'terminal') setTermOpen(true);
    else if (kind === 'message') setTab('chat');
    else if (kind === 'observability') setTab('obs');
    else if (kind === 'directives') setDirectivesOpen(true);
  };

  return (
    <div className="mob-detail">
      <header className="mob-dtop">
        <button className="mob-back" onClick={onBack} aria-label="back">←</button>
        <div className="mob-dtop-mid">
          <div className="mob-dname">{xell.slug}</div>
          <div className="mob-dsub">
            <span className="mob-badge" style={{ background: color, color: '#0d1017' }}>{label}</span>
            <span className="mono mob-dbranch">{shortBranch(xell.branch)}</span>
          </div>
        </div>
        <div className="mob-dactions">
          {xell.zee_id && (
            <a className="mob-term mob-term-full" href={terminalHref(projectName, xell.id)} target="_blank" rel="noopener"
               title="full-screen terminal in a new tab" aria-label="open full-screen terminal in a new tab">⛶</a>
          )}
          <button className="mob-term" onClick={() => setTermOpen((v) => !v)} title="terminal">⌨</button>
          <button className="mob-term mob-menu-btn" onClick={() => setMenuOpen((v) => !v)}
                  title="context actions" aria-label="xell actions" aria-expanded={menuOpen}>⋮</button>
        </div>
      </header>

      {termOpen && <TerminalSheet x={xell} projectName={projectName} onClose={() => setTermOpen(false)} />}
      {directivesOpen && <DirectivesSheet x={xell} onClose={() => setDirectivesOpen(false)} />}
      {menuOpen && (
        <XellMenu x={xell} projectName={projectName} items={menuItems}
                  onSurface={onSurface} onClose={() => setMenuOpen(false)} refreshDiffs={refreshDiffs} />
      )}

      {/* this xell's own land / ship requests, answerable right here */}
      <MobileRequests fleet={fleet} xellId={xell.id} onDone={onDecided} compact />

      <div className="mob-tabs">
        <button className={`mob-tab${tab === 'obs' ? ' on' : ''}`} onClick={() => setTab('obs')}>
          Activity{turns.length ? <span className="mob-tab-n">{turns.length >= 30 ? '30+' : turns.length}</span> : null}
        </button>
        <button className={`mob-tab${tab === 'chat' ? ' on' : ''}`} onClick={() => setTab('chat')}>
          Chat{msgs.length ? <span className="mob-tab-n">{msgs.length}</span> : null}
        </button>
      </div>

      {err && <div className="mob-err" onClick={() => setErr(null)}>⚠ {err} <span className="mob-x">✕</span></div>}

      {tab === 'obs'
        ? <ObsList turns={turns} openTurn={openTurn} setOpenTurn={setOpenTurn} />
        : <ChatPane xell={xell} msgs={msgs} convo={convo} projectName={projectName} />}
    </div>
  );
}

// The xell's brief — the directive the hexagon's 🧭 opens. The mobile chat shows the
// text it was given (task_text / zee_title); the full conversation is the Chat tab.
export function DirectivesSheet({ x, onClose }) {
  useEscape(onClose);
  const brief = x.zee_title || x.task_text || null;
  return (
    <div className="mob-sheet-back" onClick={onClose}>
      <div className="mob-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="mob-sheet-title">Directive <span className="mob-menu-sub">{x.slug}</span></div>
        <div className="mob-sheet-body">
          {brief ? (
            <p className="mob-directive-text">{brief}</p>
          ) : (
            <p className="mob-sheet-hint">No directive recorded for this xell.</p>
          )}
        </div>
        <button className="mob-sheet-close" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

// ── observability: the per-turn ledger, compact ────────────────────────────────
export function ObsList({ turns, openTurn, setOpenTurn }) {
  if (!turns.length) return <div className="mob-empty">No turns recorded yet.</div>;
  return (
    <div className="mob-obs">
      {turns.map((t) => (
        <TurnCard key={t.id} turn={t}
                  open={openTurn === t.id}
                  onToggle={() => setOpenTurn(openTurn === t.id ? null : t.id)} />
      ))}
    </div>
  );
}

export function TurnCard({ turn, open, onToggle }) {
  const [events, setEvents] = useState(null);
  const [busy, setBusy] = useState(false);
  const tokens = Number(turn.input_tokens || 0) + Number(turn.output_tokens || 0)
    + Number(turn.cache_read_tokens || 0) + Number(turn.cache_write_tokens || 0);
  const toggle = async () => {
    if (open) { onToggle(); return; }
    onToggle();
    setBusy(true);
    try { const r = await getTurnEvents(turn.id); setEvents(r.events || []); }
    catch { setEvents([]); }
    finally { setBusy(false); }
  };
  return (
    <div className={`mob-turn${open ? ' open' : ''}`}>
      <button className="mob-turn-h" onClick={toggle} aria-expanded={open}>
        <span className="mob-turn-ic">{kindIcon(turn.kind)}</span>
        <span className="mob-turn-main">
          <span className="mob-turn-model">{turn.model || '—'}</span>
          {turn.summary && <span className="mob-turn-sum">{clip(turn.summary, 140)}</span>}
          <span className="mob-turn-meta">
            {fmtDt(turn.started_at)} · {fmtDur(turn.started_at, turn.ended_at)} · {fmtTok(tokens)} tok · {fmtUsd(turn.cost_usd)}
          </span>
        </span>
        <span className={`mob-turn-status ${turn.status || ''}`}>{statusLabel(turn.status)}</span>
        <span className="mob-turn-chev">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="mob-turn-body">
          {busy && <div className="mob-hint">loading events…</div>}
          {!busy && events && (events.length === 0
            ? <div className="mob-hint">No play-by-play events recorded for this turn.</div>
            : events.map((ev, i) => <EventLine key={i} ev={ev} />))}
        </div>
      )}
    </div>
  );
}

// One play-by-play event, rendered as a readable line (the console's eventLine, compact).
export function EventLine({ ev }) {
  let raw = ev?.raw && typeof ev.raw === 'object' ? ev.raw : {};
  if (!raw || typeof raw !== 'object') { try { raw = JSON.parse(ev?.raw || '{}'); } catch { raw = {}; } }
  const ts = ev?.ts ? new Date(ev.ts).toLocaleTimeString() : '';
  const type = ev?.hook_event_name || raw?.type || 'event';
  switch (type) {
    case 'assistant': {
      const blocks = raw?.message?.content || [];
      const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join(' ').trim();
      const tools = blocks.filter((b) => b?.type === 'tool_use').map((b) => b.name);
      if (text) return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span className="mob-ev-text">{text.slice(0, 320)}</span></div>;
      if (tools.length) return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span className="mob-ev-tools">⚒ {tools.join(', ')}</span></div>;
      return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span>assistant</span></div>;
    }
    case 'tool_use': {
      const name = raw?.name || ev?.tool_name || 'tool';
      const input = raw?.input ? JSON.stringify(raw.input).slice(0, 160) : '';
      return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span className="mob-ev-tools">⚒ <b>{name}</b>{input ? <code> {input}</code> : null}</span></div>;
    }
    case 'result': {
      const isErr = raw?.is_error;
      const cost = raw?.total_cost_usd;
      return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span>{isErr ? '✗ result (error)' : '✓ result'}{cost != null ? ` · $${Number(cost).toFixed(4)}` : ''}</span></div>;
    }
    default: {
      const snippet = typeof raw === 'string' ? raw.slice(0, 120) : (raw?.subtype || raw?.name || '');
      return <div className="mob-ev"><span className="mob-ev-ts">{ts}</span><span>{type}{snippet ? <code> {String(snippet).slice(0, 120)}</code> : null}</span></div>;
    }
  }
}

// ── chat: message bubbles + input ───────────────────────────────────────────────
export function ChatPane({ xell, msgs, convo, projectName = null }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [note, setNote] = useState(null);   // { tone, text } — what the LAST send actually did
  const [copied, setCopied] = useState(null);   // the 📋 toast: what was just put on the shared clipboard
  const [sent, setSent] = useState([]);   // optimistic copies of THIS session's sends
  const endRef = useRef(null);
  // API returns newest-first; a chat reads oldest-first. The CAPTURED conversation — the zee's
  // model speech + thinking, from the observability feed (getXellConversation) — rides in the
  // SAME stream so the zee's actual output appears here WITHOUT the zee ever calling a tool.
  // Items carry either a zee_message id (m-…), a feed event ts (c-…), or this session's send
  // (o-…); both sort by time.
  //
  // Optimistic sends show instantly — the fleet poll only returns the real message on the next
  // 5s tick, and on a phone a send with no visible echo for 5s reads as "it failed". Each sent
  // message is added here at send-time, and dropped once the poll delivers the real row (matched
  // by body) so the optimistic copy never survives alongside the server's.
  const realBodies = new Set(msgs.map((m) => m.body));
  const optimistic = sent
    .filter((o) => !realBodies.has(o.body))
    .map((o) => ({ id: o.id, at: o.at, body: o.body, delivered: false, mine: true, actor: 'you', captured: false }));
  const items = [
    ...[...msgs].reverse().map((m) => {
      // A message stream can carry THREE sources, and each must read as itself:
      //   from_xell_id === this xell   → the zee's own report/reflection (left, "zee")
      //   from_xell_id === another xell → a directive/report from ANOTHER zee (left, "from <slug>")
      //   from_xell_id NULL + human@   → the operator (right, "you")
      //   from_xell_id NULL + named zee → recorded by slug only (e.g. "zee:manager-…"), left, "from <slug>"
      // The console's messages table carries from_slug/from_xell_id precisely so the audit
      // surfaces the source — collapse every non-self sender into "you" and a manager's
      // directive reads as the human having typed it.
      const fromSelf = m.from_xell_id === xell.id;
      const fromOther = m.from_xell_id != null && m.from_xell_id !== xell.id;
      const fromOperator = !fromSelf && !fromOther
        && (!m.from || String(m.from).startsWith('human@'));
      const actor = fromOperator ? 'you'
        : fromSelf ? 'zee'
        : fromOther ? `from ${m.from || 'zee'}`
        : (m.from ? `from ${m.from}` : 'zee');
      return {
        id: `m-${m.id}`, at: m.at, body: m.body, from: m.from,
        delivered: m.delivered === false,
        mine: fromOperator,
        actor,
        kind: m.kind,
        captured: false,
      };
    }),
    ...[...(convo || [])].reverse().map((c, i) => ({
      id: `c-${i}-${c.ts}`, at: c.ts, body: c.text,
      delivered: false,
      mine: false,
      actor: 'zee',
      // conversation → a "captured" speech bubble (what the zee SAID, from the feed);
      // thinking → a dimmed 💭 aside (the thinking stream, kept out of the talk).
      captured: c.kind === 'conversation',
      think: c.kind === 'thinking',
    })),
    ...optimistic,
  ].sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));

  // The chat's own SEARCH (🔍 in the toolbar) and the 💭 thinking toggle narrow what is drawn;
  // neither touches what is fetched. Thinking visibility is a per-device preference.
  const [findOpen, setFindOpen] = useState(false);
  const [find, setFind] = useState('');
  const [showThink, setShowThink] = useState(() => readStored(THINK_KEY, (v) => v === '0' || v === '1', '1') === '1');
  const toggleThink = () => setShowThink((v) => { store(THINK_KEY, v ? '0' : '1'); return !v; });
  const findTokens = searchTokens(find);
  const thinkCount = items.filter((it) => it.think).length;
  const shownItems = items.filter((it) => (showThink || !it.think) && chatItemMatches(it, findTokens));

  // Follow the conversation ONLY while the reader is at the bottom. A human scrolled up to read an
  // older message used to be yanked down on every 5s poll; now a "↓ new" pill offers the jump.
  const scrollRef = useRef(null);
  const atBottomRef = useRef(true);
  const [unseen, setUnseen] = useState(0);
  const lastLenRef = useRef(0);
  // Only the READER can unpin: content arriving (a poll, the conversation landing after the
  // messages) changes scrollHeight and fires scroll events too, and reading those as "scrolled up"
  // opened every long chat half-way up with a "↓ 50 new" pill. So unpin only when scrollTop went
  // DOWN while the content height stayed put — that is a human scrolling up.
  const lastGeomRef = useRef({ top: 0, height: 0 });
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const last = lastGeomRef.current;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) { atBottomRef.current = true; setUnseen(0); }
    else if (el.scrollTop < last.top - 2 && el.scrollHeight === last.height) atBottomRef.current = false;
    lastGeomRef.current = { top: el.scrollTop, height: el.scrollHeight };
  };
  const toBottom = (smooth) => {
    // scroll the MESSAGE LIST only — scrollIntoView would also scroll every ancestor, the page included
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    atBottomRef.current = true; setUnseen(0);
  };
  useEffect(() => {
    const grew = shownItems.length - lastLenRef.current;
    lastLenRef.current = shownItems.length;
    if (findTokens.length) return;                       // searching: leave the reader where they are
    if (atBottomRef.current) toBottom(false);
    else if (grew > 0) setUnseen((n) => n + grew);
  }, [shownItems.length]);   // eslint-disable-line react-hooks/exhaustive-deps

  // The composer grows with what is typed (up to its CSS max-height), then scrolls.
  const inRef = useRef(null);
  useEffect(() => {
    const el = inRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  // On a touch keyboard Enter is a NEWLINE (there is no Shift on a phone) — the ➤ button sends.
  // With a real keyboard, Enter sends and Shift+Enter is a newline, as before.
  const coarse = (() => { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } })();

  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setErr(null);
    try {
      const r = await sendXellMessage(xell.id, { text: t });
      // ANY answer that is not sent:true is a failure — it used to need a `reason`, so a refusal
      // that came back with only an `error` showed as a delivered bubble.
      const n = deliveryNote(r);
      setNote(n);
      if (n.tone === 'err') { setErr(n.text); setNote(null); return; }
      setSent((s) => [...s, { id: `o-${Date.now()}`, at: new Date().toISOString(), body: t }]);
      setText('');
      toBottom(true);
    } catch (e) { setErr(e.message || String(e)); }
    finally { setBusy(false); }
  };

  // 📋 → the SHARED clipboard (picked up live by the ⛶ full-screen terminal's 📋 tray in its own
  // tab) and the OS clipboard, best-effort.
  const copyClip = (txt, what) => {
    if (!writeSharedClip(txt)) return;
    copyToOs(txt);
    setCopied(what);
    clearTimeout(copyClip.t);
    copyClip.t = setTimeout(() => setCopied(null), 4000);
  };

  return (
    <div className="mob-chat">
      <div className="mob-chat-bar">
        {findOpen ? (
          <div className="mob-search mob-search-sm">
            <span className="mob-search-ic" aria-hidden="true">🔍</span>
            <input className="mob-search-in" type="search" value={find} autoFocus
                   placeholder="Find in conversation…" aria-label="find in conversation"
                   enterKeyHint="search" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                   onChange={(e) => setFind(e.target.value)}
                   onKeyDown={(e) => {
                     if (e.key === 'Escape') { e.stopPropagation(); setFind(''); setFindOpen(false); }
                     if (e.key === 'Enter') e.currentTarget.blur();
                   }} />
            <button className="mob-search-clear" onClick={() => { setFind(''); setFindOpen(false); }}
                    aria-label="close find">✕</button>
          </div>
        ) : (
          <button className="mob-chip" onClick={() => setFindOpen(true)} aria-label="find in conversation">🔍 Find</button>
        )}
        {thinkCount > 0 && (
          <button className={`mob-chip${showThink ? ' on' : ''}`} onClick={toggleThink} aria-pressed={showThink}
                  title={showThink ? 'hide the thinking stream' : 'show the thinking stream'}>
            💭<span className="mob-chip-n">{thinkCount}</span>
          </button>
        )}
        {!!shownItems.length && (
          <button className="mob-chip mob-chip-copyall" onClick={() => copyClip(chatTranscript(shownItems), 'the conversation')}
                  title="copy the conversation shown — paste it in the full-screen terminal's 📋 tray">📋 Copy chat</button>
        )}
      </div>
      {copied && (
        <div className="mob-copied" role="status">
          📋 Copied {copied}.{' '}
          {xell.zee_id
            ? <>Open the <a href={terminalHref(projectName, xell.id)} target="_blank" rel="noopener">⛶ terminal</a> → 📋 → ⇥ paste.</>
            : null}
        </div>
      )}
      {findTokens.length > 0 && (
        <div className="mob-hint mob-find-count">{shownItems.length} of {items.length} messages match</div>
      )}
      <div className="mob-msgs" ref={scrollRef} onScroll={onScroll}>
        {shownItems.map((it) => {
          if (it.think) {
            return (
              <div key={it.id} className="mob-msg think">
                <div className="mob-think-bubble">
                  <span className="mob-think-body">{it.body}</span>
                  <span className="mob-msg-meta">💭 thinking · {fmtTime(it.at)}
                    <button className="mob-copy" onClick={() => copyClip(it.body, 'a thought')} aria-label="copy">📋</button>
                  </span>
                </div>
              </div>
            );
          }
          return (
            <div key={it.id} className={`mob-msg ${it.mine ? 'mine' : 'theirs'}${it.captured ? ' captured' : ''}`}>
              <div className="mob-msg-bubble">
                <span className="mob-msg-body">{it.body}</span>
                <span className="mob-msg-meta">
                  {it.actor}
                  {it.kind && !it.mine ? ` · ${it.kind}` : ''}
                  {it.captured ? ' · spoke' : ''}
                  {it.delivered ? ' · unsent' : ''} · {fmtTime(it.at)}
                  <button className="mob-copy" onClick={() => copyClip(it.body, 'the message')} aria-label="copy message">📋</button>
                </span>
              </div>
            </div>
          );
        })}
        {!items.length && <div className="mob-empty">No messages yet — say hi.</div>}
        {!!items.length && !shownItems.length && <div className="mob-empty">Nothing matches “{find.trim()}”.</div>}
        <div ref={endRef} />
      </div>
      {unseen > 0 && (
        <button className="mob-jump" onClick={() => toBottom(true)}>↓ {unseen} new</button>
      )}
      <div className="mob-composer">
        {err && <div className="mob-err" onClick={() => setErr(null)}>⚠ {err} <span className="mob-x">✕</span></div>}
        {note && !err && (
          <div className={`mob-delivery ${note.tone}`} onClick={() => setNote(null)}>{note.text}</div>
        )}
        <div className="mob-composer-row">
          <textarea
            ref={inRef}
            className="mob-in"
            placeholder="Message the zee…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={1}
            enterKeyHint={coarse ? 'enter' : 'send'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && (!coarse || e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
            }}
          />
          <button className="mob-send" onClick={send} disabled={busy || !text.trim()} aria-label="send">➤</button>
        </div>
      </div>
    </div>
  );
}

// ── context actions: the ⋮ menu for one xell ────────────────────────────────────
// The menu IS the hexagon's context menu: `items` are xellContextMenuItems(x, diff) from
// hive/HiveCanvas.jsx — the exact options a right-click on the xell's hexagon shows, fed
// the same per-xell diff. Nothing is invented here; each kind either maps to a mobile
// surface (terminal / chat / activity / directives), dispatches through the same API the
// console uses (pause/resume/nudge/build/pull/land/pr/ship/sendLand/sendShip), or hands
// off to the full console for the actions that only live there (diff viewer, env panel,
// dev-database panel, swap picker, the done flow).
export function XellMenu({ x, projectName, items, onSurface, onClose, refreshDiffs }) {
  const [busy, setBusy] = useState(null);   // the kind currently running
  useEscape(onClose);
  const [msg, setMsg] = useState(null);     // { tone: 'ok'|'err', text }

  // The land/ship rows read the per-xell diff; refresh it as the menu opens so the
  // readiness is as current as the console's (which re-reads on git events).
  useEffect(() => { refreshDiffs?.(); }, [refreshDiffs]);

  const done = (tone, text) => { setMsg({ tone, text }); setTimeout(onClose, tone === 'ok' ? 900 : 2600); };
  // Console-only actions (diff viewer, env panel, swap picker, the done flow) hand off to
  // the full console — the honest place for a surface the mobile chat does not have.
  const openConsole = () => {
    window.open(consoleHref(projectName), '_blank', 'noopener');
    onClose();
  };
  // Destructive / confirmation verbs keep the same gate the console uses before acting.
  const confirm = async (it) => {
    const src = x.remote_source?.ref || 'its xource';
    const msgText = {
      pull: `Pull ${src} into ${x.slug}?`,
      land: `Land ${x.slug} → ${src}?`,
      push: `Land ${x.slug} → ${src}?`,
      pr: `Raise a PR from ${x.slug} → ${src}?`,
      ship: `Request ship of ${x.slug} to production?`,
    }[it.kind];
    if (!msgText) return true;
    try { return window.confirm(msgText); } catch { return true; }
  };

  const run = async (it) => {
    if (busy) return;
    // Surface jumps first — no API, just switch the detail screen.
    if (it.kind === 'terminal' || it.kind === 'message' || it.kind === 'observability' || it.kind === 'directives') {
      onSurface?.(it.kind);
      return;
    }
    // Console-only panels.
    if (it.kind === 'srcdiff' || it.kind === 'owndiff' || it.kind === 'env' || it.kind === 'database'
        || it.kind === 'swap' || it.kind === 'done') {
      openConsole();
      return;
    }
    if (!(await confirm(it))) return;
    try {
      if (it.kind === 'nudge') {
        setBusy(it.kind);
        const r = await nudgeXell(x.id);
        if (r?.nudged) done('ok', 'Nudged ✓');
        else done('err', r?.reason || r?.error || 'No live zee to reach.');
      } else if (it.kind === 'pause') {
        setBusy(it.kind);
        const r = await pauseXell(x.id);
        if (r?.ok) done('ok', 'Paused ✓');
        else done('err', r?.reason || 'Server refused.');
      } else if (it.kind === 'resume') {
        setBusy(it.kind);
        const r = await resumeXell(x.id);
        if (r?.ok) done('ok', 'Resumed ✓');
        else done('err', r?.reason || 'Server refused.');
      } else if (it.kind === 'build') {
        setBusy(it.kind);
        await buildXell(x.id, false);
        done('ok', 'Build started ✓');
      } else if (it.kind === 'pull') {
        setBusy(it.kind);
        const r = await pullXell(x.id);
        if (r?.merged === false) done('err', r?.reason || 'Pull refused.');
        else done('ok', 'Pulled ✓');
      } else if (it.kind === 'land' || it.kind === 'push') {
        setBusy(it.kind);
        const r = await pushXell(x.id);
        if (r?.landed === false) done('err', r?.reason || 'Push held at the gate.');
        else done('ok', 'Land ✓ (or held at the gate)');
      } else if (it.kind === 'pr') {
        setBusy(it.kind);
        await prXell(x.id);
        done('ok', 'PR raised ✓');
      } else if (it.kind === 'ship') {
        setBusy(it.kind);
        const r = await requestShipXell(x.id, `ship ${x.slug} from the mobile chat`);
        if (r?.ok) done('ok', 'Ship requested ✓');
        else done('err', r?.reason || 'Ship refused.');
      } else if (it.kind === 'sendLand' || it.kind === 'sendShip') {
        const verb = it.kind === 'sendLand' ? 'land' : 'ship';
        setBusy(it.kind);
        const r = await sendXellMessage(x.id, { text: `zee ${verb}` });
        if (r?.sent) done('ok', `Sent “zee ${verb}” ✓`);
        else done('err', r?.reason || r?.error || 'No live zee to reach.');
      }
    } catch (e) { done('err', e?.message || String(e)); }
    finally { setBusy(null); }
  };

  return (
    <div className="mob-sheet-back" onClick={onClose}>
      <div className="mob-sheet mob-menu" onClick={(e) => e.stopPropagation()}>
        <div className="mob-sheet-title">Actions <span className="mob-menu-sub">{x.slug}</span></div>
        {msg && <div className={`mob-menu-msg ${msg.tone}`}>{msg.text}</div>}
        <div className="mob-menu-items">
          {items.map((it) => (
            <button key={it.kind} className={`mob-menu-item${it.tone === 'danger' ? ' danger' : ''}`}
                    onClick={() => run(it)} disabled={busy !== null}>
              <span className="mob-menu-lbl">{it.label}</span>
              {busy === it.kind ? <span className="mob-menu-busy">…</span> : null}
            </button>
          ))}
        </div>
        <a className="mob-menu-item mob-menu-console" href={consoleHref(projectName)}>
          <span className="mob-menu-lbl">🖥 Switch to the full console</span>
        </a>
        <button className="mob-sheet-close" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

// ── terminal: deep-link into the xell's viewer ──────────────────────────────────
export function TerminalSheet({ x, projectName, onClose }) {
  useEscape(onClose);
  const url = x.viewer_url;
  const kind = x.viewer_kind;
  const isWeb = kind === 'web' || (url && /^https?:/.test(url));
  const open = () => {
    if (!url) return;
    if (isWeb) window.open(url, '_blank', 'noopener');
    else openProtocol(url);
    onClose();
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(url); } catch { /* clipboard unavailable */ }
  };
  return (
    <div className="mob-sheet-back" onClick={onClose}>
      <div className="mob-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="mob-sheet-title">Terminal</div>
        {x.zee_id && (
          <div className="mob-sheet-body">
            <a className="mob-btn mob-btn-big" href={terminalHref(projectName, x.id)}
               target="_blank" rel="noopener" onClick={onClose}>⛶ Open full-screen terminal in a new tab</a>
            <p className="mob-sheet-hint">The live in-house terminal for this zee, maximised in its own tab.</p>
          </div>
        )}
        {url ? (
          <div className="mob-sheet-body">
            <p className="mob-sheet-hint">
              {kind === 'ssh-terminal'
                ? 'Deep-link into this cxell\'s SSH session. Opens in your terminal app, or copy the address.'
                : isWeb
                  ? 'Open this xell\'s session in a new tab.'
                  : 'Open this xell\'s session via its protocol deeplink.'}
            </p>
            <code className="mob-sheet-url">{url}</code>
            <div className="mob-sheet-actions">
              <button className="mob-btn" onClick={open}>{kind === 'ssh-terminal' ? 'Open deeplink' : 'Open'}</button>
              <button className="mob-btn ghost" onClick={copy}>Copy</button>
            </div>
          </div>
        ) : (
          <div className="mob-sheet-body">
            <p className="mob-sheet-hint">No terminal link for this xell.</p>
          </div>
        )}
        <button className="mob-sheet-close" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
