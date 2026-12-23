import React, { useCallback, useEffect, useState } from 'react';
import { bindXellDb, extractXellEnv, getXellDb } from './api.js';
import { showAlert, showConfirm } from './Dialog.jsx';

// THE XELL'S DEV DATABASE — what it is bound to, and the door that gives one back (work item:
// "re-bind a dev database to a xell that lost its own").
//
// Before this panel the ONLY way to re-point a xell was a raw POST /api/xells/:id/db, and nothing
// said a xell had lost its database at all: xell.db_coupling kept claiming a binding while
// .zeehive.env carried no DATABASE_URL (the link row gone, the clone database dropped, the isolated
// container removed). So the panel does two jobs, in this order:
//   1. SAY WHAT IS BROKEN — the server's xellDbState() names the loss (GET /xells/:id/db), and the
//      panel prints it before offering anything, because "which database am I about to replace" is
//      the question a human actually asks first;
//   2. RE-BIND — one button per DEV mode. The server sends the pickable set and it is dev-only by
//      construction (DEV_DB_MODES): db-shared-prod / db-prod-readonly are deliberately NOT offered
//      here, because production binding is its own gated path (Ship / Prod data / manager mint) and
//      must never be one click beside a dev binding.
//
// The current mode stays clickable on purpose: re-binding the SAME coupling is the repair (a
// db-clone whose clone was dropped is restored by binding db-clone again).
const MODE_TITLE = {
  'db-shared-dev': 'Shared dev database',
  'db-clone': 'Own clone database',
  'db-isolated': 'Own isolated container',
};

// What pressing a mode does, in the operator's terms — including the two things people get wrong:
// an existing clone is KEPT (a re-bind must not silently reset a zee's work), and a running process
// keeps the environment it started with.
function confirmText(xell, mode) {
  const head = `Re-bind ${xell.slug} → ${MODE_TITLE[mode.mode] || mode.mode}?\n\n`;
  const body = {
    'db-shared-dev':
      'The xell is re-pointed at this project\'s SHARED dev database. Its schema is frozen — other '
      + 'xells share it, so write migrations instead of DDL. Nothing is provisioned.',
    'db-clone':
      'The xell gets its own database inside the shared dev postgres (a template copy, seconds). An '
      + 'existing clone is KEPT — re-binding never resets the work already in it; a MISSING one is '
      + 'created again.',
    'db-isolated':
      'The xell gets its own postgres container. This control requests no dump, so a newly created '
      + 'one starts EMPTY — schema-only copies are what `zee db-catchup --restore` is for. An '
      + 'existing container of the same name is reused, not replaced in place.',
  }[mode.mode] || mode.description || '';
  return head + body
    + '\n\nIts .zeehive.env is rewritten for the new binding, so DATABASE_URL follows it. A process '
    + 'already running keeps the environment it started with — restart the role to pick this up.';
}

export default function XellDatabase({ xell, onClose, onChanged }) {
  const [state, setState] = useState(null);   // xellDbState() — the authoritative binding + losses
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);     // the mode currently being bound
  const [bound, setBound] = useState(null);   // the last attachXellDb() result on this screen

  const load = useCallback(() => {
    setErr(null);
    getXellDb(xell.id).then((s) => setState(s || null)).catch((e) => setErr(e?.message || String(e)));
  }, [xell.id]);
  useEffect(load, [load]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const apply = async (mode) => {
    if (!(await showConfirm(confirmText(xell, mode), { okLabel: mode.current ? 'Re-bind' : 'Bind' }))) return;
    setBusy(mode.mode); setErr(null); setBound(null);
    try {
      const r = await bindXellDb(xell.id, { coupling: mode.mode });
      setBound(r);
      load();
      onChanged?.();
    } catch (e) { setErr(e?.message || String(e)); }
    finally { setBusy(null); }
  };

  const lost = state?.lost || [];
  // A production xell AND a xell whose binding IS production (a manager's read-only grant, a
  // human's full hotfix bind) both get no pickable modes from the server. Say WHY rather than
  // showing an empty list that reads like a broken panel.
  const prod = state?.xell?.is_production || state?.binding_is_prod;

  return (
    <div className="disp-overlay" onClick={onClose}>
      <div className="disp xdbas" role="dialog" aria-label="Xell dev database" onClick={(e) => e.stopPropagation()}>
        <div className="disp-head">
          <span className="disp-title">🛢 {xell.slug} — dev database</span>
          <button className="disp-x" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="xdb-body">
          {err && <div className="disp-err" data-testid="xdb-err">{err}</div>}
          {!state && !err && <div className="disp-note">reading this xell's binding…</div>}

          {state && (
            <>
              {prod ? (
                <div className="xdb-now" data-testid="xdb-prod">
                  <div className="xdb-head">
                    {state.xell?.is_production
                      ? 'production xell — no dev binding to re-point'
                      : `${state.coupling} — a production-backed binding, not a dev database`}
                  </div>
                  <div className="disp-hint">
                    {state.xell?.is_production
                      ? 'Its database is production, and that binding has its own gated paths (a ship, a prod-data grant, or a manager\'s read-only mint). It is never re-pointed from this control.'
                      : 'This xell holds production (full or read-only) — a manager grant or a human\'s hotfix bind. Re-pointing it would drop that grant, so this control does not offer it: production binding stays with its own gated paths.'}
                  </div>
                </div>
              ) : (
                <div className="xdb-now" data-testid="xdb-now">
                  <div className="xdb-head">
                    <b data-testid="xdb-coupling">{state.coupling || '(none)'}</b>
                    {state.container?.tier && <span className="xdb-tier">{state.container.tier}</span>}
                    {lost.length > 0
                      ? <span className="xdb-lost-chip" data-testid="xdb-lost">⚠ lost</span>
                      : <span className="xdb-ok-chip" data-testid="xdb-ok">✓ bound</span>}
                  </div>

                  {lost.length > 0 && (
                    <div className="xdb-lost" data-testid="xdb-lost-reason">
                      <b>This xell has lost its dev database.</b>
                      <ul>
                        {state.lost_reasons.map((r) => <li key={r}>{r}</li>)}
                      </ul>
                      Re-binding below gives it one again — the xell is not re-provisioned.
                    </div>
                  )}

                  <div className="xdb-facts">
                    <div><span className="k">container</span>{' '}
                      <code>{state.container?.name || '(none linked)'}</code>
                      {state.container?.host ? <span className="xdb-mut"> · {state.container.host}{state.container.host_port ? `:${state.container.host_port}` : ''}</span> : null}
                    </div>
                    {state.clone_db && (
                      <div><span className="k">clone database</span> <code>{state.clone_db}</code></div>
                    )}
                    <div><span className="k">DATABASE_URL</span>{' '}
                      {state.dsn_present
                        ? <code className="xdb-dsn">{state.dsn_masked}</code>
                        : <span className="xdb-mut" data-testid="xdb-no-dsn">not projected — the zee is running with no database</span>}
                      {state.dsn_source ? <span className="xdb-mut"> · {state.dsn_source}</span> : null}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {state && !prod && (
            <div className="xdb-pick">
              <div className="disp-label">Bind a dev database</div>
              {state.modes.map((m) => (
                <button key={m.mode} className={`xdb-opt${m.current ? ' on' : ''}`}
                        data-testid={`xdb-mode-${m.mode}`} disabled={!!busy}
                        onClick={() => apply(m)}>
                  <b>{MODE_TITLE[m.mode] || m.mode}</b>
                  {m.current && <span className="xdb-cur" data-testid="xdb-current">{lost.length ? 'current — re-bind to repair' : 'current'}</span>}
                  {busy === m.mode && <span className="xdb-busy">working…</span>}
                  <span className="xdb-desc">{m.description}</span>
                </button>
              ))}
            </div>
          )}

          {bound && (
            <div className={`xdb-result${bound.env_emitted ? '' : ' bad'}`} data-testid="xdb-result">
              <b>{bound.env_emitted ? '✓ bound' : '⚠ bound, but the file was not rewritten'}</b>
              {' '}— {bound.coupling} on <code>{bound.container}</code>
              {bound.database ? <> / <code>{bound.database}</code></> : null}.
              {bound.env_emitted
                ? ' .zeehive.env was re-projected, so its DATABASE_URL names this database.'
                : ` The binding changed but .zeehive.env kept its old contents (${bound.env_error}) — fix that before the zee relies on it.`}
            </div>
          )}
        </div>

        <div className="disp-foot">
          <button className="disp-cancel" data-testid="xdb-extract" onClick={async () => {
            try {
              const r = await extractXellEnv(xell.id);
              await showAlert(
                <pre style={{ whiteSpace: 'pre-wrap', margin: 0, maxHeight: 360, overflow: 'auto', fontFamily: 'monospace', fontSize: 12 }}>{r.text || '(empty)'}</pre>,
                { title: `${xell.slug} — .zeehive.env on disk` });
            } catch (e) { setErr(e?.message || String(e)); }
          }}>view .zeehive.env</button>
          <span className="disp-hint" style={{ flex: 1 }}>
            Dev bindings only. Production binding stays with the ship / prod-data gates.
          </span>
          <button className="disp-cancel" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
