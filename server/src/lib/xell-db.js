// Choose which database a xell works against.
//
// A pooled xell is provisioned on the shared DEV db (pool_config.default_db_coupling). Three real
// needs break that:
//   • "start from the latest prod data"  → db-isolated: its OWN postgres, restored from a dump.
//   • "hotfix against prod"              → db-shared-prod: attach the live prod container.
//   • "this xell changes the SCHEMA"     → db-clone: its own DATABASE inside the shared dev
//     postgres, cloned in seconds from a maintained template. Two xells doing DDL on the ONE
//     shared dev db each tripped the other's /ooney schema gate (the gate diffs the xell's
//     catalog against prod, and a shared catalog is shared blame) — a clone makes
//     "my database = prod + MY migrations" checkable per xell.
//
// The db_coupling enum already had the first three; only db-shared-dev was ever implemented, so
// db-isolated and db-shared-prod silently linked NOTHING and the xell had no database at all.
//
// SAFETY: db-shared-prod points a zee at LIVE PRODUCTION DATA. Nothing here is reversible by the
// orchestrator — a bad UPDATE is a real outage. It is never a default, it must be asked for, and
// the binding shouts about it (see bindingFor).
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { config } from '../config.js';
import { q, one } from '../db/pool.js';
import { broadcast } from '../lib/events.js';
import { logline } from '../lib/logbus.js';
import { computePorts, sameDatabase } from './provision.js';
import { dbIdentity } from './projects.js';
import { resolveSite } from './sites.js';
import { namingFor } from './manifest.js';
import { resolveBash } from './bash.js';
import { execPsql, cloneInstanceFor, templateInstanceFor, upsertInstance, deleteInstance }
  from './db-instances.js';
import { ensureDbContainerConnPw } from './machines.js';

const MODE = process.env.PROVISION_MODE === 'real' ? 'real' : 'simulate';

export const DB_MODES = {
  'db-shared-dev': 'the shared dev database (default) — other xells share it; its SCHEMA is frozen (write migrations instead)',
  'db-clone': 'its OWN database inside the shared dev postgres, cloned in seconds from a maintained template — for xells doing schema/migration work',
  'db-shared-prod': 'the LIVE PRODUCTION database — writes are real and irreversible',
  'db-prod-readonly': 'the LIVE PRODUCTION database, READ-ONLY — a per-xell postgres role granted SELECT and nothing else (manager zees)',
  'db-isolated': 'its own postgres container, restored from a dump (e.g. the latest prod backup)',
};

// The modes an OPERATOR may pick from the console's "bind / re-bind dev database" control. Prod is
// deliberately ABSENT: db-shared-prod and db-prod-readonly stay on their own gated paths
// (lib/xell-prod.js and the manager bind), never a click sitting beside a dev binding. Listed
// here — next to the enum — so the route, the panel and its test read the same list.
export const DEV_DB_MODES = ['db-shared-dev', 'db-clone', 'db-isolated'];

// The container rows carry LOGICAL names (omnibiz_db_dev / omnibiz_db_prod) but the real daemons
// run versioned ones (omnibiz_db_dev_gis / omnibiz_db_prod_v184). `docker exec omnibiz_db_dev`
// hits the stale postgres:18beta1 container instead — the split-brain hazard.
//
// STOP GUESSING NAMES — RESOLVE FROM REGISTRY IDENTITY. The old resolver took the FIRST running
// container whose name merely STARTED WITH `${logicalName}_`. That is name-shape inference, and it
// manufactured a live prod incident (2026-07-23): a dev clone minted as
// `omnibiz_db_prod_dev_local_mardale_prod` is a prefix-extension of `omnibiz_db_prod`, so it
// matched the scan; `docker ps` lists newest first, the clone was newer, and a prod ship applied
// its migrations to a 7.7MB throwaway while reporting success. Identity now comes from things a
// name cannot lie about:
//   • a container that IS another registry row is never the answer for THIS row (the clone has its
//     OWN row at tier=dev — excluding registered names alone kills this whole bug class), and
//   • the NAME the row records, versioned (`<logical>_<suffix>`) — the fleet mints every db container
//     that way (machines.js: `<project>_db_dev_<machine>`), while the published HOST PORT the
//     registry records for the row (5432 → real prod; 32768 → clone) only DISAMBIGUATES among the
//     containers that name already claims.
// A published port is NOT an identity, and trusting it as one re-created the same class of bug from
// the other side: `pickDbContainer` selected a container BECAUSE `docker ps` reported it publishing
// the row's recorded host_port, and the prod-migration guard (shipmigrate.js assertProdDbTarget)
// then inspected that same container and required it to publish that same host_port — the same fact
// from the same daemon, so on that path the guard could only confirm its own premise. A stranger
// publishing 5432 (on the mardale-prod host, 5432 is the HOST's own postgres port) was accepted as
// prod and a prod migration ran in it. Identity is therefore the row's NAME, and the port filters
// within it. Ambiguity is REFUSED, never coin-flipped: for a prod migration a wrong guess is worse
// than a failed resolve.

// Parse `docker ps --format '{{.Names}}\t{{.Ports}}'` into [{name, hostPorts:Set<number>}].
// A ports cell looks like "0.0.0.0:5432->5432/tcp, :::5432->5432/tcp" or "32768->5432/tcp"; the
// published host port is the number immediately before `->`.
function parsePsPorts(stdout) {
  return (stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const [name = '', ports = ''] = line.split('\t');
    const hostPorts = new Set();
    for (const m of ports.matchAll(/(?:^|[\s,])(?:[\d.]+:|:::)?(\d+)->/g)) hostPorts.add(Number(m[1]));
    return { name: name.trim(), hostPorts };
  }).filter((e) => e.name);
}

// Pure decision (no I/O, exported for tests). `running` = [{name, hostPorts}] from docker ps on
// this context; `target` = { name (logical), host_port }; `registeredElsewhere` = the names that
// belong to a DIFFERENT registry row. Returns { name, via } or { ambiguous, candidates }.
//
// IDENTITY IS THE NAME THE ROW CLAIMS; THE RECORDED ADDRESS ONLY DISAMBIGUATES. A published host
// port cannot be an identity — any container on the host may bind it, and on the mardale-prod host
// 5432 is the HOST's own postgres port. So a container whose name this row cannot claim is never
// returned, whatever it publishes.
export function pickDbContainer(running, target, registeredElsewhere = new Set()) {
  const logical = target.name;
  const wantPort = target.host_port != null ? Number(target.host_port) : null;
  // A running container that owns its own (different) registry row is by definition not the
  // container for THIS row — exclude it before any matching. This single guard is what makes the
  // clone unpickable when resolving prod.
  const cand = running.filter((c) => !registeredElsewhere.has(c.name));

  // 1. The logical name itself is running — unambiguously the container.
  const exact = cand.find((c) => c.name === logical);
  if (exact) return { name: exact.name, via: 'exact' };

  // 2. The row's own NAME, versioned: the fleet mints a db container as `<logical>_<suffix>`
  //    (omnibiz_db_prod → omnibiz_db_prod_v184; machines.js mints every dev db as
  //    `<project>_db_dev_<machine>`). A name the row cannot claim is not this row's container, no
  //    matter what it publishes — which is why the resolver stops here rather than at the port.
  const versioned = cand.filter((c) => c.name.startsWith(`${logical}_`));
  if (!versioned.length) {
    // Nothing carries the row's name. Fall back to the logical name (as the old resolver did on any
    // miss) rather than hand over an unidentifiable container as if it were this row's. Callers that
    // need certainty (a prod migration) assert the target independently before writing and refuse.
    return { name: logical, via: 'fallback', unresolved: true };
  }

  // 3. Among the containers the row's NAME claims, the recorded host_port disambiguates.
  if (wantPort != null) {
    const byPort = versioned.filter((c) => c.hostPorts.has(wantPort));
    if (byPort.length === 1) return { name: byPort[0].name, via: 'port' };
    if (byPort.length > 1) return { ambiguous: true, candidates: byPort.map((c) => c.name) };
    // Exactly one claimable name that does NOT publish the recorded port: hand it over so the
    // caller's guard refuses on the ADDRESS — a registry fact this resolver did not use to pick it.
    if (versioned.length === 1) return { name: versioned[0].name, via: 'prefix' };
    return { ambiguous: true, candidates: versioned.map((c) => c.name) };
  }

  if (versioned.length === 1) return { name: versioned[0].name, via: 'prefix' };
  return { ambiguous: true, candidates: versioned.map((c) => c.name) };
}

// The names of every OTHER db container in the registry — the exclusion set for pickDbContainer.
async function otherRegisteredDbNames(exceptName) {
  const rows = await q(`SELECT name FROM container WHERE role='db'`);
  const s = new Set(rows.map((r) => r.name));
  s.delete(exceptName);
  return s;
}

function dockerPsSync(ctx, timeout) {
  const r = spawnSync('docker', ['--context', ctx, 'ps', '--format', '{{.Names}}\t{{.Ports}}'],
    { encoding: 'utf8', timeout, windowsHide: true });
  return r.status === 0 ? parsePsPorts(r.stdout) : null;
}

function dockerPsAsync(ctx, timeout = 30000) {
  return new Promise((res) => {
    let out = '', child;
    try { child = spawn('docker', ['--context', ctx, 'ps', '--format', '{{.Names}}\t{{.Ports}}'], { windowsHide: true }); }
    catch { return res(null); }
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeout);
    child.stdout?.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(t); res(null); });
    child.on('close', (code) => { clearTimeout(t); res(code === 0 ? parsePsPorts(out) : null); });
  });
}

// Resolve the running container for a logical db name via registry identity. Blocking (spawnSync)
// — intended for the migration / drift / bind paths, NOT the guard hot path (use the Cached
// variant there). Pass { row } when you already have the container row (its host_port disambiguates
// and saves a lookup). THROWS on ambiguity: a prod migration must refuse rather than pick.
export async function resolveRealDbContainer(ctx, logicalName, { timeout = 15000, row = null } = {}) {
  if (!ctx || !logicalName) return logicalName;
  const running = dockerPsSync(ctx, timeout);
  if (!running) return logicalName;                 // docker unreachable → logical (as before)
  const known = row || await one(
    `SELECT host_port FROM container WHERE role='db' AND docker_ctx=$1 AND name=$2 LIMIT 1`,
    [ctx, logicalName]);
  const registered = await otherRegisteredDbNames(logicalName);
  const pick = pickDbContainer(running, { name: logicalName, host_port: known?.host_port ?? null }, registered);
  if (pick.ambiguous) {
    throw new Error(`cannot resolve the real container for ${logicalName} on ${ctx}: `
      + `${pick.candidates.length} candidates match and none is confirmable (${pick.candidates.join(', ')}). `
      + 'Refusing to guess — resolve the collision or record the row\'s host_port.');
  }
  return pick.name;
}

// Same resolution, but safe to call on the prod-guard's hot path. The guard gives its whole
// db-access request a bounded curl budget and FAILS CLOSED on a timeout, so a blocking
// `docker ps` against a remote prod context — a network round-trip over a link that is sometimes
// 68KB/s — turns a slow day into "the zee is denied and told it may not deploy by hand". That
// happened live: the ESR migration xell, human-bound to prod, was denied its own database on
// every call where mardale answered slower than the budget, and allowed on the rare fast one —
// a gate that FLAPS teaches a zee that the gate is noise.
//
// So this NEVER blocks on the network. A cached hit is served even when stale; staleness only
// kicks off a background refresh. A cache MISS returns the LOGICAL name immediately (and refreshes
// in the background) — it no longer waits up to 3s on a cold docker ps, removing the last network
// round-trip from the hot path entirely. The logical name is safe here: the guard's substring
// match still tolerates it against a versioned container (omnibiz_db_prod is a prefix of
// omnibiz_db_prod_v184), and the registry-identity refresh sharpens it to the exact name shortly
// after. Ambiguity in the background refresh keeps the last known (or logical) name — the guard
// never sees a thrown error.
const nameCache = new Map();
const NAME_TTL_MS = 5 * 60 * 1000;
const refreshing = new Set();

function refreshRealDbName(ctx, logicalName, key) {
  if (refreshing.has(key)) return;
  refreshing.add(key);
  (async () => {
    try {
      const running = await dockerPsAsync(ctx);
      if (!running) return;               // keep serving the last known name; retry at next TTL
      const known = await one(
        `SELECT host_port FROM container WHERE role='db' AND docker_ctx=$1 AND name=$2 LIMIT 1`,
        [ctx, logicalName]);
      const registered = await otherRegisteredDbNames(logicalName);
      const pick = pickDbContainer(running, { name: logicalName, host_port: known?.host_port ?? null }, registered);
      // Ambiguous → do not cache a guess; keep the last known / logical name.
      if (!pick.ambiguous) nameCache.set(key, { name: pick.name, at: Date.now() });
    } catch { /* keep serving the last known name */ }
    finally { refreshing.delete(key); }
  })();
}

export function resolveRealDbContainerCached(ctx, logicalName, now = Date.now()) {
  if (!ctx || !logicalName) return logicalName;
  const key = `${ctx}::${logicalName}`;
  const hit = nameCache.get(key);
  if (hit) {
    if (now - hit.at >= NAME_TTL_MS) {
      hit.at = now;                       // bump first: one refresh per expiry, even if it fails
      refreshRealDbName(ctx, logicalName, key);
    }
    return hit.name;
  }
  // Cold miss: NEVER block the hot path. Serve the logical name now, resolve in the background.
  nameCache.set(key, { name: logicalName, at: now });
  refreshRealDbName(ctx, logicalName, key);
  return logicalName;
}

async function sharedDb(projectId, tier) {
  return one(
    `SELECT * FROM container WHERE project_id=$1 AND role='db' AND tier=$2 AND isolation='shared' LIMIT 1`,
    [projectId, tier]);
}

// Does this project's registered production database resolve to the managing instance's own
// meta-DB? When ZEEHIVE orchestrates ITSELF the answer is yes: the prod row's DSN is the same
// postgres the queenzee is connected to. That is the structural reason a WRITABLE
// db-shared-prod bind is refused — a nested queenzee handed that DSN would reconcile (and reap)
// live xells. READ-ONLY (db-prod-readonly, a minted SELECT-only role) is the legitimate exemption;
// prod DATA *writes* go through `zee seed` (queenzee runs landed SQL; the zee never holds the DSN).
//
// Compared via the FAIL-CLOSED boolean (sameDatabase): DB-LEVEL identity first (cluster
// system_identifier + database name — a 10.x published address and meta-db:5432 that name the same
// postgres compare equal), and when the identity is UNMEASURABLE it falls back to the old
// host:port+dbname string comparison — if the strings name the same database, still refuse. A false
// "not the meta-DB" is the dangerous answer HERE: it PERMITS a writable bind to the orchestrator's
// own database. Unmeasurable must never mean SAFE (see sameDatabase / sameDatabaseByHostPort in
// lib/provision.js). The INPROC projection, by contrast, wants null to mean "not proven" — different
// direction, different collapse.
// Used by attachXellDb (attach-time refusal), selfProdRequest (refuse the ask before a human is
// bothered) and decideProdBind (refuse confirm so a leftover pending ask cannot half-confirm).
export async function projectProdIsManagingMeta(projectId) {
  const target = await sharedDb(projectId, 'prod');
  if (!target) return { isMeta: false, dsn: null };
  const dbid = await dbIdentity(projectId);
  const dsn = target.conn_ref || derivedTcpDsn(target, dbid);
  if (!dsn) return { isMeta: false, dsn: null };
  return { isMeta: await sameDatabase(dsn, config.databaseUrl), dsn };
}

// The ONE refusal sentence for a writable bind to the managing meta-DB. Attach, the zee's
// `zee prod` ask, and the human confirm button all use this so the door they are pointed at
// (zee seed) is the same one in every surface — the previous attach-only message named only the
// READ path (manager) and the throwaway copies, and left zees (and humans) without the write path.
export function managingMetaWritableRefusal(slug, dsn = null) {
  const masked = String(dsn || config.databaseUrl).replace(/:[^:@/]+@/, ':***@');
  return `REFUSING to bind ${slug} to production: this project's production database `
    + `IS the managing instance's own meta-DB (${masked}). `
    + 'A writable xell on the orchestrator\'s own database would let a nested queenzee reap live '
    + 'xells. To CHANGE rows in production: write an idempotent file under server/sql/seeds/, '
    + '`zee land`, then `zee seed --file <name>.sql --reason "…"` — a human reads the SQL and the '
    + 'queenzee runs it; you never hold the live DSN. To READ production: dispatch as a MANAGER '
    + '(db-prod-readonly). To work against a prod-shaped copy without touching live: db-isolated '
    + '(own db from the latest prod dump), db-clone, or db-shared-dev.';
}

// ── db-clone: a per-xell DATABASE inside the shared dev postgres ──────────────
//
// CREATE DATABASE … TEMPLATE is a file-level copy: schema AND data, in seconds, zero extra
// containers. The catch is postgres refuses to copy a database with active connections — which
// the live shared dev db always has — so the source of clones is a maintained TEMPLATE database
// (<db>_zeehive_tpl), rebuilt from the live db via an in-container pg_dump|psql (slow, but
// tolerant of connections) and kept datallowconn=false so nothing can ever sit on it.
//
// Every database this section creates or drops is a db_instance ROW too (migration 019) — the
// container's card can then say what it contains, and discovery can catch what leaked.

// `docker exec <c> sh -c <cmd>` — for the pg_dump|psql pipe, which must run INSIDE the container
// (no network transfer, and the versions match by construction). Never rejects.
function dockerSh(ctx, container, cmd, timeout = 1800000) {
  return new Promise((res) => {
    let out = '', err = '', child;
    try { child = spawn('docker', ['--context', ctx, 'exec', '-i', container, 'sh', '-c', cmd], { windowsHide: true }); }
    catch (e) { return res({ ok: false, out: '', err: String(e?.message || e) }); }
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeout);
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(t); res({ ok: false, out, err: String(e?.message || e) }); });
    child.on('close', (code) => { clearTimeout(t); res({ ok: code === 0, out, err }); });
  });
}

function projectDbId(project) {
  return {
    user: project.db_user || config.prodDbUser || 'postgres',
    name: project.db_name || config.prodDbName || 'omnibiz',
  };
}

// A TCP DSN derived from a db container row that records NO conn_ref but IS published on the
// network (host + host_port). This is how the omnibiz prod db bug happened: `omnibiz_db_prod`
// carries host=10.2.0.16, host_port=5432 and an EMPTY conn_ref, so every path that answers "how do
// I reach my database" fell through to `docker --context mardale-prod exec -i … psql` — a verb a
// CXELL zee cannot run (no docker CLI), while the address itself was reachable the whole time (the
// cage firewall deliberately leaves a prod-bound xell's own prod db unblocked). The zee reported
// "cannot reach production db" about a database that was online and one TCP dial away.
//
// Passwordless by design — conn_refs are "parameters, not secrets" (see provision.js): the
// credential, when one is needed over TCP, arrives through the project's PROD environment vars
// merged into the same .zeehive.env, never through a DSN stored in the inventory.
// Returns null when the row has no published address: no address is a fixable state, a guessed
// one is a silent wrong database.
export function derivedTcpDsn(row, dbid = {}, database = null) {
  if (!row?.host || !row?.host_port) return null;
  const user = dbid.user ? `${encodeURIComponent(dbid.user)}@` : '';
  return `postgresql://${user}${row.host}:${row.host_port}/${database || dbid.name || ''}`;
}

// A postgres identifier from the slug: zee_<slug>, [a-z0-9_] only, inside the 63-char limit.
// Recorded as a db_instance row at creation, so a later xell RENAME cannot orphan the database.
export function cloneDbNameFor(slug) {
  const base = String(slug || '').toLowerCase().replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '').slice(0, 55);
  return `zee_${base || 'xell'}`;
}

const tplName = (dbid) => `${dbid.name}_zeehive_tpl`;
const TPL_MAX_AGE_MS = Number(process.env.CLONE_TPL_MAX_AGE_MS) || 6 * 3600 * 1000;
const TPL_BUILD_TIMEOUT_MS = Number(process.env.CLONE_TPL_TIMEOUT_MS) || 1800000;

// One rebuild per container at a time, in-process. Two dispatches racing would otherwise DROP
// the template out from under each other's restore; the queenzee is a single process, so a Map
// of in-flight promises is a sufficient mutex.
const tplBuilds = new Map();

// Ensure <db>_zeehive_tpl exists in the shared dev container and is younger than
// CLONE_TPL_MAX_AGE_MS. Returns { tpl, rebuilt }.
async function ensureCloneTemplate(project, devC) {
  const dbid = projectDbId(project);
  const tpl = tplName(dbid);
  if (MODE !== 'real') return { tpl, rebuilt: false };

  const inflight = tplBuilds.get(devC.id);
  if (inflight) return inflight;

  const run = (async () => {
    const ctx = devC.docker_ctx;
    const real = await resolveRealDbContainer(ctx, devC.name, { row: devC });
    const have = await execPsql(ctx, real, dbid.user, `SELECT 1 FROM pg_database WHERE datname='${tpl}'`);
    const inst = await templateInstanceFor(devC.id);
    const fresh = inst?.refreshed_at && (Date.now() - new Date(inst.refreshed_at).getTime()) < TPL_MAX_AGE_MS;
    if (have.ok && have.out.trim() === '1' && fresh) return { tpl, rebuilt: false };

    logline('xell-db', `rebuilding clone template ${tpl} from ${dbid.name} in ${real} — `
      + 'in-container pg_dump|psql (slow is fine; clones from it are seconds)');
    // FORCE kicks any straggler connection; the template is never anyone's working database.
    let r = await execPsql(ctx, real, dbid.user, `DROP DATABASE IF EXISTS "${tpl}" WITH (FORCE)`);
    if (!r.ok) throw new Error(`template drop failed: ${r.err.trim().slice(-200)}`);
    r = await execPsql(ctx, real, dbid.user, `CREATE DATABASE "${tpl}"`);
    if (!r.ok) throw new Error(`template create failed: ${r.err.trim().slice(-200)}`);
    // No ON_ERROR_STOP here: a plain-SQL dump of an extension-bearing db (postgis) emits a few
    // harmless permission/comment errors. The emptiness check below is the real verdict.
    r = await dockerSh(ctx, real,
      `pg_dump -U ${dbid.user} -d ${dbid.name} | psql -q -U ${dbid.user} -d ${tpl}`, TPL_BUILD_TIMEOUT_MS);
    if (!r.ok) throw new Error(`template restore failed: ${r.err.trim().slice(-300)}`);
    const count = await execPsql(ctx, real, dbid.user,
      `SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')`,
      { db: tpl });
    if (!count.ok || Number(count.out.trim()) === 0) {
      throw new Error(`template ${tpl} came out EMPTY — refusing to clone from it (${count.err.trim().slice(-160)})`);
    }
    // datallowconn=false: nobody can connect to it, so CREATE DATABASE … TEMPLATE always works.
    await execPsql(ctx, real, dbid.user, `UPDATE pg_database SET datallowconn=false WHERE datname='${tpl}'`);

    await upsertInstance({ containerId: devC.id, name: tpl, kind: 'template', refreshed: true });
    logline('xell-db', `clone template ${tpl} rebuilt (${count.out.trim()} tables)`);
    return { tpl, rebuilt: true };
  })();

  tplBuilds.set(devC.id, run);
  try { return await run; } finally { tplBuilds.delete(devC.id); }
}

// Give a xell its own database inside the shared dev container. Idempotent: an existing clone is
// KEPT (it holds the zee's work — re-attach must not silently reset it). Returns
// { target: <shared dev container row>, dbname }.
async function provisionCloneDb({ project, xell }) {
  const devC = await sharedDb(project.id, 'dev');
  if (!devC) throw new Error('no shared dev db container registered for this project');
  const dbid = projectDbId(project);
  const existing = await cloneInstanceFor(xell.id);
  const dbname = existing?.name || cloneDbNameFor(xell.slug);

  if (MODE === 'real') {
    const ctx = devC.docker_ctx;
    const real = await resolveRealDbContainer(ctx, devC.name, { row: devC });
    const have = await execPsql(ctx, real, dbid.user, `SELECT 1 FROM pg_database WHERE datname='${dbname}'`);
    if (!(have.ok && have.out.trim() === '1')) {
      const { tpl } = await ensureCloneTemplate(project, devC);
      const r = await execPsql(ctx, real, dbid.user,
        `CREATE DATABASE "${dbname}" TEMPLATE "${tpl}"`, { timeout: 300000 });
      if (!r.ok) throw new Error(`clone create failed: ${r.err.trim().slice(-200)}`);
      logline('xell-db', `${xell.slug} → cloned its own database ${dbname} from ${tpl} (file-level copy)`);
    }
  }

  await upsertInstance({ containerId: devC.id, name: dbname, kind: 'clone',
                         ownerXellId: xell.id, refreshed: !existing });
  return { target: devC, dbname };
}

// Teardown's half: drop the xell's clone database, if it ever had one. Best-effort — the reaper
// logs a failure and moves on; a leaked database stays ON THE BOOKS as an instance row (orphan),
// so it costs disk visibly instead of silently.
export async function dropCloneDb(xell) {
  const inst = await cloneInstanceFor(xell.id);
  if (!inst) return { ok: true, skipped: true };
  const project = await one(`SELECT * FROM project WHERE id=$1`, [xell.project_id]);
  const devC = await one(`SELECT * FROM container WHERE id=$1`, [inst.container_id]);
  if (!project || !devC) return { ok: false, error: 'no project/db container to drop from' };
  if (MODE === 'real') {
    const dbid = projectDbId(project);
    const real = await resolveRealDbContainer(devC.docker_ctx, devC.name, { row: devC });
    const r = await execPsql(devC.docker_ctx, real, dbid.user,
      `DROP DATABASE IF EXISTS "${inst.name}" WITH (FORCE)`);
    if (!r.ok) return { ok: false, error: r.err.trim().slice(-200) };
  }
  await deleteInstance(inst.container_id, inst.name);
  logline('xell-db', `dropped clone database ${inst.name} (${xell.slug} torn down)`);
  return { ok: true };
}

// Provision a per-xell postgres and restore `dump` into it. Uses the SAME image as the source db
// so a dump actually restores (a prod dump will not load into a stock postgres — prod runs a
// custom postgis build).
async function provisionIsolatedDb({ project, xell, snapshot }) {
  const src = await sharedDb(project.id, 'prod') || await sharedDb(project.id, 'dev');
  const devSite = await resolveSite(project.id, 'dev');
  const ctx = devSite?.docker_ctx || project.docker_ctx_dev;
  const devHost = devSite?.host || project.dev_host_ip || config.devHostIp || src?.host || null;
  // NEVER BUILD A DSN FOR AN ADDRESS WE DO NOT HAVE. `null` is not an address: it wrote
  // `postgresql://user:pw@null:5488/db` into .zeehive.env — a binding that looks bound and opens
  // nothing (the same class as rename-xell's literal "http://null:PORT"). A re-bind must fail
  // loudly and BEFORE the container is created, so the xell keeps the binding and file it had.
  if (!devHost) {
    throw new Error('no dev host recorded for this project (deploy_site.host / project.dev_host_ip '
      + '/ DEV_HOST_IP all empty) — refusing to bind an isolated db whose DSN has no address. '
      + 'Record the project\'s dev host (Project setup → Sites) or use db-clone / db-shared-dev.');
  }
  const realSrc = MODE === 'real' ? await resolveRealDbContainer(src?.docker_ctx || ctx, src?.name, { row: src }) : src?.name;
  const image = MODE === 'real'
    ? (spawnSync('docker', ['--context', src?.docker_ctx || ctx, 'inspect', '-f', '{{.Config.Image}}', realSrc],
        { encoding: 'utf8', timeout: 15000, windowsHide: true }).stdout || '').trim()
    : 'omnibiz-postgis:18-3.6-h3';
  const name = namingFor(project, 'db', xell.slug).container;
  // Do NOT derive the port from the slug: it collides with host services docker can't see.
  // The script publishes with -p 0 and reports the port docker actually chose.
  let port = 5400 + computePorts(xell.slug).slot;   // simulate-mode placeholder only
  // The password THIS per-xell db is created with — the manifest's committed dev credential
  // (same convention the provision-time owned rows use: lib/provision.js docker-runs the process
  // db with `mdb.password || 'dev'`, and compose-gen.js bakes the same into the db service). The
  // script default 'omnibiz' would make this row a SECOND manifest-vs-reality split, so it is
  // always passed explicitly and recorded as conn_pw for the projection (TKT-181-9EDA).
  const dbPw = project.manifest?.db?.password || 'dev';
  const dbUser = project.db_user || config.prodDbUser || 'postgres';
  const dbName = project.db_name || config.prodDbName || 'omnibiz';

  if (MODE === 'real') {
    const script = resolve(config.repoRoot, 'scripts', 'provision-xell-db.sh');
    // Dump paths are Windows UNC with backslashes AND spaces
    // (\\10.1.0.18\maki\Omnibiz Backups\x.dump). Bash needs forward slashes; the spaces are
    // handled by passing it as a single argv entry (never interpolated into a command string).
    const dumpPath = snapshot?.dump_path ? String(snapshot.dump_path).replace(/\\/g, '/') : '';
    const r = spawnSync(resolveBash(), [script, name, ctx, image || 'omnibiz-postgis:18-3.6-h3',
      dumpPath, dbUser, dbName],
      { encoding: 'utf8', timeout: 1800000, windowsHide: true,
        env: { ...process.env, ZEEHIVE_SPIN_DB_PASSWORD: dbPw } });
    const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop();
    let res = null; try { res = JSON.parse(line); } catch { /* no JSON */ }
    if (!res?.ok) throw new Error(`isolated db provision failed: ${res?.reason || (r.stderr || '').slice(-200)}`);
    port = Number(res.port) || port;
    logline('xell-db', `isolated db ${name} up on :${port} (${image})${res.restored ? ' — dump restored' : ''}`);
  }

  // Upsert: the container name is unique per project, and re-attaching (e.g. attach empty, then
  // attach again WITH a dump) must update the existing row — not explode on the unique key after
  // a 4-minute restore has already succeeded. Docker picks a new port each rebuild, so refresh it.
  const conn = `postgresql://${dbUser}@${devHost}:${port}/${dbName}`;
  const row = await one(
    `INSERT INTO container (project_id, role, tier, isolation, name, image_tag, docker_ctx, host,
                            host_port, internal_port, conn_ref, conn_pw, owner_xell_id, site_id, health)
     VALUES ($1,'db','spinoff','per-xell',$2,$3,$4,$5,$6,5432,$7,$8,$9,$10,$11)
     ON CONFLICT (project_id, name) DO UPDATE
       SET image_tag=EXCLUDED.image_tag, docker_ctx=EXCLUDED.docker_ctx, host=EXCLUDED.host,
           host_port=EXCLUDED.host_port, conn_ref=EXCLUDED.conn_ref, conn_pw=EXCLUDED.conn_pw,
           owner_xell_id=EXCLUDED.owner_xell_id, site_id=EXCLUDED.site_id, health=EXCLUDED.health
     RETURNING *`,
    [project.id, name, image || null, ctx, devHost, port, conn, dbPw,
     xell.id, devSite?.id || null, MODE === 'real' ? 'up' : 'down']);
  broadcast('container', row);
  // Record WHICH snapshot this db was restored from, so a later `zee db-catchup` can anchor its
  // baseline on the snapshot's taken_at even when the (table-scoped) dump carried no migration ledger.
  if (snapshot?.id) {
    await q(
      `INSERT INTO db_refresh (xell_id, snapshot_id, method, started_at, finished_at, status)
       VALUES ($1,$2,'pg_restore',now(),now(),'finished')`, [xell.id, snapshot.id]);
  }
  return row;
}

// Point a xell at a database. Returns { coupling, container, restored_from }.
//   coupling  : 'db-shared-dev' | 'db-shared-prod' | 'db-isolated'
//   container : explicit container name/id — overrides coupling (attach ANY db, e.g. prod)
//   dump      : snapshot id, or 'latest' — only meaningful for db-isolated
// Which database is THIS worktree's, and may its zee touch it? Answers the prod-guard hook.
//
// The point: db_coupling='db-shared-prod' means the prod DB *is* this xell's assigned container —
// the human chose that at dispatch (`--db shared-prod`), so using it obeys "use only your assigned
// containers" rather than violating it. But the hook only sees a cwd and a command string, so it
// cannot tell "read the prod DB" (legitimate for a hotfix/data xell) from "deploy prod code"
// (never a zee's job). It asks here instead of guessing.
//
// Returns the xell's db container by NAME so the hook can allow exec against THAT one only — not
// into omnibiz_webapp_prod, and never a compose build.
export async function dbAccessForCwd(cwd) {
  const norm = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const target = norm(cwd);

  // Every db container's name, regardless of who owns it or whether the cwd resolves to a xell.
  // The guard needs this to tell "exec into a DATABASE" (where a read is nobody's business to
  // block) from "exec into omnibiz_webapp_prod" (a deploy by hand, always denied). Names only —
  // no credentials, nothing sensitive — and the guard still decides; this only informs it.
  //
  // RESOLVED names, not the inventory's logical ones. This endpoint is the machine-readable
  // answer to "which database is mine", so handing back `omnibiz_db_prod` names the EXITED
  // postgres:18beta1 husk rather than the live `omnibiz_db_prod_v184`. The guard tolerated that
  // by accident (it substring-matches, and the husk's name is a prefix of the real one), which is
  // exactly why it went unnoticed while every zee that copied the name got
  // "container … is not running" and concluded it was walled out of prod.
  const dbRows = await q(`SELECT name, docker_ctx FROM container WHERE role='db'`);
  const dbNames = dbRows.map((r) => resolveRealDbContainerCached(r.docker_ctx, r.name));

  if (!target) return { xell: null, allowed: false, reason: 'no cwd', db_containers: dbNames };

  const xells = await q(
    `SELECT id, slug, status, worktree_path, db_coupling, project_id FROM xell
       WHERE status <> 'retired' AND NOT is_production`);
  // The cwd is wherever the zee happened to RUN the command — often a subdirectory (server/,
  // scripts/) of its worktree, not the worktree root. An exact match answered "not a live xell
  // worktree" for a xell standing in its own tree, which downstream reads as a deny.
  const xell = xells.find((x) => {
    const wt = norm(x.worktree_path);
    return wt && (target === wt || target.startsWith(`${wt}/`));
  });
  if (!xell) return { xell: null, allowed: false, reason: 'cwd is not a live xell worktree', db_containers: dbNames };

  const db = await one(
    `SELECT c.name, c.tier, c.docker_ctx FROM container c
       JOIN xell_uses_container uc ON uc.container_id = c.id
      WHERE uc.xell_id = $1 AND c.role = 'db' LIMIT 1`, [xell.id]);

  // HOLDING THE PROD LOCK is the second legitimate path to prod's database (the first is being
  // dispatched --db shared-prod). The lock is held during exactly one window: a ship's
  // verification — the queenzee assigned it to THIS xell when a human approved the ship, and the
  // whole point of the hold is to check the deploy landed sanely. A zee that just shipped and
  // cannot read prod to verify it is a gate defeating its own purpose (seen live: the tournament
  // zee, lock in hand, denied a SELECT against prod mid-verification). The window closes itself:
  // auto-release takes the lock — and this grant — away.
  const lock = await one(
    `SELECT phase FROM deploy_lock WHERE xell_id=$1 AND container='prod'`, [xell.id]);
  if (lock) {
    const prod = await one(
      `SELECT name, docker_ctx FROM container
        WHERE project_id=$1 AND role='db' AND tier='prod' LIMIT 1`, [xell.project_id]);
    if (prod) {
      return {
        xell: { slug: xell.slug, db_coupling: xell.db_coupling },
        db_container: resolveRealDbContainerCached(prod.docker_ctx, prod.name),
        db_containers: dbNames,
        docker_ctx: prod.docker_ctx,
        allowed: true,
        holds_prod_lock: true,
        reason: null,
      };
    }
  }

  return {
    xell: { slug: xell.slug, db_coupling: xell.db_coupling },
    db_container: db ? resolveRealDbContainerCached(db.docker_ctx, db.name) : null,
    // db-clone: the container is shared, but THIS database inside it is the xell's own.
    database: xell.db_coupling === 'db-clone'
      ? (await cloneInstanceFor(xell.id))?.name || null
      : null,
    db_containers: dbNames,
    docker_ctx: db?.docker_ctx || null,
    // Only a xell a human deliberately pointed at prod may touch prod data. A MANAGER holds it
    // READ-ONLY ('db-prod-readonly'): reading production is its whole purpose, so it is allowed here
    // and flagged readonly — and postgres refuses its writes regardless of what any hook decides.
    allowed: ['db-shared-prod', 'db-prod-readonly'].includes(xell.db_coupling) && !!db && db.tier === 'prod',
    readonly: xell.db_coupling === 'db-prod-readonly',
    reason: ['db-shared-prod', 'db-prod-readonly'].includes(xell.db_coupling)
      ? (db ? null : `${xell.db_coupling} but no db container attached`)
      : `this xell's database is '${xell.db_coupling}', not prod — and it does not hold the prod `
        + 'deploy lock (the lock holder may exec against the prod db during its verification window)',
  };
}

export async function attachXellDb(xellId, { coupling, container, dump } = {}) {
  // Validate the coupling BEFORE touching anything. An unrecognized value must NOT reach the dev
  // default at the bottom of the if/else: `--db prod` prefixes to `db-prod` (not a mode), landed in
  // that else, and SILENTLY attached DEV. The zee was then denied by the prod guard — which told it
  // to re-dispatch with `--db prod`, which did the same thing. A closed loop, and nothing anywhere
  // said why. Checked first so a bad flag costs a clear error instead of a re-pointed database.
  if (coupling && !(coupling in DB_MODES)) {
    throw new Error(`unknown db coupling "${coupling}" — valid: ${Object.keys(DB_MODES).join(', ')}. `
      + 'Note the flag value is prefixed with "db-": use `--db shared-prod`, not `--db prod`.');
  }

  const xell = await one(`SELECT * FROM xell WHERE id=$1`, [xellId]);
  if (!xell) throw new Error('xell not found');
  if (xell.is_production) throw new Error('production xell — refusing to re-point its database');
  const project = await one(`SELECT * FROM project WHERE id=$1`, [xell.project_id]);

  let target = null, mode = coupling || null, snapshot = null, cloneName = null;

  if (container) {
    target = await one(`SELECT * FROM container WHERE role='db' AND (name=$1 OR id::text=$1)`, [String(container)]);
    if (!target) throw new Error(`no db container matching "${container}"`);
    mode = target.tier === 'prod' ? 'db-shared-prod' : (target.tier === 'dev' ? 'db-shared-dev' : mode || 'db-shared-dev');
  } else if (mode === 'db-shared-prod' || mode === 'db-prod-readonly') {
    // Same container, different CREDENTIAL. 'db-prod-readonly' links the live prod db exactly like a
    // full bind does — what differs is the DSN the xell is handed (lib/prod-readonly.js mints a
    // SELECT-only role for it), so every reader of the binding still sees "this xell's database IS
    // production" and postgres itself is what refuses the writes.
    target = await sharedDb(project.id, 'prod');
    if (!target) throw new Error('no prod db container registered for this project');
  } else if (mode === 'db-clone') {
    const r = await provisionCloneDb({ project, xell });
    target = r.target;
    cloneName = r.dbname;
  } else if (mode === 'db-isolated') {
    if (dump) {
      if (String(dump) === 'latest') {
        snapshot = await one(`SELECT * FROM db_snapshot WHERE project_id=$1 AND source='prod'
                                AND (status IS NULL OR status='finished') ORDER BY taken_at DESC LIMIT 1`, [project.id]);
      } else if (/^[0-9a-f-]{36}$/i.test(String(dump))) {
        snapshot = await one(`SELECT * FROM db_snapshot WHERE id=$1`, [dump]);
      } else {
        // Don't let a bad id reach postgres and surface as "invalid input syntax for type uuid".
        throw new Error(`dump must be a snapshot id (uuid) or "latest" — got "${dump}"`);
      }
      if (!snapshot) throw new Error(`no finished dump found for "${dump}"`);
    }
    target = await provisionIsolatedDb({ project, xell, snapshot });
  } else {
    mode = 'db-shared-dev';
    target = await sharedDb(project.id, 'dev');
    if (!target) throw new Error('no dev db container registered for this project');
  }

  // §6.2 AT ATTACH TIME, not just at EMIT time. When ZEEHIVE orchestrates ITSELF, the project's
  // prod db row IS the managing instance's own meta-DB (conn_ref postgres://…@meta-db:5432/zeehive).
  // The env projection (§6.2 guard in provision.writeXellEnv) refuses to emit that DSN for a
  // WRITABLE bind — but by then the xell is already coupled to prod with no DATABASE_URL, the
  // reconcile fails every boot, and the zee is stuck in an env-alert with nothing it can do.
  // A worker must never hold the orchestrator's own meta-DB writable; only the manager's
  // db-prod-readonly binding (a minted SELECT-only role) legitimately points at it. So REFUSE the
  // attach here — a clear error beats a broken xell. The message names `zee seed` as the write
  // path (projectProdIsManagingMeta / managingMetaWritableRefusal) so attach, ask and confirm
  // all point at the same door.
  if (mode === 'db-shared-prod') {
    const dbid = await dbIdentity(xell.project_id);
    const targetDsn = target?.conn_ref || derivedTcpDsn(target, dbid);
    // sameDatabase is FAIL-CLOSED: identity first, and when the identity is unmeasurable it falls
    // back to the host:port+dbname string comparison — if the strings name the same database,
    // refuse. A false "not the meta-DB" here would PERMIT a writable bind to the orchestrator's own
    // database, which is exactly what this attach-time refusal exists to prevent.
    if (targetDsn && await sameDatabase(targetDsn, config.databaseUrl)) {
      throw new Error(managingMetaWritableRefusal(xell.slug, targetDsn));
    }
  }

  // Re-point: drop the xell's existing db links, then attach the chosen one.
  await q(
    `DELETE FROM xell_uses_container uc USING container c
      WHERE uc.container_id=c.id AND uc.xell_id=$1 AND c.role='db'`, [xellId]);
  await q(
    `INSERT INTO xell_uses_container (xell_id, container_id, relation) VALUES ($1,$2,$3)
       ON CONFLICT DO NOTHING`,
    [xellId, target.id, target.owner_xell_id === xellId ? 'owns' : 'uses']);
  const row = await one(`UPDATE xell SET db_coupling=$2::db_coupling WHERE id=$1 RETURNING *`, [xellId, mode]);
  broadcast('xell', row);

  // The .zeehive.env re-emit below projects this target's conn_ref — and, since TKT-181-9EDA, its
  // conn_pw. A SHARED DEV row that predates the conn_pw column has no password to project, so ask
  // the live container (real mode only) what POSTGRES_PASSWORD it was created with and record it
  // before the file is written. Best-effort: unreadable rows stay passwordless and the readiness
  // preflight names the fault. Prod rows are deliberately NOT read back this way — the preflight
  // never opens prod and a queenzee auto-reading a production credential is a boundary this fix
  // does not cross; a human granting prod supplies the credential the binding needs.
  if (MODE === 'real' && target?.role === 'db' && target?.tier === 'dev' && !target.conn_pw) {
    await ensureDbContainerConnPw(target.id, { mode: MODE })
      .catch((e) => logline('xell-db', `${xell.slug}: dev db conn_pw backfill failed (ignored): ${e.message}`));
  }

  logline('xell-db', `${xell.slug} → ${mode} (${target.name}${cloneName ? ` / ${cloneName}` : ''})`
    + (snapshot ? ` restored from ${snapshot.dump_path}` : '')
    + (mode === 'db-shared-prod' ? '  ⚠ LIVE PRODUCTION DATA' : ''));

  // ── THE PROJECTION FOLLOWS THE BINDING (ticket #15) ─────────────────────────────────────────
  // .zeehive.env is what the zee actually runs with — its DATABASE_URL, and (resolved by tier)
  // the project's dev or PROD environment. Until this call it was written at PROVISION time and
  // essentially never again, so a human granting prod to a LIVE xell moved the binding and left
  // the file behind: the card said "this xell holds production", the file handed over a writable
  // dev clone and dev secrets. A binding that means one thing and a file that means another is a
  // safety statement that is false in both directions — a zee trusting the binding writes to
  // something it believes refused, one trusting the file reads stale data and calls it prod.
  //
  // This is the choke point for EVERY db re-target (the console/API attach, attachProdStack and
  // detachProdStack, the manager's read-only bind, `zee db-catchup --restore`, dispatch), so the
  // re-emit belongs here rather than at each call site — the ones that already re-emit stay
  // correct, they just emit an unchanged file.
  //
  // Best-effort and NEVER fatal, exactly like the existing call sites: a pooled xell whose
  // worktree is not yet on disk has nothing to write, and a projection failure must not undo a
  // binding change that has already happened (nor sink the caller). It is logged, loudly enough
  // to be found — including the §6.2 refusal, which stays a refusal.
  const { emitXellEnv } = await import('./provision.js');
  const emitted = await emitXellEnv(xellId).then(() => null).catch((e) => e.message);
  if (emitted) logline('xell-db', `${xell.slug}: .zeehive.env NOT re-emitted for ${mode} — ${emitted}`);

  return { coupling: mode, container: target.name, container_id: target.id, database: cloneName,
           restored_from: snapshot?.dump_path || null, prod: mode === 'db-shared-prod',
           env_emitted: !emitted, env_error: emitted || null };
}

// WHAT DEV DATABASE THIS XELL HAS — AND WHETHER IT STILL HAS ONE. Read-only; the console's
// "bind / re-bind dev database" control opens on this answer (routes.js GET /xells/:id/db) and the
// panel then posts a coupling back through attachXellDb.
//
// The report covers the three ways a xell LOSES its database, because each one looks healthy from a
// different angle and none of them used to be visible anywhere a human looks:
//   • link      — the xell's xell_uses_container link to a db container is gone. The projection
//                 then emits NO DATABASE_URL (resolveXellDsn finds nothing) while xell.db_coupling
//                 still claims a binding: the xell reads bound and has no database.
//   • clone-db  — coupling is db-clone and its clone's db_instance row is gone (dropCloneDb, or a
//                 DROP DATABASE that took the rows with it). Same silent nothing.
//   • container — coupling is db-isolated and its per-xell db container row is gone.
// `dsn_present` is the OTHER half: a binding can be intact yet project no DATABASE_URL (a read-only
// binding whose minted role was dropped, an unparseable conn_ref). Both are reported so the operator
// is told which half is broken instead of "something is wrong".
//
// `modes` is the pickable set for the control — DEV_DB_MODES only. A production xell gets none, and
// neither does a xell whose binding IS production (a manager's db-prod-readonly grant, or a human's
// db-shared-prod hotfix): those are not dev bindings, and re-pointing one stays its own gated path.
// `binding_is_prod` says which reason applies, so the panel can say it instead of showing an empty
// list that looks broken.
const LOST_DB_REASONS = {
  link: 'no database container is linked to this xell any more',
  'clone-db': 'this xell\'s own clone database is gone (its db_instance row was dropped)',
  container: 'this xell\'s own db container row is gone',
  dsn: 'no DATABASE_URL is projected for this binding',
};

const maskDsn = (dsn) => (dsn ? String(dsn).replace(/:[^:@/]+@/, ':***@') : null);

export async function xellDbState(xellId) {
  const xell = await one(`SELECT * FROM xell WHERE id=$1`, [xellId]);
  if (!xell) throw new Error('xell not found');
  const project = await one(`SELECT * FROM project WHERE id=$1`, [xell.project_id]);
  // The db container the xell is LINKED to — what the panel prints, and the fact a lost link is
  // detected from. (The DSN is resolved separately, from the rows the projection uses.)
  const linked = await q(
    `SELECT c.*, uc.relation FROM xell_uses_container uc
       JOIN container c ON c.id = uc.container_id
      WHERE uc.xell_id = $1 AND c.role = 'db'`, [xellId]);
  const db = linked.find((c) => c.role === 'db') || null;
  const clone = xell.db_coupling === 'db-clone' ? await cloneInstanceFor(xellId) : null;

  // Resolve the DSN from the SAME rows the projection uses (writeXellEnv and the preflight both
  // select the xell's OWN containers by owner_xell_id), so `dsn_*` below is the string the zee is
  // handed AND its `source` names the same rule. Passing the LINKED rows instead made a shared dev
  // db resolve as "own-db-container" — the right address under the wrong name.
  const owned = await q(
    `SELECT role, host_port, conn_ref, conn_pw, docker_ctx FROM container
      WHERE owner_xell_id=$1 AND role IN ('server','webapp','db')`, [xellId]);
  const { resolveXellDsn } = await import('./provision.js');
  const resolved = await resolveXellDsn(xell, project, owned).catch((e) => ({ dsn: null, source: null, error: e.message }));

  const lost = [];
  if (!xell.is_production) {
    if (xell.db_coupling === 'db-clone') {
      // Two independently-lost halves: the shared dev container the clone lives in (a link) and
      // the clone database itself. A clone can be addressable with no link (resolveXellDsn reads
      // db_instance directly), so BOTH are reported rather than assuming one implies the other.
      if (!db) lost.push('link');
      if (!clone) lost.push('clone-db');
    } else if (xell.db_coupling === 'db-isolated') {
      if (!db) lost.push('container');
    } else if (xell.db_coupling === 'db-shared-prod' || xell.db_coupling === 'db-prod-readonly') {
      if (!db && !xell.prod_ro_dsn) lost.push('link');
    } else {
      if (!db) lost.push('link');
    }
    // Only claim a broken projection once the registry side looks intact — otherwise the root cause
    // above already explains it and two lines would name one fault twice.
    if (!lost.length && !resolved?.dsn) lost.push('dsn');
  }

  return {
    xell: { id: xell.id, slug: xell.slug, status: xell.status, zee_type: xell.zee_type,
            is_production: !!xell.is_production },
    coupling: xell.db_coupling,
    // A MANAGER (and any human-granted hotfix xell) holds the LIVE PRODUCTION database — full or
    // read-only. That binding is not a dev one and must not be re-pointed from this control: doing
    // so would silently drop a manager's read-only prod grant. So a prod-coupled xell gets NO
    // pickable modes, exactly like a production xell, and says which it is.
    binding_is_prod: xell.db_coupling === 'db-shared-prod' || xell.db_coupling === 'db-prod-readonly',
    container: db ? { id: db.id, name: db.name, tier: db.tier, isolation: db.isolation,
                      host: db.host, host_port: db.host_port, health: db.health,
                      relation: db.relation } : null,
    clone_db: clone?.name || null,
    dsn_present: !!resolved?.dsn,
    dsn_source: resolved?.source || null,
    dsn_masked: maskDsn(resolved?.dsn),
    lost,
    lost_reasons: lost.map((k) => LOST_DB_REASONS[k]).filter(Boolean),
    modes: xell.is_production || xell.db_coupling === 'db-shared-prod' || xell.db_coupling === 'db-prod-readonly'
      ? [] : DEV_DB_MODES.map((mode) => ({
        mode, description: DB_MODES[mode], current: mode === xell.db_coupling,
      })),
  };
}
