// THE WORK NODE'S OWN VERBS IN THE HONEYCOMB — and the question a xell's "Mark done" must ask.
//
// Two gaps this closes, both of them "the plan is left hanging":
//
//   1. Marking a XELL done tore the cxell down and said nothing about the WORK ITEM it carried.
//      worksync deliberately never moves a card to done (finishing is a human's decision, and a xell
//      being torn down is not evidence the work is complete) — so the only way that decision gets
//      made is if the human tearing the xell down is ASKED. askWorkItemDone is that question; the
//      answer is the human's, and "No" leaves the card exactly as it was (still open, back on the
//      board as a vacant seat a zee can be deployed onto).
//   2. Standing INSIDE a task/activity in the honeycomb gave no way to act on it — deploying a zee or
//      closing it meant leaving for the board. workNodeActions lists the node's verbs for the level
//      bar, from the item alone, so the bar and its test cannot disagree.
//
// Pure (no React, no fetch) so test/work-node-actions.test.mjs runs it on the real module. The
// WRITES go through the existing work-item PATCH (status is validated server-side against
// work-status.js) and the existing deploy — no new verb, no second policy. It lives with the
// HONEYCOMB (beside level.js), which already levels by the two terminal keys in App.jsx — not in
// web/src/work/, whose tracker views take every status key from /api/work-statuses
// (work-console.test.mjs). Where the item carries the server's own `next_statuses`, a verb is
// offered only when that move is legal, so the bar never offers what the server will refuse.

// The finished statuses. Mirrors work-status.js's terminal flag (done · cancelled), the same list
// App.jsx's TERMINAL_WORK levels the honeycomb by.
export const TERMINAL_WORK = ['done', 'cancelled'];
export const isTerminalWork = (status) => TERMINAL_WORK.includes(status);

// Only a task or activity is a unit of work a zee is put on; the project root is the top of the tree
// and is never "completed" by one xell going away.
const WORK_KINDS = ['task', 'activity'];

// Is this an OPEN task/activity (a card a verb can still close)?
export function isOpenWorkItem(item) {
  return !!(item && item.id && WORK_KINDS.includes(item.kind) && !isTerminalWork(item.status));
}

// Should a xell's "Mark done" ask whether its work item is finished? For EVERY task/activity it
// carries — open or already closed. A zee MAY mark its own card done (`zee item --status done`),
// and that is deliberately allowed: it is a HINT ("I think this is finished"). The HUMAN is always
// the one who says whether it really is, so they are asked either way and the console never takes
// the card's status as the answer.
export function shouldAskWorkItemDone(item) {
  return !!(item && item.id && WORK_KINDS.includes(item.kind));
}

// The question itself — plain words, with what each answer does to THIS card.
export function workItemDoneQuestion(item, slug = 'this xell') {
  const kind = item?.kind || 'task';
  const st = item?.status || 'open';
  const closed = isTerminalWork(st);
  return `“${slug}” carries the ${kind} “${item?.title || '(untitled)'}”.\n`
    + (st === 'done'
      ? `Its zee marked it done — that is a hint; you decide.\n\n`
      : `The card currently says ${st}.\n\n`)
    + `Is that ${kind} actually COMPLETED?\n\n`
    + (st === 'done'
      ? `• Yes — it stays done.\n• No — it is REOPENED (back to queued), so a zee can be put on it again.\n`
      : closed
        ? `• Yes — it is marked done.\n• No — it is REOPENED (back to queued).\n`
        : `• Yes — it is marked done on the board.\n• No — it stays open (${st}) as a seat for another zee.\n`)
    + '\nCancel stops here — nothing is torn down and the card is not touched.';
}

// The two answers, for showChoice. Cancel/Escape is neither (null → stop the whole mark-done).
export function workItemChoices(item) {
  const kind = item?.kind || 'task';
  return [
    { value: 'done', label: `Yes — ${kind} is done` },
    { value: 'open', label: `No — not done`, variant: 'secondary' },
  ];
}

// The status the answer moves the card to, or null when it is already right. 'done' closes an
// open card; 'open' REOPENS a closed one (terminal → queued is the only legal reopen). Where the
// item carries the server's next_statuses, an illegal move is null (the server would refuse it).
export function workItemStatusFor(item, answer) {
  if (!item || !answer) return null;
  const legal = (k) => !Array.isArray(item.next_statuses) || item.next_statuses.includes(k);
  if (answer === 'done') return item.status !== 'done' && legal('done') ? 'done' : null;
  if (answer === 'open') return isTerminalWork(item.status) && legal('queued') ? 'queued' : null;
  return null;
}

// The work item a XELL carries, from the cell (x.work_item) or the plan's flat list. An OPEN item
// wins; failing that, the most recently created closed one — a zee often closes its own card
// (`zee item --status done`) before a human marks the xell done, and the honeycomb only attaches
// OPEN items to a cell, so without this fallback mark-done had no item at all and said nothing.
export function xellWorkItem(x, items = []) {
  if (!x) return null;
  if (x.work_item) return x.work_item;
  const mine = (items || []).filter((i) => i.xell_id === x.id && WORK_KINDS.includes(i.kind));
  return mine.find((i) => !isTerminalWork(i.status))
    || mine.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0] || null;
}

// The line the TEARDOWN confirm (and the typed "done" box) carries about the work item, so the
// human sees, at the moment they confirm, what their answer will do to it. Empty when the xell
// carries no task/activity.
export function workItemTeardownLine(item, answer = null) {
  if (!item || !WORK_KINDS.includes(item.kind)) return '';
  const name = `${item.kind} “${item.title || '(untitled)'}”`;
  const to = workItemStatusFor(item, answer);
  if (to === 'done') return `\n\nIts ${name} will be marked DONE.`;
  if (to === 'queued') return `\n\nIts ${name} will be REOPENED (queued).`;
  return `\n\nIts ${name} stays ${item.status}.`;
}

// The node's verbs for the honeycomb's level bar. `liveXell` = the item's assigned xell if it is
// still live (a retired one is history, not an assignee); `openChildren` = its open sub-items.
// Each verb: { kind, label, title, tone }.
export function workNodeActions(item, { liveXell = null } = {}) {
  if (!item || !WORK_KINDS.includes(item.kind)) return [];
  if (isTerminalWork(item.status)) return [];
  const legal = (k) => !Array.isArray(item.next_statuses) || item.next_statuses.includes(k);
  const out = [];
  if (!liveXell) {
    out.push({ kind: 'deploy', label: '⊕ assign zee', tone: '',
      title: `Deploy a worker zee onto this ${item.kind}, briefed from the card itself` });
  }
  if (legal('done')) out.push({ kind: 'done', label: `✓ mark ${item.kind} done`, tone: '',
    title: `Mark this ${item.kind} done on the board${liveXell ? ` — its xell ${liveXell.slug} is NOT torn down` : ''}` });
  if (legal('cancelled')) out.push({ kind: 'cancel', label: '✕ cancel', tone: 'danger',
    title: `Cancel this ${item.kind} — abandon it without completing it` });
  return out;
}

// A vacant task/activity HEXAGON's right-click menu: drill into it, then the node's own verbs.
export function workNodeMenuItems(item, opts = {}) {
  const acts = workNodeActions(item, opts);
  if (!acts.length) return [];
  return [{ kind: 'open', label: `⬡ open ${item.kind}`, tone: '', title: `Open this ${item.kind}'s level` }, ...acts];
}

// The confirmation text for a node verb, or null when the verb needs none (deploy confirms itself).
export function workNodeConfirm(verb, item, { liveXell = null, openChildren = 0 } = {}) {
  const kind = item?.kind || 'task';
  const title = item?.title || '(untitled)';
  const kids = openChildren > 0
    ? `\n\n⚠ ${openChildren} item(s) under it are still open — they are NOT closed with it.` : '';
  const zee = liveXell
    ? `\n\nIts xell ${liveXell.slug} keeps running — use its flower's "mark done" to tear that down.` : '';
  if (verb === 'done') return `Mark the ${kind} “${title}” DONE?${kids}${zee}`;
  if (verb === 'cancel') return `CANCEL the ${kind} “${title}”? It is abandoned, not completed.${kids}${zee}`;
  return null;
}
