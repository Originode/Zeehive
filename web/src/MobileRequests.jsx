import React, { useState } from 'react';
import { decideLanding, withdrawLanding, decideShip, deferShip } from './api.js';
import { mobileRequests, requestStatusLabel, reviewSummary } from './mobileList.js';
import XellLink from './XellLink.jsx';

// ────────────────────────────────────────────────────────────────────────────────
// LAND / SHIP REQUESTS on /m — the human gates, phone-sized.
//
// The same requests the console's LandingPanel / ShipPanel render (fleet.landing / fleet.shipping,
// already in the fleet poll /m makes), and the same API doors they decide through: decideLanding,
// withdrawLanding, decideShip, deferShip. Nothing here is a new authority — a tap is the same
// approve/reject a click in the console is, with the same confirmation text before anything
// irreversible. What the console has and this does not (the diff viewer, a site picker for a
// multi-site prod, unlock-and-ship past a held prod lock) is left to the console, and a refusal from
// the server is shown verbatim so a human knows to go there.
// ────────────────────────────────────────────────────────────────────────────────

const short = (sha) => String(sha || '').slice(0, 8);
const fmtWhen = (d) => {
  if (!d) return '';
  const s = (Date.now() - new Date(d)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(d).toLocaleDateString();
};
const ask = (text) => { try { return window.confirm(text); } catch { return true; } };

export function RequestCard({ item, onDone, onOpenXell = null }) {
  const { type, req, decide } = item;
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(false);
  const isShip = type === 'ship';
  const sha = isShip ? req.commit : req.new_sha;
  const commits = isShip
    ? (req.payload?.ok !== false ? (req.payload?.commits || []) : [])
    : (Array.isArray(req.commits) ? req.commits : []);
  const review = isShip
    ? (Number(req.payload?.summary?.unread) > 0
        ? { tone: 'warn', text: `${req.payload.summary.unread} unread commit${req.payload.summary.unread === 1 ? '' : 's'}` }
        : reviewSummary(req))
    : reviewSummary(req);

  const run = async (kind, fn) => {
    setBusy(kind); setErr(null);
    try { await fn(); onDone?.(); }
    catch (e) { setErr(e?.message || String(e)); }
    finally { setBusy(null); }
  };
  const approve = () => {
    const msg = isShip
      ? `Ship ${short(sha)} to PRODUCTION?\n\nThis deploys the CURRENT TIP of main (${short(sha)}) — every landing on main at this moment, not only ${req.xell_slug}'s work.`
        + `${req.targets?.length ? `\nTargets: ${req.targets.join(', ')}` : ''}${req.reason ? `\nReason: ${req.reason}` : ''}`
      : `Approve landing ${short(sha)} from ${req.xell_slug || 'this xell'} onto ${String(req.ref || '').replace('refs/heads/', '')}?`;
    if (!ask(msg)) return;
    run('approve', () => (isShip ? decideShip(req.id, 'approve') : decideLanding(req.id, 'approve')));
  };
  const reject = () => {
    const msg = isShip
      ? `Reject this ship request from ${req.xell_slug}?`
      : `Reject ${short(sha)}?\n\nThis sha is refused for good — the zee cannot land it by re-pushing.`;
    if (!ask(msg)) return;
    run('reject', () => (isShip ? decideShip(req.id, 'reject') : decideLanding(req.id, 'reject')));
  };
  const withdraw = () => {
    if (!ask(`Withdraw ${short(sha)}?\n\nThe card leaves your screen and nothing is decided — the zee can ask again.`)) return;
    run('withdraw', () => withdrawLanding(req.id, 'withdrawn from the mobile view'));
  };
  const defer = () => {
    if (!ask('Defer this ship? It is set aside (not rejected) so more landings can ride one deploy.')) return;
    run('defer', () => deferShip(req.id));
  };

  const stat = req.stat || {};
  return (
    <div className={`mob-req ${type}${decide ? ' decide' : ''} st-${req.status}`}>
      <div className="mob-req-head">
        <span className="mob-req-kind">{isShip ? '🚀 ship' : '🛬 land'}</span>
        <span className="mob-req-who">{onOpenXell && req.xell_id
          ? <XellLink id={req.xell_id} slug={req.xell_slug} onOpen={({ id }) => onOpenXell(id)} />
          : (req.xell_slug || '(no xell)')}</span>
        <span className={`mob-req-status st-${req.status}`}>{requestStatusLabel(item)}</span>
      </div>
      <div className="mob-req-line">
        <code>{short(sha)}</code>
        {isShip
          ? <> → production{req.targets?.length ? ` · ${req.targets.join(' + ')}` : ''}</>
          : <> → {String(req.ref || '').replace('refs/heads/', '')}{stat.files ? ` · ${stat.files} files +${stat.insertions || 0} −${stat.deletions || 0}` : ''}</>}
        <span className="mob-req-when"> · {fmtWhen(req.requested_at)}</span>
      </div>
      {req.reason && <div className="mob-req-reason">{req.reason}</div>}
      <div className="mob-req-meta">
        <span className={`mob-req-review ${review.tone}`}>{review.tone === 'ok' ? '✓' : '⚠'} {review.text}</span>
        {!isShip && Number(req.holders) > 0 && <span> · {req.holders} queued behind it</span>}
        {isShip && req.payload?.summary?.commits ? <span> · {req.payload.summary.commits} commit{req.payload.summary.commits === 1 ? '' : 's'}</span> : null}
      </div>
      {commits.length > 0 && (
        <button className="mob-req-more" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? '▾' : '▸'} {commits.length} commit{commits.length === 1 ? '' : 's'}
        </button>
      )}
      {open && (
        <ul className="mob-req-commits">
          {commits.slice(0, 30).map((c, i) => (
            <li key={c.short || c.sha || i}><code>{c.short || short(c.sha)}</code> {c.subject}</li>
          ))}
        </ul>
      )}
      {err && <div className="mob-err" onClick={() => setErr(null)}>⚠ {err} <span className="mob-x">✕</span></div>}
      {decide && (
        <div className="mob-req-actions">
          <button className="mob-btn mob-req-approve" disabled={!!busy} onClick={approve}>
            {busy === 'approve' ? '…' : isShip ? '🚀 Ship it' : '✓ Approve'}
          </button>
          <button className="mob-btn ghost mob-req-reject" disabled={!!busy} onClick={reject}>
            {busy === 'reject' ? '…' : 'Reject'}
          </button>
          {isShip
            ? <button className="mob-btn ghost" disabled={!!busy} onClick={defer}>{busy === 'defer' ? '…' : 'Defer'}</button>
            : <button className="mob-btn ghost" disabled={!!busy} onClick={withdraw}>{busy === 'withdraw' ? '…' : 'Withdraw'}</button>}
        </div>
      )}
    </div>
  );
}

// The list of requests for the whole project (list screen) or one xell (detail screen). Decisions
// first, receipts after; a receipt section collapses so it never pushes the xells off the screen.
// onOpenXell(id): tapping the requesting xell's name opens its detail (the list view passes it; the
// per-xell detail does not — you are already looking at that xell).
export default function MobileRequests({ fleet, xellId = null, onDone, compact = false, onOpenXell = null }) {
  const items = mobileRequests(fleet, { xellId });
  const [showDone, setShowDone] = useState(false);
  if (!items.length) return null;
  const open = items.filter((i) => i.decide);
  const done = items.filter((i) => !i.decide);
  return (
    <section className={`mob-reqs${compact ? ' compact' : ''}`} aria-label="land and ship requests">
      {!compact && (
        <div className="mob-reqs-title">
          {open.length ? <>⚑ {open.length} request{open.length === 1 ? '' : 's'} need{open.length === 1 ? 's' : ''} your decision</> : 'Land & ship'}
        </div>
      )}
      {open.map((it) => <RequestCard key={`${it.type}-${it.req.id}`} item={it} onDone={onDone} onOpenXell={onOpenXell} />)}
      {done.length > 0 && (
        <>
          <button className="mob-req-more mob-reqs-done" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone}>
            {showDone ? '▾' : '▸'} {done.length} recent / in progress
          </button>
          {showDone && done.map((it) => <RequestCard key={`${it.type}-${it.req.id}`} item={it} onDone={onDone} onOpenXell={onOpenXell} />)}
        </>
      )}
    </section>
  );
}
