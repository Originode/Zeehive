// A XELL'S "MARK DONE" ASKS ABOUT ITS TASK, AND A WORK NODE HAS ITS OWN VERBS IN THE HONEYCOMB.
//
// The bug: marking a task/activity xell done tore the cxell down and left its work item hanging
// (assigned/working forever) — worksync deliberately never closes a card, because finishing is a
// human's decision. So the human tearing the xell down must be ASKED whether the task is complete,
// and standing inside a task/activity in the honeycomb must offer that node's verbs (assign a zee,
// mark done, cancel) without leaving for the board.
//
// Covers: the pure decisions in web/src/hive/workNode.js run on the REAL module; the xell context
// menu's new 'workDone' row on the REAL HiveCanvas module (esbuild-transformed, like
// xell-context-menu.test.mjs); and the App.jsx wiring (the question sits AFTER the teardown confirm
// and its answer is applied AFTER the teardown call; the level bar renders workNodeActions) asserted
// against the source text. No database, no browser: `node test/work-node-actions.test.mjs`.
import { transformSync } from 'esbuild';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };

const na = await import('../web/src/hive/workNode.js');
const hiveSrcEarly = () => readFileSync('web/src/hive/HiveCanvas.jsx', 'utf8');
const task = { id: 'i1', kind: 'task', title: 'fix the thing', status: 'working', xell_id: 'x1' };
const act = { ...task, id: 'i2', kind: 'activity' };

// ── 1. when the question is asked ────────────────────────────────────────────
console.log('\nmark-done asks about an OPEN task/activity only');
ok(na.shouldAskWorkItemDone(task), 'an open task is asked about');
ok(na.shouldAskWorkItemDone(act), 'an open activity is asked about');
ok(na.shouldAskWorkItemDone({ ...task, status: 'done' }),
   'a task its ZEE already marked done is STILL asked about — a zee\'s done is a hint, the human decides');
ok(na.shouldAskWorkItemDone({ ...task, status: 'cancelled' }), 'so is a cancelled one');
ok(!na.shouldAskWorkItemDone({ ...task, kind: 'project' }), 'the project root is never closed by one xell');
ok(!na.shouldAskWorkItemDone(null), 'a xell with no work item is not asked anything');
const q = na.workItemDoneQuestion(task, 'bold-atlas');
ok(/bold-atlas/.test(q) && /fix the thing/.test(q) && /COMPLETED/.test(q),
   'the question names the xell, the task and asks if it is completed');
ok(/Yes/.test(q) && /No/.test(q) && /stays open/.test(q) && /Cancel stops here/.test(q),
   'and says what Yes, No and Cancel each do');
const qd = na.workItemDoneQuestion({ ...task, status: 'done' }, 'z');
ok(/hint/.test(qd) && /REOPENED/.test(qd), 'for a zee-closed card it calls the done a hint, and No reopens it');
console.log('\nthe answer decides the card');
ok(na.workItemStatusFor(task, 'done') === 'done', 'Yes on an open task → done');
ok(na.workItemStatusFor(task, 'open') === null, 'No on an open task → untouched');
ok(na.workItemStatusFor({ ...task, status: 'done' }, 'done') === null, 'Yes on a zee-closed task → stays done');
ok(na.workItemStatusFor({ ...task, status: 'done' }, 'open') === 'queued', 'No on a zee-closed task → reopened (queued)');
ok(na.workItemStatusFor({ ...task, status: 'cancelled' }, 'done') === 'done'
   && na.workItemStatusFor({ ...task, status: 'cancelled', next_statuses: ['queued'] }, 'done') === null,
   'a move the server\'s next_statuses forbids is not attempted');
ok(na.workItemStatusFor(task, null) === null, 'no answer → nothing');
ok(na.workItemChoices(task).map((c) => c.value).join(',') === 'done,open', 'the two answers are done / open');

// ── 2. the node's verbs ──────────────────────────────────────────────────────
console.log('\na task/activity node offers assign · done · cancel');
const kinds = (l) => l.map((a) => a.kind).join(',');
ok(kinds(na.workNodeActions(task)) === 'deploy,done,cancel', `a vacant open task: ${kinds(na.workNodeActions(task))}`);
ok(kinds(na.workNodeActions(task, { liveXell: { slug: 'z' } })) === 'done,cancel',
   'a task with a LIVE zee on it is not offered a second deploy');
ok(kinds(na.workNodeActions(act)) === 'deploy,done,cancel', 'an activity gets the same verbs');
ok(na.workNodeActions({ ...task, status: 'done' }).length === 0, 'a finished node offers nothing');
ok(na.workNodeActions({ ...task, kind: 'project' }).length === 0, 'the project root offers nothing');
ok(na.workNodeActions(null).length === 0, 'no node, no verbs');
ok(kinds(na.workNodeActions({ ...task, next_statuses: ['blocked', 'cancelled'] })) === 'deploy,cancel',
   'a move the server\'s next_statuses does not allow is not offered');
const c = na.workNodeConfirm('done', task, { liveXell: { slug: 'z1' }, openChildren: 2 });
ok(/2 item/.test(c) && /z1/.test(c), 'marking done warns about open children and the still-running xell');
ok(na.workNodeConfirm('deploy', task) === null, 'deploy confirms itself (assignNodeZee), no second confirm');

// ── 2b. a xell whose card is already closed is still found and named ─────────
console.log('\nthe xell\'s work item, open or closed');
const x1 = { id: 'x1' };
const closed = { ...task, id: 'c1', status: 'done', created_at: '2026-01-02' };
const older = { ...task, id: 'c0', status: 'cancelled', created_at: '2026-01-01' };
ok(na.xellWorkItem(x1, [older, closed])?.id === 'c1', 'a xell whose zee closed its own card still has that card (the newest)');
ok(na.xellWorkItem(x1, [closed, { ...task, id: 'o1' }])?.id === 'o1', 'an OPEN card wins over a closed one');
ok(na.xellWorkItem({ id: 'x1', work_item: task }, [])?.id === 'i1', 'the cell\'s own item is used when it has one');
ok(na.xellWorkItem({ id: 'zz' }, [closed]) === null, 'another xell\'s card is not picked up');
ok(/stays done/.test(na.workItemTeardownLine(closed, 'done')) && /REOPENED/.test(na.workItemTeardownLine(closed, 'open')),
   'the teardown confirm says what the answer does to a zee-closed card (stays done / reopened)');
ok(/will be marked DONE/.test(na.workItemTeardownLine(task, 'done')) && /stays working/.test(na.workItemTeardownLine(task, 'open')),
   'and to an open one (marked done / stays as it is)');
ok(na.workItemTeardownLine(null) === '', 'a xell with no card adds nothing');

// ── 2c. a vacant task/activity hexagon's right-click menu ─────────────────────
console.log('\na task/activity hexagon has a context menu');
ok(kinds(na.workNodeMenuItems(task)) === 'open,deploy,done,cancel', `a vacant task: ${kinds(na.workNodeMenuItems(task))}`);
ok(na.workNodeMenuItems({ ...task, status: 'done' }).length === 0, 'a finished node has no menu (it is not drawn anyway)');
ok(/hex_kind === 'worknode' && workNodeMenuItems\(cell\.work_item\)/.test(hiveSrcEarly()), 'right-click on a vacant seat opens it');
ok(/data-testid="hive-node-ctx"/.test(hiveSrcEarly()) && /onNodeAction\?\.\(it\.kind, item\)/.test(hiveSrcEarly()),
   'the menu dispatches through onNodeAction');
ok(/onNodeAction=\{\(verb, item\) => \(verb === 'open' \? openNodeLevel\(item\) : runNodeAction\(verb, item\)\)\}/
   .test(readFileSync('web/src/App.jsx', 'utf8')), 'App routes open → drill in, the rest → runNodeAction (its confirms)');
ok(/\[expandedId, draw, ctxXell, ctxNode, plusMenu\]/.test(hiveSrcEarly()), 'Escape closes it');

// ── 3. the xell context menu carries the work item row ──────────────────────
console.log('\nthe xell context menu offers its work item\'s done');
const hiveSrc = readFileSync('web/src/hive/HiveCanvas.jsx', 'utf8');
const tmp = 'web/src/hive/.work-node-actions.test-build.mjs';
writeFileSync(tmp, transformSync(hiveSrc, { loader: 'jsx', format: 'esm' }).code);
let hive;
try { hive = await import('../' + tmp); } finally { rmSync(tmp, { force: true }); }
const worker = { id: 'w', slug: 'w', zee_type: 'worker', branch: 'spinoff/w', hive_status: 'occ-working',
  status: 'claimed', task_id: 't', stack: [] };
const clean = { ahead: 0, behind: 0, files: 0, insertions: 0, deletions: 0, dirty: 0 };
ok(hive.xellContextMenuItems({ ...worker, work_item: task }, clean).some((i) => i.kind === 'workDone'),
   'a xell carrying an open task gets "mark its task done"');
ok(!hive.xellContextMenuItems(worker, clean).some((i) => i.kind === 'workDone'),
   'a xell with no work item does not');
ok(!hive.xellContextMenuItems({ ...worker, work_item: { ...task, status: 'done' } }, clean).some((i) => i.kind === 'workDone'),
   'nor one whose task is already done');

// ── 4. the App wiring ────────────────────────────────────────────────────────
console.log('\nApp.jsx asks, then applies the answer only after the teardown');
const app = readFileSync('web/src/App.jsx', 'utf8');
const fn = app.slice(app.indexOf('async function markXellDone('));
const askAt = fn.indexOf('shouldAskWorkItemDone(workItem)');
ok(/showChoice\(workItemDoneQuestion\(workItem, x\.slug\)/.test(fn) && /if \(!itemAnswer\) return;/.test(fn),
   'it is a Yes/No CHOICE — Cancel/Escape stops the whole mark-done, it is never read as an answer');
const typedAt = fn.indexOf("!== 'done') {");
const tearAt = fn.indexOf('await markDone(x.task_id');
const patchAt = fn.indexOf('patchWorkItem(workItem.id, { status: itemTo');
const firstConfirmAt = fn.indexOf('const ok = await showConfirm(');
ok(askAt > 0 && firstConfirmAt > 0 && askAt < firstConfirmAt && askAt < typedAt,
   'the task question comes FIRST — before the teardown confirm and the "type: done" box (it was missed behind them)');
ok(/taskLine/.test(fn.slice(firstConfirmAt, typedAt)) && /taskLine/.test(fn.slice(typedAt - 400, typedAt + 200)),
   'and both teardown confirmations repeat what happens to the task');
ok(tearAt > askAt && patchAt > tearAt, 'the answer is applied only AFTER the teardown call returned');
ok(/markXellDone\(x, diff, refresh, \{[^}]*workItem \}\)/.test(app) && /const workItem = xellWorkItem\(x, workItems\)/.test(app),
   'the flower/context-menu done passes the xell\'s work item — resolved from the WHOLE plan, closed ones included');
ok(/kind === 'workDone'/.test(app), 'the context menu\'s workDone is handled');
ok(/workNodeActions\(ctxItem, \{ liveXell \}\)/.test(app) && /data-testid="hive-node-actions"/.test(app),
   'the level bar renders the current node\'s verbs');
ok(/runNodeAction\(a\.kind, ctxItem\)/.test(app), 'and dispatches them through runNodeAction');
ok(/\.hive-node-acts/.test(readFileSync('web/src/styles.css', 'utf8')), 'the node verbs are styled');

// ── 5. a manager's done suggestion asks the same question ────────────────────
console.log('\nthe done-suggestion card asks about the task too');
const mgr = readFileSync('web/src/Manager.jsx', 'utf8');
const card = mgr.slice(mgr.indexOf('export function DoneSuggestionCard('));
const mAsk = card.indexOf('shouldAskWorkItemDone(workItem)');
const mDecide = card.indexOf('await decideDoneSuggestion(');
const mPatch = card.indexOf('patchWorkItem(workItem.id, { status: itemTo');
ok(mAsk > 0 && mDecide > mAsk && mPatch > mDecide, 'asked before approving, applied after the approve returned');
ok(/r\?\.result\?\.ok === true/.test(card), 'and only when the xell was actually closed (not held, not refused)');
ok(/workItem=\{workItemForXell\(open\.x\.id\)\}/.test(app) && /workItemForXell=\{\(id\) => xellWorkItem\(\{ id \}, workItems\)\}/.test(app),
   'the bar hands the card its xell\'s work item, open or zee-closed');
const dlg = readFileSync('web/src/Dialog.jsx', 'utf8');
ok(/export function showChoice/.test(dlg) && /d\.kind === 'choice'\) \? null/.test(dlg),
   'showChoice exists, and Escape/backdrop answer null (neither choice)');

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
