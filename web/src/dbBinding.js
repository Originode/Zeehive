// WHICH DEV DATABASE A XELL HAS — AND WHETHER IT STILL HAS ONE, in the console.
//
// Pure functions over the xell row the fleet ALREADY ships (server/src/lib/fleet.js decorateXell):
// its `db_coupling` and its `stack` — the container rows it is linked to, each db row carrying its
// db_instance rows as `instances`. No extra request, no second source of truth: the honeycomb's
// tooltip and context menu ask the payload they already have, and the re-bind panel
// (XellDatabase.jsx) asks the server for the authoritative answer (GET /xells/:id/db).
//
// The three ways a xell LOSES its dev database — the same three server/src/lib/xell-db.js
// xellDbState() reports — because each one looks healthy from a different angle:
//   link      — nothing role='db' is linked to it (shared-dev / shared-prod / read-only)
//   clone-db  — coupling says db-clone, but its clone db_instance row is gone (the database was
//               dropped) while the shared dev db it lives in is still there and healthy
//   container — coupling says db-isolated, but its per-xell db container row is gone
export const DB_LOSS = {
  link: 'no database attached',
  'clone-db': 'clone database gone',
  container: 'db container gone',
};

// The xell's db binding as the fleet payload shows it. `prod` xells are excluded on purpose: their
// database is not a dev binding, and re-pointing one is its own gated path (lib/xell-prod.js).
export function xellDbBinding(x) {
  if (!x?.id || x.is_production) {
    return { prod: !!x?.is_production, bindingIsProd: false, coupling: null, db: null, lost: null, lostLabel: null };
  }
  const db = (x.stack || []).find((c) => c.role === 'db') || null;
  const coupling = x.db_coupling || null;
  // A MANAGER (or a human-granted hotfix xell) holds PRODUCTION, full or read-only. That is not a
  // dev binding: there is nothing here to re-bind, and a dev-database row beside it would invite a
  // click that silently drops the grant. The panel refuses it for the same reason (the server sends
  // no modes) — the row is simply not drawn.
  const bindingIsProd = coupling === 'db-shared-prod' || coupling === 'db-prod-readonly';
  if (bindingIsProd) return { prod: false, bindingIsProd: true, coupling, db, lost: null, lostLabel: null };
  let lost = null;
  if (coupling === 'db-clone') {
    // The clone's instance rows ride on the db container, so with no link the console cannot see
    // whether the clone itself survived — say the container is unattached (the server's state read
    // resolves both halves), rather than guess the database is gone.
    if (!db) lost = 'link';
    else if (!(db.instances || []).some((i) => i.kind === 'clone' && i.owner_xell_id === x.id)) lost = 'clone-db';
  } else if (coupling === 'db-isolated') {
    if (!db) lost = 'container';
  } else if (coupling && !db) {
    lost = 'link';
  }
  return { prod: false, bindingIsProd: false, coupling, db, lost, lostLabel: lost ? DB_LOSS[lost] : null };
}

// The context-menu row: the action, plus the state that makes it urgent. A lost binding leads with
// WHAT is gone — a hexagon cannot show it (a dropped clone and a healthy shared db look identical).
export function devDbMenuLabel(x) {
  const b = xellDbBinding(x);
  if (b.lost) return `🛢 Bind dev database — ${b.lostLabel}`;
  return `🛢 Dev database (${String(b.coupling || 'none').replace(/^db-/, '')})`;
}
