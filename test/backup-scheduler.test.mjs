// THE BACKUP SCHEDULER IS ITS OWN BACKGROUND JOB — backups happen whether or not anyone is online.
//
// THE COMPLAINT. "Backups only trigger when I have a client online, which is when I am active." No
// client ever started a SCHEDULED backup, but the schedule rode inside the general maintenance tick,
// and that coupling failed in ways that all read as "only while someone is around":
//   • one try around EVERY project — a single project's throw (an unwritable backup_dir, a refused
//     context) abandoned the loop, so every project after it was never decided, every tick;
//   • a 'running' row is never due at ANY age, and only the BOOT reconcile cleared a stranded one —
//     the queenzee restarts when a human ships, so backups resumed when the human came back;
//   • ticks could overlap, and two passes could both decide "due".
//
// THE CONTRACT, asserted against a real postgres in simulate mode (no docker daemon touched):
//   1. ISOLATION — a project whose backup cannot start is reported, and the NEXT project still backs up.
//   3. A fault is logged ONCE per distinct message, not every tick (saidError).
//   2. STRANDED — a 'running' row older than BACKUP_STRANDED_MS is failed in place, and the retry
//      schedule starts a fresh backup in the SAME pass; a young 'running' row is left alone.
//   4. NO OVERLAP — a pass still in flight makes a concurrent one a no-op — unless it is WEDGED
//      (in flight past BACKUP_PASS_WEDGED_MS), which must never stop backups for good.
//
// Run: DATABASE_URL=<a migrated db, e.g. `zee db-sandbox --migrate`> node test/backup-scheduler.test.mjs
process.env.MAINTENANCE_MODE = 'simulate';
process.env.MAINTENANCE_ENABLED = 'false';   // never arm the real loops under a test
process.env.TKB_NOTIFY = '0';
process.env.SIM_BACKUP_MS = '300';           // simulated jobs finish fast so cleanup can wait for them
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { q, one, pool } = await import('../server/src/db/pool.js');
const m = await import('../server/src/queenzee/maintenance.js');

let failures = 0;
const ok = (cond, msg) => { console.log(`  ${cond ? '✓' : '✗ FAIL'} ${msg}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const good = mkdtempSync(join(tmpdir(), 'zt-sched-'));
// A backup_dir whose parent is a regular FILE: mkdir fails with ENOTDIR, every time, as any user.
const notADir = join(good, 'not-a-dir');
writeFileSync(notADir, 'x');
const stamp = Date.now();
const ids = {};
const mkProject = async (key, backupDir) => {
  ids[key] = (await one(
    `INSERT INTO project (name, repo_root, main_branch, db_name, db_user, created_at)
       VALUES ($1,$2,'main','zt','zt', now() + ($3 || ' seconds')::interval) RETURNING id`,
    [`zt-sched-${key}-${stamp}`, `/tmp/zt-sched-${key}`, String(Object.keys(ids).length)])).id;
  await q(`INSERT INTO pool_config (project_id, backup_interval_sec, backup_dir) VALUES ($1, 86400, $2)`,
    [ids[key], backupDir]);
};
const byProject = (res) => Object.fromEntries(res.results.map((r) => [r.project_id, r]));
const waitIdle = async () => {
  for (let i = 0; i < 50; i++) {
    const r = await one(`SELECT count(*)::int AS n FROM db_snapshot WHERE project_id = ANY($1::uuid[]) AND status='running'
                           AND taken_at > now() - interval '1 minute'`, [Object.values(ids)]);
    if (!r.n) return;
    await sleep(100);
  }
};

const errs = [];
const origErr = console.error;
console.error = (...a) => { errs.push(a.join(' ')); };

try {
  // A is listed FIRST (created_at order) and cannot back up: its backup_dir cannot be created.
  await mkProject('broken', join(notADir, 'backups'));
  await mkProject('fine', good);
  await mkProject('stranded', good);
  await mkProject('young', good);
  const scope = { projectIds: Object.values(ids) };

  // C: a 'running' row 7h old — past the 6h stranded threshold. D: a 'running' row 1h old — a live,
  // slow dump that must NOT be touched.
  await q(`INSERT INTO db_snapshot (project_id, source, dump_path, status, taken_at)
           VALUES ($1,'prod','/tmp/zt-stranded.dump','running', now() - interval '7 hours')`, [ids.stranded]);
  await q(`INSERT INTO db_snapshot (project_id, source, dump_path, status, taken_at)
           VALUES ($1,'prod','/tmp/zt-young.dump','running', now() - interval '1 hour')`, [ids.young]);

  ok(m.BACKUP_STRANDED_MS === 6 * 3600_000, `stranded threshold defaults to 6h (2x the 3h dump ceiling) — got ${m.BACKUP_STRANDED_MS / 3600_000}h`);

  const state = m.newBackupSchedulerState();
  console.log('\n── 1. one project that cannot back up does not starve the others ──');
  const r1 = await m.backupSchedulerTick(state, scope);
  const p1 = byProject(r1);
  ok(r1.results.length === 4, `every project in scope was decided (${r1.results.length}/4)`);
  ok(p1[ids.broken]?.action === 'error', `the broken project is reported as an error: ${p1[ids.broken]?.reason?.slice(0, 80)}`);
  ok(p1[ids.fine]?.action === 'started' && p1[ids.fine]?.kind === 'first',
    `the project AFTER it still started its backup (action=${p1[ids.fine]?.action}, kind=${p1[ids.fine]?.kind})`);

  console.log('\n── 2. a STRANDED running row is failed in place and the retry starts now ──');
  const strandedRows = await q(`SELECT status, error FROM db_snapshot WHERE project_id=$1 ORDER BY taken_at`, [ids.stranded]);
  ok(strandedRows[0]?.status === 'failed' && /stranded/.test(strandedRows[0]?.error || ''),
    `the 7h-old 'running' row is now failed: ${strandedRows[0]?.error?.slice(0, 70)}…`);
  ok(p1[ids.stranded]?.action === 'started' && p1[ids.stranded]?.kind === 'retry',
    `…and the same pass started a retry (action=${p1[ids.stranded]?.action}, kind=${p1[ids.stranded]?.kind}) — no restart needed`);
  const youngRows = await q(`SELECT status FROM db_snapshot WHERE project_id=$1`, [ids.young]);
  ok(youngRows.length === 1 && youngRows[0].status === 'running', 'a 1h-old running row (a live slow dump) is left untouched');
  ok(p1[ids.young]?.action === 'not-due' && p1[ids.young]?.kind === 'running', 'and its project is not due — a running dump is never interrupted');

  console.log('\n── 3. a persistent fault is logged once, not every tick ──');
  const errsBefore = errs.filter((e) => e.includes('could not schedule')).length;
  await waitIdle();
  const r2 = await m.backupSchedulerTick(state, scope);
  const p2 = byProject(r2);
  ok(p2[ids.broken]?.action === 'error', 'the broken project still errors on the next pass');
  ok(errs.filter((e) => e.includes('could not schedule')).length === errsBefore && errsBefore === 1,
    `…but the fault was printed once (${errsBefore}), not again`);
  ok(p2[ids.fine]?.action === 'not-due' && p2[ids.fine]?.kind === 'policy',
    `the fine project, freshly backed up, is not due again (kind=${p2[ids.fine]?.kind})`);
  const fineDone = await one(`SELECT status FROM db_snapshot WHERE project_id=$1 ORDER BY taken_at DESC LIMIT 1`, [ids.fine]);
  ok(fineDone?.status === 'finished', `the scheduled simulated backup finished (status=${fineDone?.status})`);

  console.log('\n── 4. passes never overlap ──');
  const [a, b] = await Promise.all([m.backupSchedulerTick(state, scope), m.backupSchedulerTick(state, scope)]);
  ok(!a.skipped && b.skipped === 'in-flight', `a concurrent pass is a no-op (first skipped=${a.skipped}, second skipped=${b.skipped})`);
  ok(state.inFlight === false, 'and the in-flight flag is released after the pass');
  // …but a pass WEDGED on an await that never settles must not hold the scheduler forever.
  state.inFlight = true; state.inFlightSince = Date.now() - m.BACKUP_PASS_WEDGED_MS - 1000;
  const w = await m.backupSchedulerTick(state, scope);
  ok(!w.skipped && w.results.length === 4, `a pass in flight past BACKUP_PASS_WEDGED_MS is superseded (skipped=${w.skipped}, decided ${w.results.length})`);
  ok(state.inFlight === false, 'and the superseding pass releases the flag');
  await waitIdle();
} finally {
  console.error = origErr;
  const all = Object.values(ids);
  if (all.length) {
    await q(`DELETE FROM db_snapshot WHERE project_id = ANY($1::uuid[])`, [all]).catch(() => {});
    await q(`DELETE FROM pool_config WHERE project_id = ANY($1::uuid[])`, [all]).catch(() => {});
    await q(`DELETE FROM project WHERE id = ANY($1::uuid[])`, [all]).catch(() => {});
  }
  rmSync(good, { recursive: true, force: true });
  await pool.end().catch(() => {});
}
console.log(`\n${failures === 0 ? 'ALL PASSED ✓' : `${failures} FAILURE(S) ✗`}`);
process.exit(failures === 0 ? 0 : 1);
