// A XELL THAT LOST ITS DEV DATABASE CAN BE GIVEN ONE AGAIN (work item: re-bind a dev database).
//
// The human report was "there is no way to bind a dev database to a xell that has lost its dev
// database". attachXellDb existed, but nothing in the console could reach it, and nothing anywhere
// SAID a xell had lost its database. This test covers the three ways a xell loses one, the repair
// through the same attachXellDb the console control posts to, and the two things that must be true
// afterwards: the binding (xell.db_coupling + xell_uses_container + db_instance) AND the file the
// zee actually runs with (.zeehive.env DATABASE_URL) name the same database.
//
// The three cases, each reproduced on real rows:
//   (a) link gone      — db_coupling says db-shared-dev, nothing role='db' is linked
//   (b) clone gone     — db_coupling says db-clone, its db_instance row (and database) are gone
//   (c) container gone — db_coupling says db-isolated, its per-xell db container row is gone
//
// WHAT attachXellDb DID BEFORE THIS (measured, so the record is not a guess):
//   (a) re-linked and re-emitted correctly — but NOTHING said the database was gone; the file just
//       silently carried no DATABASE_URL while the xell row still claimed a binding.
//   (b) re-created the clone and its instance row correctly — same invisibility, and a dropped
//       clone looks exactly like a healthy shared db on every console surface.
//   (c) HALF-BOUND: with no dev host recorded it wrote `postgresql://user:pw@null:<port>/db` into
//       .zeehive.env; and re-binding an isolated xell to db-shared-dev left the file naming the OLD
//       owned container (resolveXellDsn preferred any owned db over the coupling), so the re-bind
//       reported success and changed nothing. (d) below is that second half, now fixed.
//   (d) isolated → shared-dev now leaves the file on the shared db, with the old container row
//       still owned (a re-bind does not decommission a container; that stays a human decision).
//
// AND the preflight: after the repair, runPreflight()'s db-open check OPENS the DSN the queenzee
// just wrote — the same check `zee status`/the console show. PROVISION_MODE=simulate (a cage has no
// docker) means the two pieces docker would do are replayed against this throwaway database:
//   • (b) the CREATE DATABASE that provisionCloneDb issues in real mode;
//   • (c) the port docker actually chose (provisionIsolatedDb's placeholder is 5400+slot).
// Both replays are labelled where they happen; the re-bind itself, the rows and the projection are
// exercised for real.
//
// Also covered because they are the ways this control can lie:
//   • the pickable modes are the DEV ones only — db-shared-prod / db-prod-readonly are never offered;
//   • a production xell reports no modes and attachXellDb still refuses it (the existing guard);
//   • an isolated re-bind on a project with NO dev host refuses UP FRONT and leaves the previous
//     binding and file untouched, instead of writing a DSN whose host is the string "null".
import { mkdtempSync, rmSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL required'); process.exit(2); }
process.env.PROVISION_MODE = 'simulate';
process.env.BUILD_MODE = 'simulate';
process.env.TKB_NOTIFY = '0';
process.env.PRODRO_MODE = process.env.PRODRO_MODE || 'simulate';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };

const { q, one, pool } = await import('../server/src/db/pool.js');
const { attachXellDb, xellDbState, DEV_DB_MODES } = await import('../server/src/lib/xell-db.js');
const { emitXellEnv } = await import('../server/src/lib/provision.js');
const { preflightXell } = await import('../server/src/lib/preflight.js');

const tag = randomUUID().slice(0, 8).replace(/[^a-z0-9]/g, '');
const bCloneName = () => `zee_${`rebind-${tag}-b`.replace(/[^a-z0-9]+/g, '_')}`;
const root = mkdtempSync(join(tmpdir(), `rebind-${tag}-`));
const dbPort = Number(new URL(url).port) || 5432;
const dbHost = new URL(url).hostname;
// The shared dev database this test hands the xell: a REAL database on this throwaway postgres,
// but NOT the meta-DB the queenzee itself is connected to — §6.2 refuses to project that one.
const DEV_DB = `rebind_dev_${tag}`;
const SANDBOX_DSN = `postgresql://postgres@${dbHost}:${dbPort}/${DEV_DB}`;
let pid = null, pidNoHost = null;

// what the xell is ACTUALLY running with: its own .zeehive.env, read back off disk
function projection(dir) {
  const path = join(dir, '.zeehive.env');
  if (!existsSync(path)) return { missing: true, vars: {}, text: '' };
  const text = readFileSync(path, 'utf8');
  const vars = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) vars[m[1]] = m[2];
  }
  return { path, text, vars };
}
const dbLinks = (xellId) => q(
  `SELECT c.id, c.name, c.tier, c.conn_ref FROM xell_uses_container uc
     JOIN container c ON c.id = uc.container_id
    WHERE uc.xell_id = $1 AND c.role = 'db'`, [xellId]);
const dbOpenCheck = (verdict) => (verdict.checks || []).find((c) => c.check === 'db-open');
// The SAME DATABASE, ignoring the password the projection injects from the row's conn_pw: a
// binding row records the credential beside the address (conn_ref is deliberately passwordless in
// the inventory), so comparing raw strings would fail on the one difference that is correct.
const dbId = (dsn) => {
  const u = new URL(String(dsn).replace(/^postgres(ql)?:/, 'http:'));
  return `${u.username || ''}@${u.hostname}:${u.port}${u.pathname}`;
};

try {
  pid = (await one(
    `INSERT INTO project (name, repo_root, db_user, db_name, dev_host_ip)
       VALUES ($1,$2,'zeehive','zeehive','127.0.0.1') RETURNING id`,
    [`rebind-${tag}`, process.cwd()])).id;
  const xoid = (await one(`INSERT INTO xource (project_id, ref) VALUES ($1,'master') RETURNING id`, [pid])).id;
  await q(`CREATE DATABASE "${DEV_DB}"`);
  // The shared dev db IS this test's throwaway database, so a re-bind's DSN can be opened for real.
  const devDb = await one(
    `INSERT INTO container (project_id, role, tier, isolation, name, docker_ctx, internal_port, conn_ref, conn_pw)
       VALUES ($1,'db','dev','shared',$2,'default',5432,$3,'pw') RETURNING *`,
    [pid, `rebind_dev_${tag}`, SANDBOX_DSN]);

  const mkXell = async (label, coupling) => {
    const slug = `rebind-${tag}-${label}`;
    const wt = join(root, label);
    mkdirSync(wt, { recursive: true });
    const x = await one(
      `INSERT INTO xell (project_id, xource_id, slug, branch, worktree_path, status, is_pooled,
                         zee_type, db_coupling)
         VALUES ($1,$2,$3,$4,$5,'working',false,'worker',$6::db_coupling) RETURNING *`,
      [pid, xoid, slug, `spinoff/${slug}`, wt, coupling]);
    return { ...x, wt };
  };
  const link = (xellId, containerId, relation = 'uses') => q(
    `INSERT INTO xell_uses_container (xell_id, container_id, relation) VALUES ($1,$2,$3)`,
    [xellId, containerId, relation]);

  // ── the pickable modes: dev only ────────────────────────────────────────────────────────────
  console.log('the control offers the DEV modes and never a prod one');
  ok(JSON.stringify(DEV_DB_MODES) === JSON.stringify(['db-shared-dev', 'db-clone', 'db-isolated']),
     `DEV_DB_MODES is ${DEV_DB_MODES.join(', ')}`);

  // ── (a) THE LINK IS GONE ────────────────────────────────────────────────────────────────────
  console.log('(a) db-shared-dev with its db link gone — the silent db-less state');
  const a = await mkXell('a', 'db-shared-dev');
  await link(a.id, devDb.id);
  await emitXellEnv(a.id);
  ok(dbId(projection(a.wt).vars.DATABASE_URL) === dbId(SANDBOX_DSN),
     `provisioned with the shared dev database (${projection(a.wt).vars.DATABASE_URL})`);
  await q(`DELETE FROM xell_uses_container WHERE xell_id=$1`, [a.id]);
  await emitXellEnv(a.id);
  ok(projection(a.wt).vars.DATABASE_URL === undefined,
     'with the link gone the projection carries no DATABASE_URL — bound-looking and db-less');
  let st = await xellDbState(a.id);
  ok(st.coupling === 'db-shared-dev' && st.lost.includes('link'),
     `the state NAMES the loss (lost=${st.lost.join(',')}) instead of reading healthy`);
  ok(st.dsn_present === false, 'and says no DATABASE_URL is projected');
  ok(st.modes.length === 3 && st.modes.every((m) => DEV_DB_MODES.includes(m.mode))
     && !st.modes.some((m) => /prod/.test(m.mode)),
     `the pickable set is the three dev modes (${st.modes.map((m) => m.mode).join(', ')})`);

  const ra = await attachXellDb(a.id, { coupling: 'db-shared-dev' });
  ok(ra.coupling === 'db-shared-dev' && ra.env_emitted === true && !ra.env_error,
     `re-bind re-points the xell and re-emits .zeehive.env (env_error=${ra.env_error})`);
  ok(dbId(projection(a.wt).vars.DATABASE_URL) === dbId(SANDBOX_DSN),
     `the file the zee runs with names the database again (${projection(a.wt).vars.DATABASE_URL})`);
  ok((await dbLinks(a.id)).length === 1, 'exactly one db container is linked — not zero, not two');
  st = await xellDbState(a.id);
  ok(st.lost.length === 0 && st.dsn_present === true,
     `the state reads bound again (lost=${st.lost.join(',') || 'none'})`);
  const pa = await preflightXell(a.id);
  ok(dbOpenCheck(pa)?.ok === true, `preflight db-open PASSES after the re-bind [${dbOpenCheck(pa)?.detail}]`);

  // ── (b) THE CLONE DATABASE IS GONE ─────────────────────────────────────────────────────────
  console.log('(b) db-clone whose clone database was dropped, xell row still saying db-clone');
  const b = await mkXell('b', 'db-clone');
  const bClone = bCloneName();
  await link(b.id, devDb.id);
  await q(`INSERT INTO db_instance (container_id, name, kind, owner_xell_id, last_seen_at)
             VALUES ($1,$2,'clone',$3,now())`, [devDb.id, bClone, b.id]);
  // the CREATE DATABASE that provisionCloneDb issues in real mode (simulate cannot run docker)
  await q(`CREATE DATABASE "${bClone}"`).catch((e) => { if (!/already exists/.test(e.message)) throw e; });
  await emitXellEnv(b.id);
  const bDsn = projection(b.wt).vars.DATABASE_URL;
  ok(dbId(bDsn) === dbId(`postgresql://postgres@${dbHost}:${dbPort}/${bClone}`),
     `provisioned against its own clone database (${bDsn})`);

  // dropCloneDb: the database AND its row go — xell.db_coupling is untouched (the reported state)
  await q(`DROP DATABASE IF EXISTS "${bClone}" WITH (FORCE)`);
  await q(`DELETE FROM db_instance WHERE owner_xell_id=$1 AND kind='clone'`, [b.id]);
  await emitXellEnv(b.id);
  ok(projection(b.wt).vars.DATABASE_URL === undefined,
     'the dropped clone leaves NO DATABASE_URL — and the xell row still says db-clone');
  st = await xellDbState(b.id);
  ok(st.coupling === 'db-clone' && st.lost.includes('clone-db'),
     `the state NAMES it (lost=${st.lost.join(',')})`);

  const rb = await attachXellDb(b.id, { coupling: 'db-clone' });
  ok(rb.database === bClone && rb.env_emitted === true,
     `re-bind restores the clone binding (${rb.database}) and re-emits the file`);
  ok(dbId(projection(b.wt).vars.DATABASE_URL) === dbId(`postgresql://postgres@${dbHost}:${dbPort}/${bClone}`),
     `and the file names the clone again (${projection(b.wt).vars.DATABASE_URL})`);
  const bInst = await one(`SELECT name FROM db_instance WHERE owner_xell_id=$1 AND kind='clone'`, [b.id]);
  ok(bInst?.name === bClone, 'the db_instance row is back on the books');
  // replay the real-mode CREATE DATABASE so db-open can be proved end to end here
  await q(`CREATE DATABASE "${bClone}"`).catch((e) => { if (!/already exists/.test(e.message)) throw e; });
  const pb = await preflightXell(b.id);
  ok(dbOpenCheck(pb)?.ok === true, `preflight db-open PASSES after the re-bind [${dbOpenCheck(pb)?.detail}]`);

  // ── (c) THE ISOLATED CONTAINER IS GONE ─────────────────────────────────────────────────────
  console.log('(c) db-isolated whose per-xell db container row is gone');
  const c = await mkXell('c', 'db-isolated');
  const owned = await one(
    `INSERT INTO container (project_id, role, tier, isolation, name, docker_ctx, internal_port,
                            host_port, conn_ref, owner_xell_id, health)
       VALUES ($1,'db','spinoff','per-xell',$2,'default',5432,$3,$4,$5,'up') RETURNING *`,
    [pid, `rebind_${tag}_c_db`, dbPort, SANDBOX_DSN, c.id]);
  await link(c.id, owned.id, 'owns');
  await emitXellEnv(c.id);
  ok(dbId(projection(c.wt).vars.DATABASE_URL) === dbId(SANDBOX_DSN), 'provisioned with its own isolated db');
  // the container is gone: the row goes with it (xell_uses_container cascades), coupling stays
  await q(`DELETE FROM container WHERE id=$1`, [owned.id]);
  await emitXellEnv(c.id);
  ok(projection(c.wt).vars.DATABASE_URL === undefined,
     'with the container gone the projection carries no DATABASE_URL');
  st = await xellDbState(c.id);
  ok(st.coupling === 'db-isolated' && st.lost.includes('container'),
     `the state NAMES it (lost=${st.lost.join(',')})`);

  const rc = await attachXellDb(c.id, { coupling: 'db-isolated' });
  const cRow = await one(`SELECT * FROM container WHERE owner_xell_id=$1 AND role='db'`, [c.id]);
  ok(!!cRow && rc.container === cRow.name,
     `re-bind creates the per-xell db row again (${rc.container})`);
  ok((await dbLinks(c.id)).length === 1 && (await dbLinks(c.id))[0].tier === 'spinoff',
     'and links exactly that container to the xell');
  ok(dbId(projection(c.wt).vars.DATABASE_URL) === dbId(cRow.conn_ref),
     `the file and the binding name the SAME database (${projection(c.wt).vars.DATABASE_URL} vs ${cRow.conn_ref})`);
  ok(!/@null[:/]/.test(projection(c.wt).text),
     'the emitted DSN has a real host — never the literal "null"');
  // replay the port docker actually chose in real mode (simulate's is a 5400+slot placeholder)
  await q(`UPDATE container SET host=$2, host_port=$3, conn_ref=$4 WHERE id=$1`,
          [cRow.id, dbHost, dbPort, SANDBOX_DSN]);
  await emitXellEnv(c.id);
  const pc = await preflightXell(c.id);
  ok(dbOpenCheck(pc)?.ok === true, `preflight db-open PASSES after the re-bind [${dbOpenCheck(pc)?.detail}]`);

  // ── (d) RE-BIND AWAY from db-isolated: the file must follow the NEW binding ────────────────
  // The leftover per-xell container row is still OWNED by the xell (a re-bind does not decommission
  // a container — that is a human decision, and dropping the row would leak a running database).
  // The projection used to take any owned db container before the coupling, so it kept emitting the
  // database the xell had just left while the binding and the link said otherwise: success reported,
  // .zeehive.env unchanged. The file must name the SHARED dev db after this re-bind.
  console.log('(d) db-isolated → db-shared-dev: the projection follows the new binding');
  const d = await mkXell('d', 'db-isolated');
  const dOwn = await one(
    `INSERT INTO container (project_id, role, tier, isolation, name, docker_ctx, internal_port,
                            host_port, conn_ref, owner_xell_id, health)
       VALUES ($1,'db','spinoff','per-xell',$2,'default',5432,$3,$4,$5,'down') RETURNING *`,
    [pid, `rebind_${tag}_d_db`, dbPort, 'postgresql://postgres@dead-isolated:15432/zeehive', d.id]);
  await link(d.id, dOwn.id, 'owns');
  await emitXellEnv(d.id);
  ok(dbId(projection(d.wt).vars.DATABASE_URL) === dbId('postgresql://postgres@dead-isolated:15432/zeehive'),
     'it starts on its own (now dead) isolated database');
  const rd = await attachXellDb(d.id, { coupling: 'db-shared-dev' });
  ok(rd.coupling === 'db-shared-dev' && rd.container === devDb.name,
     `the re-bind links the shared dev db (${rd.container})`);
  ok(dbId(projection(d.wt).vars.DATABASE_URL) === dbId(SANDBOX_DSN),
     `and .zeehive.env names it, NOT the owned container left behind (${projection(d.wt).vars.DATABASE_URL})`);
  ok(!!(await one(`SELECT id FROM container WHERE id=$1 AND owner_xell_id=$2`, [dOwn.id, d.id])),
     'the old container row is still owned (a re-bind never silently decommissions one)');
  const pd = await preflightXell(d.id);
  ok(dbOpenCheck(pd)?.ok === true, `preflight db-open PASSES on the new binding [${dbOpenCheck(pd)?.detail}]`);

  // ── the guards: production, and a project with no dev host ─────────────────────────────────
  console.log('production xells stay refused, and no-host projects refuse up front');
  // A MANAGER-shaped xell: ordinary (not the production tier) but coupled READ-ONLY to production.
  // Its binding must never be offered as a dev one — re-pointing it would drop the grant.
  const mgr = await mkXell('mgr', 'db-prod-readonly');
  const mgrState = await xellDbState(mgr.id);
  ok(mgrState.xell.is_production === false && mgrState.binding_is_prod === true && mgrState.modes.length === 0,
     'a db-prod-readonly xell reports binding_is_prod and NO pickable modes');
  const prod = await mkXell('prod', 'db-shared-dev');
  await q(`UPDATE xell SET is_production=true WHERE id=$1`, [prod.id]);
  st = await xellDbState(prod.id);
  ok(st.xell.is_production === true && st.modes.length === 0,
     'a production xell reports NO pickable modes');
  let prodErr = null;
  try { await attachXellDb(prod.id, { coupling: 'db-shared-dev' }); } catch (e) { prodErr = e.message; }
  ok(/production xell/i.test(prodErr || ''), `and the existing production guard still refuses [${prodErr}]`);

  pidNoHost = (await one(
    `INSERT INTO project (name, repo_root, db_user, db_name) VALUES ($1,$2,'zeehive','zeehive') RETURNING id`,
    [`rebind-nohost-${tag}`, process.cwd()])).id;
  const nhx = (await one(`INSERT INTO xource (project_id, ref) VALUES ($1,'master') RETURNING id`, [pidNoHost])).id;
  const nhWt = join(root, 'nohost'); mkdirSync(nhWt, { recursive: true });
  const nh = await one(
    `INSERT INTO xell (project_id, xource_id, slug, branch, worktree_path, status, is_pooled,
                       zee_type, db_coupling)
       VALUES ($1,$2,$3,$4,$5,'working',false,'worker','db-isolated') RETURNING *`,
    [pidNoHost, nhx, `rebind-nohost-${tag}-x`, `spinoff/rebind-nohost-${tag}-x`, nhWt]);
  await emitXellEnv(nh.id);
  const nhBefore = projection(nhWt).text;
  let nhErr = null;
  try { await attachXellDb(nh.id, { coupling: 'db-isolated' }); } catch (e) { nhErr = e.message; }
  ok(/no dev host/i.test(nhErr || ''),
     `an isolated re-bind with no address is REFUSED, not written as "@null" [${(nhErr || 'no error').slice(0, 70)}]`);
  ok(projection(nhWt).text === nhBefore && (await dbLinks(nh.id)).length === 0,
     'and nothing was half-bound — the file and the links are exactly as they were');

  console.log(fail ? `\n${fail} FAILED` : '\nall good');
} catch (e) {
  console.error('TEST ERROR:', e);
  fail++;
} finally {
  for (const p of [pid, pidNoHost]) if (p) await q(`DELETE FROM project WHERE id=$1`, [p]).catch(() => {});
  if (pid) {
    await q(`DROP DATABASE IF EXISTS "${bCloneName()}" WITH (FORCE)`).catch(() => {});
    await q(`DROP DATABASE IF EXISTS "${DEV_DB}" WITH (FORCE)`).catch(() => {});
  }
  await pool.end().catch(() => {});
  try { rmSync(root, { recursive: true, force: true }); } catch { /* */ }
}
process.exit(fail ? 1 : 0);
