// SUB-PROJECTS — a project can contain projects (migration 263: project.parent_project_id).
//
// The console already had a nested onboarding dialog (232) that confined a project's folder to a
// parent's repo_root and forced a git_behavior choice, but nothing was PERSISTED about which
// project the child belonged to. This test drives the REAL lib (projects.js createProject /
// updateProject / deleteProject / listProjects) and the REAL HTTP routes against a throwaway
// postgres (this xell's DATABASE_URL), and proves the rules the row now enforces:
//
//   1. MIGRATION — the column, the self-reference CHECK, the cycle trigger and the pairing
//      constraint exist (a schema that half-applied would fail here, not in production);
//   2. CREATE WITH PARENT — a sub-project persists parent_project_id + git_behavior; a top-level
//      project keeps parent NULL and git_behavior NULL (existing behaviour untouched);
//   3. THE PAIRING — a child without git_behavior, and a top-level project WITH one, are both
//      refused with a sentence; an unknown/malformed parent is refused;
//   4. NESTING ANY DEPTH + NO LOOPS — a grandchild is fine, and pointing a project at itself or at
//      one of its own descendants is refused (the server walks the chain; the DB trigger is the
//      backstop and is probed directly too);
//   5. DELETE — a parent with children is refused, force does not override it, and the family
//      deletes leaf-first when the children are gone;
//   6. ROUTES — POST /api/projects carries the parent through, DELETE answers 409 naming the
//      sub-projects, and the list the selector reads carries the link.
//
// Everything it creates is torn down in a finally, child before parent, whatever happens.
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL required'); process.exit(2); }

const { q, one, pool } = await import('../server/src/db/pool.js');
const { createProject, updateProject, deleteProject, listProjects } =
  await import('../server/src/lib/projects.js');
const { router } = await import('../server/src/api/routes.js');

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const section = (t) => console.log(`\n── ${t} ──`);
const rejects = async (fn, re, msg) => {
  try { await fn(); ok(false, `${msg} (it was ACCEPTED — expected refusal)`); }
  catch (e) { ok(re.test(e.message), `${msg} — refused: ${e.message}`); }
};

const tag = randomUUID().slice(0, 8);
const root = mkdtempSync(join(tmpdir(), `zt-sp-${tag}-`));
const dirs = { root };
const name = (s) => `SubProjects ${tag} ${s}`;
mkdirSync(join(root, 'child')); dirs.child = join(root, 'child');
mkdirSync(join(root, 'child', 'grand')); dirs.grand = join(root, 'child', 'grand');
mkdirSync(join(root, 'other')); dirs.other = join(root, 'other');

// Created order — cleanup deletes the REVERSE of it (the FK is ON DELETE RESTRICT and is not
// deferrable, so leaves must go first).
const created = [];

const app = express();
app.use(express.json());
app.use('/api', router);
const server = app.listen(0, '127.0.0.1');
await new Promise((res) => server.once('listening', res));
const BASE = `http://127.0.0.1:${server.address().port}/api`;
const call = async (method, path, body) => {
  const r = await fetch(BASE + path, {
    method, headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch { /* */ }
  return { status: r.status, data };
};

async function cleanup() {
  for (const id of [...created].reverse()) {
    try { await q(`DELETE FROM project WHERE id = $1`, [id]); } catch { /* */ }
  }
  try { await q(`DELETE FROM project WHERE name LIKE $1`, [`SubProjects ${tag}%`]); } catch { /* */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* */ }
}

try {
  // ── 1. the schema this test depends on ──────────────────────────────────────
  section('migration 263 is applied (column, checks, trigger)');
  const col = await one(
    `SELECT data_type FROM information_schema.columns
      WHERE table_name='project' AND column_name='parent_project_id'`);
  ok(col?.data_type === 'uuid', 'project.parent_project_id exists and is a uuid');

  const constraints = await q(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'project'::regclass AND conname IN
        ('project_parent_not_self','project_parent_git_behavior_pairing','project_parent_project_id_fkey')`);
  const byName = new Map(constraints.map((c) => [c.conname, c.def]));
  ok(/parent_project_id IS NULL.*parent_project_id <> id/.test(byName.get('project_parent_not_self') || ''),
     'a project cannot be its own parent (CHECK)');
  ok(/FOREIGN KEY \(parent_project_id\) REFERENCES project\(id\) ON DELETE RESTRICT/.test(
       byName.get('project_parent_project_id_fkey') || ''),
     'the parent link is a real FK and a parent cannot be deleted while children exist');
  ok(/parent_project_id IS NULL\) = \(git_behavior IS NULL/.test(
       byName.get('project_parent_git_behavior_pairing') || ''),
     'the git_behavior pairing is a CHECK on the same row');
  const trig = await one(`SELECT tgname FROM pg_trigger WHERE tgname='project_parent_no_cycle' AND NOT tgisinternal`);
  ok(!!trig, 'the cycle trigger exists (a direct SQL loop is refused, not just the API)');

  // ── 2. create: top-level is exactly as today ────────────────────────────────
  section('a top-level project is unchanged: parent NULL, git_behavior NULL');
  const parent = await createProject({ name: name('parent'), repo_root: dirs.root, main_branch: 'main' });
  created.push(parent.id);
  ok(parent.parent_project_id === null, 'parent_project_id is NULL on a top-level project');
  ok(parent.git_behavior === null, 'git_behavior is NULL on a top-level project');

  section('the pairing is enforced server-side, with a sentence');
  await rejects(() => createProject({ name: name('bad-top'), repo_root: dirs.other, git_behavior: 'submodule' }),
    /git_behavior must be left unset/i, 'a top-level project cannot carry git_behavior');
  await rejects(() => createProject({ name: name('bad-child'), repo_root: dirs.child, parent_project_id: parent.id }),
    /needs git_behavior/i, 'a sub-project without git_behavior is refused');
  await rejects(() => createProject({ name: name('bad-parent'), repo_root: dirs.child,
      parent_project_id: randomUUID(), git_behavior: 'subtree' }),
    /does not exist/i, 'an unknown parent project is refused');
  await rejects(() => createProject({ name: name('bad-uuid'), repo_root: dirs.child,
      parent_project_id: 'not-a-uuid', git_behavior: 'subtree' }),
    /must be a project id/i, 'a malformed parent id is refused before postgres sees it');

  // ── 3. create WITH a parent ─────────────────────────────────────────────────
  section('a sub-project persists its parent and its git_behavior');
  const child = await createProject({ name: name('child'), repo_root: dirs.child, main_branch: 'main',
    parent_project_id: parent.id, git_behavior: 'submodule' });
  created.push(child.id);
  ok(child.parent_project_id === parent.id, 'parent_project_id points at the parent');
  ok(child.git_behavior === 'submodule', 'git_behavior is persisted on the child');
  const grand = await createProject({ name: name('grand'), repo_root: dirs.grand, main_branch: 'main',
    parent_project_id: child.id, git_behavior: 'main_repo' });
  created.push(grand.id);
  ok(grand.parent_project_id === child.id, 'nesting is any depth (a sub-project can have a sub-project)');

  const listed = await listProjects();
  const seen = new Map(listed.map((p) => [p.id, p]));
  ok(seen.get(child.id)?.parent_project_id === parent.id
     && seen.get(grand.id)?.parent_project_id === child.id,
     'the list the console selector reads carries the parent link for every row');

  // ── 4. update: re-parent legally, refuse a loop ─────────────────────────────
  section('re-parenting is allowed; self-reference and cycles are refused');
  await rejects(() => updateProject(parent.id, { parent_project_id: parent.id }),
    /cannot be its own parent/i, 'a project cannot be its own parent');
  await rejects(() => updateProject(parent.id, { parent_project_id: grand.id }),
    /loop/i, 'a project cannot be re-parented under its own descendant (depth 2)');
  await rejects(() => updateProject(parent.id, { parent_project_id: child.id }),
    /loop/i, '…nor under its own child (depth 1)');

  // a legal move: the grandchild becomes a direct child of the root parent
  const moved = await updateProject(grand.id, { parent_project_id: parent.id, git_behavior: 'subtree' });
  ok(moved.parent_project_id === parent.id, 'a legal re-parent is persisted (grandchild → root parent)');
  // …and back again, so the delete section below deletes leaf-first in a known shape
  const movedBack = await updateProject(grand.id, { parent_project_id: child.id, git_behavior: 'main_repo' });
  ok(movedBack.parent_project_id === child.id, '…and back under its original parent');

  section('the git_behavior pairing also holds on update');
  await rejects(() => updateProject(child.id, { parent_project_id: null }),
    /must be left unset/i, 'clearing a child\'s parent while git_behavior stays is refused');
  await rejects(() => updateProject(child.id, { git_behavior: null }),
    /needs git_behavior/i, 'clearing a child\'s git_behavior while its parent stays is refused');
  await rejects(() => updateProject(parent.id, { git_behavior: 'submodule' }),
    /must be left unset/i, 'giving a top-level project a git_behavior is refused');

  // ── 5. delete: never out from under children ────────────────────────────────
  section('deleting a parent with children is refused — force does not override it');
  await rejects(() => deleteProject(parent.id, false), /sub-project/i,
    'delete(parent) is refused while it has children');
  await rejects(() => deleteProject(parent.id, true), /sub-project/i,
    'delete(parent, force) is refused too — force is about live zees, not families');
  const stillThere = await one(`SELECT count(*)::int AS n FROM project WHERE id = ANY($1::uuid[])`,
    [[parent.id, child.id, grand.id]]);
  ok(stillThere.n === 3, 'nothing was deleted by either refusal');

  const delGrand = await deleteProject(grand.id, false);
  ok(delGrand.ok && delGrand.deleted === grand.id, 'a leaf sub-project deletes normally');
  created.splice(created.indexOf(grand.id), 1);
  const delChild = await deleteProject(child.id, false);
  ok(delChild.ok, 'then its parent (now a leaf) deletes');
  created.splice(created.indexOf(child.id), 1);

  // ── 6. the routes the console actually calls ────────────────────────────────
  section('the console routes carry the parent through and name the refusal');
  const viaHttp = await call('POST', '/projects', {
    name: name('http-child'), repo_root: dirs.other, main_branch: 'main',
    parent_project_id: parent.id, git_behavior: 'subtree',
  });
  if (viaHttp.status === 200) created.push(viaHttp.data.id);
  ok(viaHttp.status === 200 && viaHttp.data.parent_project_id === parent.id,
     `POST /api/projects persists the parent (status ${viaHttp.status})`);
  const delBlocked = await call('DELETE', `/projects/${parent.id}`);
  ok(delBlocked.status === 409 && /sub-project/i.test(delBlocked.data?.error || ''),
     `DELETE /api/projects/:id answers 409 and names the sub-projects ("${delBlocked.data?.error || ''}")`);
  const patchSelf = await call('PATCH', `/projects/${parent.id}`, { parent_project_id: parent.id });
  ok(patchSelf.status === 400 && /own parent/i.test(patchSelf.data?.error || ''),
     'PATCH /api/projects/:id refuses self-parenting with a sentence');
} finally {
  await cleanup();
  try { server.close(); } catch { /* */ }
  try { await pool.end(); } catch { /* */ }
}

console.log(fail ? `\n${fail} FAILURE(S)` : '\nall sub-project checks passed');
process.exit(fail ? 1 : 0);
