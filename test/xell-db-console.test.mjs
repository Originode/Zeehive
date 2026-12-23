// THE DEV-DATABASE CONTROL IN THE CONSOLE — the operator's door to a re-bind.
//
// The server side of re-binding existed (attachXellDb) and the human report was still "there is no
// way": nothing in the console called it, and nothing SAID a xell had lost its database. This test
// covers the console half, in the two ways this repo tests a browser surface with no browser:
//   • the DECISIONS are pure functions run on the real module (esbuild-transformed): which of the
//     three losses a xell has, what the context-menu row says, and the tooltip's fault line;
//   • the WIRING is asserted against the source, because "an import nothing renders" is the exact
//     bug the prod-data panel shipped with.
// It also pins the boundary the control must never cross: the pickable set comes from the SERVER
// (xellDbState().modes → lib/xell-db.js DEV_DB_MODES), so db-shared-prod / db-prod-readonly cannot
// be offered by this panel even by a typo in it.
import { transformSync } from 'esbuild';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(resolve(here, '..', p), 'utf8');
let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };

const SRC = 'web/src/hive/HiveCanvas.jsx';
const src = read(SRC);
const tmp = 'web/src/hive/.db-console.test-build.mjs';
writeFileSync(tmp, transformSync(src, { loader: 'jsx', format: 'esm' }).code);
let hive;
try { hive = await import('../' + tmp); } finally { rmSync(tmp, { force: true }); }
const { xellTooltipParts, xellContextMenuItems } = hive;

const { xellDbBinding, devDbMenuLabel } = await import('../web/src/dbBinding.js');
const { DEV_DB_MODES } = await import('../server/src/lib/xell-db.js');

const clean = { ahead: 0, behind: 0, files: 0, insertions: 0, deletions: 0, dirty: 0 };
const dbRow = (instances = []) => ({ role: 'db', name: 'db_w', health: 'up', instances });
const worker = (over = {}) => ({
  id: 'w', slug: 'w', zee_type: 'worker', branch: 'spinoff/w', head_commit: 'feedface0000',
  hive_status: 'occ-working', status: 'claimed', task_id: 't', db_coupling: 'db-shared-dev',
  viewer_kind: 'ssh-terminal', viewer_url: 'ssh://w',
  stack: [dbRow(), { role: 'server', name: 'srv_w', health: 'up' }],
  ...over,
});

// ── 1. the three losses, from the payload the console already has ────────────────────────────
console.log('\nevery lost-db state is named from the fleet payload');
const healthy = xellDbBinding(worker());
ok(healthy.lost === null && healthy.coupling === 'db-shared-dev',
   'a bound xell reports no loss');
ok(devDbMenuLabel(worker()) === '🛢 Dev database (shared-dev)',
   `the menu row names the current mode when there is nothing wrong (${devDbMenuLabel(worker())})`);

const noLink = xellDbBinding(worker({ stack: [{ role: 'server', name: 'srv_w' }] }));
ok(noLink.lost === 'link', 'db-shared-dev with no db container linked → lost "link"');
ok(/no database attached/.test(devDbMenuLabel(worker({ stack: [] }))),
   'and the menu row LEADS with the loss, not just the mode');

const cloneOk = xellDbBinding(worker({ db_coupling: 'db-clone',
  stack: [dbRow([{ kind: 'clone', owner_xell_id: 'w', name: 'zee_w' }])] }));
ok(cloneOk.lost === null, 'a db-clone whose clone instance row exists is bound');
const cloneGone = xellDbBinding(worker({ db_coupling: 'db-clone', stack: [dbRow([])] }));
ok(cloneGone.lost === 'clone-db',
   'a db-clone whose clone instance row is gone → lost "clone-db" (the shared db still looks healthy)');
ok(devDbMenuLabel(worker({ db_coupling: 'db-clone', stack: [dbRow([])] })) === '🛢 Bind dev database — clone database gone',
   'the row says Bind (not Dev database) when the clone is gone');

const isoGone = xellDbBinding(worker({ db_coupling: 'db-isolated', stack: [{ role: 'server', name: 's' }] }));
ok(isoGone.lost === 'container', 'db-isolated with no per-xell db container → lost "container"');

const prod = xellDbBinding(worker({ is_production: true, db_coupling: 'db-shared-prod' }));
ok(prod.prod === true && prod.lost === null && prod.coupling === null,
   'a production xell is never a dev binding — no loss is claimed and no row is derived');
const mgr = xellDbBinding(worker({ zee_type: 'manager', db_coupling: 'db-prod-readonly', stack: [dbRow()] }));
ok(mgr.bindingIsProd === true && mgr.lost === null,
   'a manager\'s READ-ONLY prod grant is a production binding, not a dev one');

// ── 2. the context menu and the tooltip ─────────────────────────────────────────────────────
console.log('\nthe menu offers the control and the tooltip names the fault');
const kinds = (x) => xellContextMenuItems(x, clean).map((it) => it.kind);
ok(kinds(worker()).includes('database'), 'a worker is offered a database row');
ok(xellContextMenuItems(worker(), clean).find((it) => it.kind === 'database')?.tone === '',
   'a healthy binding is an ordinary row (no danger tone)');
const lostMenu = xellContextMenuItems(worker({ stack: [{ role: 'server', name: 's' }] }), clean);
ok(lostMenu[0]?.kind === 'database' && lostMenu[0]?.tone === 'danger',
   'a LOST binding LEADS the menu in the danger tone — the one state the hexagon cannot show');
ok(!kinds(worker({ is_production: true })).includes('database'),
   'production gets no database row (its binding is not this control\'s business)');
ok(!kinds(worker({ zee_type: 'manager', db_coupling: 'db-prod-readonly', stack: [dbRow()] })).includes('database'),
   'neither does a MANAGER — a dev-database row beside its read-only prod grant invites the click that drops it');
ok(xellTooltipParts(worker()).dbFault === null, 'a bound xell\'s tooltip carries no db fault');
ok(/lost its dev database/.test(xellTooltipParts(worker({ stack: [] })).dbFault || ''),
   'a lost one does — where a human already looks for the failing check');

// ── 3. the panel's boundary: the pickable set is the server's, and it is dev-only ───────────
console.log('\nthe control can only offer what the server says is pickable');
const panel = read('web/src/XellDatabase.jsx');
ok(/state\.modes\.map/.test(panel),
   'the panel renders the modes the SERVER sent — it keeps no list of its own');
ok(!/['"]db-shared-prod['"]/.test(panel) && !/['"]db-prod-readonly['"]/.test(panel),
   'and no prod coupling appears as a literal in it');
ok(JSON.stringify(DEV_DB_MODES) === JSON.stringify(['db-shared-dev', 'db-clone', 'db-isolated']),
   'the server\'s pickable set is the three dev modes');
ok(/data-testid="xdb-lost-reason"/.test(panel) && /lost_reasons/.test(panel),
   'the panel prints WHY the database is gone before offering anything');
ok(/env_emitted/.test(panel) && /env_error/.test(panel),
   'and reports whether .zeehive.env was actually rewritten — a binding that changed under a stale file is said out loud');
ok(/lost\b/.test(panel) && /data-testid="xdb-current"/.test(panel),
   'the CURRENT mode stays clickable (re-binding the same coupling is the repair)');

// ── 4. the wiring: import, render, dispatch, API, mobile handoff ────────────────────────────
console.log('\nthe control is wired end to end in the console');
const app = read('web/src/App.jsx');
ok(/import XellDatabase from '\.\/XellDatabase\.jsx'/.test(app), 'App.jsx imports the panel');
ok(/<XellDatabase /.test(app) && /dbXell &&/.test(app),
   'App.jsx renders it behind its own state (an import nothing renders is the old bug)');
ok(/kind === 'database'/.test(app) && /setDbXell\(x\)/.test(app),
   'the flower/menu action opens it (kind database → setDbXell)');
const api = read('web/src/api.js');
ok(/export const getXellDb = \(xellId\) => siteCall\(`\/api\/xells\/\$\{xellId\}\/db`, 'GET'\)/.test(api),
   'the panel reads GET /api/xells/:id/db');
ok(/export const bindXellDb = \(xellId, body\) => siteCall\(`\/api\/xells\/\$\{xellId\}\/db`, 'POST', body\)/.test(api),
   'and binds through POST /api/xells/:id/db (the existing attach route)');
const routes = read('server/src/api/routes.js');
ok(/router\.get\('\/xells\/:id\/db',/.test(routes) && /router\.post\('\/xells\/:id\/db',/.test(routes),
   'the server exposes both the read and the attach');
const mobile = read('web/src/MobileChat.jsx');
ok(/it\.kind === 'database'/.test(mobile),
   'the mobile menu hands the console-only panel off to the full console instead of dying silently');
ok(/\.xdb-lost \{/.test(read('web/src/styles.css')),
   'the lost state has its own styling (it must not look like a healthy binding)');

console.log(fail ? `\n${fail} FAILED` : '\nall good');
process.exit(fail ? 1 : 0);
