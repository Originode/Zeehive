// SUB-PROJECTS ON THE CONSOLE — the project list/selector draws a child UNDER its parent, and
// both "new sub-project" doors carry the parent id the API now persists (migration 263).
//
// The ordering/indentation rule is PURE (web/src/projectTree.js), so it runs here on the real
// module — no browser. The wiring (which button opens the create form with which parent, what the
// form sends, where the phone's picker gets its labels) is asserted against the source text, the
// same way hive-plus-hexagon.test.mjs asserts its click routing: a regex cannot prove a click, but
// it can prove the parent id is threaded through and that the selector stopped mapping the flat
// list.
import { readFileSync } from 'node:fs';
import { projectTreeRows, projectTreeLabel } from '../web/src/projectTree.js';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const section = (t) => console.log(`\n── ${t} ──`);

const menu = readFileSync('web/src/ProjectMenu.jsx', 'utf8');
const setup = readFileSync('web/src/ProjectSetup.jsx', 'utf8');
const app = readFileSync('web/src/App.jsx', 'utf8');
const mobile = readFileSync('web/src/MobileChat.jsx', 'utf8');

// A tiny fleet: root r1 with child c1 and grandchild g1; an unrelated root r2; and c2 — a child
// whose parent is NOT in the list (a filtered/stale refresh).
const r1 = { id: 'r1', name: 'root-one', parent_project_id: null };
const c1 = { id: 'c1', name: 'child-one', parent_project_id: 'r1' };
const g1 = { id: 'g1', name: 'grand-one', parent_project_id: 'c1' };
const r2 = { id: 'r2', name: 'root-two', parent_project_id: null };
const c2 = { id: 'c2', name: 'orphan-child', parent_project_id: 'gone' };

section('the selector rows put a child under its parent');
const rows = projectTreeRows([r1, c1, g1, r2, c2]);
const order = rows.map((r) => `${r.project.id}@${r.depth}`);
ok(order.join(' ').startsWith('r1@0 c1@1 g1@2'),
   `a child and grandchild follow their parent, indented by depth (${order.join(' ')})`);
ok(rows.find((r) => r.project.id === 'r2')?.depth === 0, 'an unrelated project stays at the top level');
ok(rows.find((r) => r.project.id === 'c2')?.depth === 0,
   'a child whose parent is NOT in the list is drawn at the top level, never dropped');
ok(rows.length === 5, 'every project in the input appears exactly once');

section('a stored loop cannot spin the selector (263 refuses one, this survives one anyway)');
const loopA = { id: 'a', name: 'a', parent_project_id: 'b' };
const loopB = { id: 'b', name: 'b', parent_project_id: 'a' };
const looped = projectTreeRows([loopA, loopB]);
ok(looped.length === 2 && looped.every((r) => r.depth === 0),
   'a mutual parent pair terminates the walk and still lists both projects');

section('the option label an indented <option> needs');
ok(projectTreeLabel(rows[1]) === '  ↳ child-one',
   'a child label is an NBSP indent + ↳ + name (a plain space would collapse in an <option>)');
ok(projectTreeLabel(rows[0]) === 'root-one', 'a top-level label is just the name');

section('the project switcher is the tree, not the flat list');
ok(/projectTreeRows\(projects\)/.test(menu), 'ProjectMenu builds its rows with projectTreeRows');
ok(!/\{projects\.map\(\(p\) => \(\s*<li/.test(menu), '…and no longer maps the flat projects array into rows');
ok(/data-testid="projpop-row"/.test(menu) && /data-depth=\{depth\}/.test(menu),
   'each row carries its depth (the console can style/test the nesting)');
ok(/data-testid="projpop-add-sub"/.test(menu) && /openSubProject\(p\)/.test(menu),
   'each project row has a ＋ that starts a SUB-project of it');
ok(/parent_project_id: p\.id/.test(menu),
   'that ＋ passes the clicked project id as the new child\'s parent');

section('both "new sub-project" doors send the parent id the API persists');
ok(/parent_project_id: project\?\.id \|\| null/.test(app),
   'the honeycomb\'s + → project (inside a project) puts parent_project_id in the nested context');
ok(/parent_project_id: nested\.parent_project_id \|\| null/.test(setup),
   'CreateForm sends parent_project_id with the create (and clone) request');
ok(/missing the parent project/.test(setup),
   'a nested form opened without a parent refuses instead of silently creating a top-level project');

section('the phone\'s project picker shows the same nesting');
ok(/projectTreeRows\(projects\)/.test(mobile) && /projectTreeLabel\(row\)/.test(mobile),
   'MobileChat labels its <option>s from the tree, so a child reads under its parent there too');

console.log(fail ? `\n${fail} FAILURE(S)` : '\nall sub-project console checks passed');
process.exit(fail ? 1 : 0);
