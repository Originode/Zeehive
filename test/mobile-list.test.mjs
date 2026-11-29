// THE /m MOBILE VIEW — search bar, filter chips, sort, and the phone-first upgrades.
//
// "Improve mobile view ui, add search bar as well and other various upgrades."
//
// WHAT IS FENCED HERE:
//   1. the RULE (real module, web/src/mobileList.js): the list search is the console's own keyword
//      match (hive/search.js — same fields, AND), the chips partition the fleet (all / needs you /
//      working / quiet), the sorts, the per-chip counts under a query, the chat find, fmtAgo;
//   2. the WIRING (MobileChat.jsx + styles.css source text, like xell-search.test.mjs): the search
//      input and its ?q= param, the chips + sort, visibility-paused polling, Back closes the detail,
//      the chat's find / thinking toggle / follow-only-at-bottom, and the 16px inputs (iOS zoom).
import {
  MOB_FILTERS, MOB_SORTS, ATTENTION_KEYS, isFilterKey, isSortKey, sortXells, visibleXells,
  filterCounts, chatItemMatches, fmtAgo,
} from '../web/src/mobileList.js';
import { searchTokens } from '../web/src/hive/search.js';
import { HIVE_COLORS } from '../web/src/hive/status.js';
import { readFileSync } from 'node:fs';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const ids = (xs) => xs.map((x) => x.slug).join(',');

const X = [
  { slug: 'calm-delta', hive_status: 'occ-working', task_text: 'Add a search bar', burn: { cost: 1.5 } },
  { slug: 'amber-fox', hive_status: 'occ-tendRequest', task_text: 'fix the login page', burn: { cost: 0.2 } },
  { slug: 'bold-harbor', hive_status: 'vac-ready', task_text: null },
  { slug: 'quiet-atlas', hive_status: 'occ-landRequest', task_text: 'mobile search polish', burn: { cost: 3 } },
  { slug: 'zen-moss', hive_status: 'occ-paused', task_text: 'search the docs' },
];

console.log('\nfilters — every hive key lands in exactly one of needs-you / working / quiet');
ok(MOB_FILTERS.map((f) => f.key).join() === 'all,attention,working,quiet', 'chip order: all, needs you, working, quiet');
for (const key of Object.keys(HIVE_COLORS)) {
  const n = MOB_FILTERS.filter((f) => f.key !== 'all' && f.test({ hive_status: key })).length;
  if (n !== 1) ok(false, `${key} sits in ${n} chips`);
}
ok(true, `all ${Object.keys(HIVE_COLORS).length} palette keys partition cleanly`);
for (const k of ATTENTION_KEYS) if (!(k in HIVE_COLORS)) ok(false, `attention key ${k} is not a real hive key`);
ok(!ATTENTION_KEYS.has('occ-paused') && !ATTENTION_KEYS.has('occ-landHolding'), 'paused / holding ask nothing → not "needs you"');
ok(isFilterKey('attention') && !isFilterKey('bogus') && !isFilterKey(null), 'isFilterKey');
ok(isSortKey('urgent') && !isSortKey('nope'), 'isSortKey');
ok(MOB_SORTS.map((s) => s.key).join() === 'urgent,server,name,cost', 'sort options');

console.log('\nvisibleXells — keyword AND, then chip, then sort');
ok(ids(visibleXells(X)) === ids(X), 'no query, all, fleet order → unchanged');
ok(ids(visibleXells(X, { query: 'search' })) === 'calm-delta,quiet-atlas,zen-moss', 'query matches task text');
ok(ids(visibleXells(X, { query: 'SEARCH mobile' })) === 'quiet-atlas', 'every keyword must hit, case-insensitive');
ok(ids(visibleXells(X, { query: 'search', filter: 'attention' })) === 'quiet-atlas', 'query AND chip');
ok(ids(visibleXells(X, { filter: 'quiet' })) === 'bold-harbor,zen-moss', 'quiet = neither working nor asking');
ok(ids(visibleXells(X, { filter: 'bogus' })) === ids(X), 'an unknown chip falls back to all, never an empty list');
ok(visibleXells(null).length === 0, 'no fleet → empty list, no throw');

console.log('\nsortXells');
ok(ids(sortXells(X, 'urgent')).startsWith('quiet-atlas,amber-fox,calm-delta'), 'urgent: land? > tend? > working');
ok(ids(sortXells(X, 'name')) === 'amber-fox,bold-harbor,calm-delta,quiet-atlas,zen-moss', 'name: by slug');
ok(ids(sortXells(X, 'cost')).startsWith('quiet-atlas,calm-delta,amber-fox'), 'cost: most expensive first');
ok(ids(sortXells(X, 'server')) === ids(X) && sortXells(X, 'name') !== X, 'fleet order kept, and the input is never mutated');
ok(ids(X).startsWith('calm-delta'), 'input array untouched after sorts');

console.log('\nfilterCounts — the chip numbers follow the query');
const c0 = filterCounts(X, '');
ok(c0.all === 5 && c0.attention === 2 && c0.working === 1 && c0.quiet === 2, `no query → ${JSON.stringify(c0)}`);
const c1 = filterCounts(X, 'search');
ok(c1.all === 3 && c1.attention === 1 && c1.working === 1 && c1.quiet === 1, `"search" → ${JSON.stringify(c1)}`);

console.log('\nchat find + fmtAgo');
const msg = { body: 'Deployed the Build', actor: 'zee', kind: 'report' };
ok(chatItemMatches(msg, []), 'empty find matches everything');
ok(chatItemMatches(msg, searchTokens('build deployed')), 'body keywords, AND, case-insensitive');
ok(chatItemMatches(msg, searchTokens('report')), 'the message kind is searchable');
ok(!chatItemMatches(msg, searchTokens('build ship')), 'a missing keyword → no match');
ok(fmtAgo(1000) === 'just now' && fmtAgo(12_000) === '12s ago' && fmtAgo(125_000) === '2m ago' && fmtAgo(7_300_000) === '2h ago', 'fmtAgo buckets');
ok(fmtAgo(null) === '' && fmtAgo(-5) === '', 'fmtAgo of nothing is blank');

console.log('\nwiring — MobileChat.jsx');
const src = readFileSync(new URL('../web/src/MobileChat.jsx', import.meta.url), 'utf8');
ok(/className="mob-search-in" type="search"/.test(src), 'the list has a search input');
ok(src.includes("const QUERY_PARAM = 'q'") && src.includes('[QUERY_PARAM]: query.trim() || null'), 'the query rides the URL as ?q=');
ok(src.includes('visibleXells(xells, { query, filter, sort })') && src.includes('shown.map('), 'the list draws the FILTERED xells');
ok(src.includes('MOB_FILTERS.map(') && src.includes('MOB_SORTS.map('), 'chips and sort are rendered');
ok(src.includes('useVisiblePoll(loadFleet') && src.includes('useVisiblePoll(loadAll'), 'list + detail polling pause while hidden');
ok(src.includes('window.history.pushState') && src.includes("addEventListener('popstate'"), 'Back closes the detail screen');
ok(src.includes('chatItemMatches(it, findTokens)') && src.includes('toggleThink'), 'chat find + thinking toggle');
ok(src.includes('atBottomRef.current') && src.includes('mob-jump'), 'chat follows only at the bottom; "↓ new" pill otherwise');
ok((src.match(/useEscape\(onClose\)/g) || []).length === 3, 'Escape closes all three sheets');
ok(!src.includes('{xells.map((x)'), 'nothing still renders the unfiltered list');

console.log('\nwiring — styles.css');
const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8');
const rule = (sel) => (css.match(new RegExp(`\\n${sel.replace(/[.]/g, '\\.')} \\{[^}]*\\}`)) || [''])[0];
for (const sel of ['.mob-search-in', '.mob-in', '.mob-prompt-ta']) {
  ok(/font-size: 16px/.test(rule(sel)), `${sel} is 16px (iOS zooms the page on focus below it)`);
}
ok(/height: 100dvh/.test(rule('.mob-detail')) && /overflow: hidden/.test(rule('.mob-detail')), 'detail is viewport-tall; only its lists scroll');
ok(/min-height: 0/.test(rule('.mob-msgs')), 'the message list can shrink, so the composer stays on screen');
ok(!/(^|[\s,}])\.mob(-list|-detail)?\s*[,{][^}]*max-width: \d/.test(css), 'still edge-to-edge: no width cap on .mob / .mob-list / .mob-detail (7fbb3d56)');

console.log('\nregressions reported from a real phone (human@console, after ship 40675245)');
// "the send and chat button is so small, way below the bottom of the screen": .mob-detail had
// flex: 1 (basis 0%) inside .mob, whose height is only a min-height — Chrome resolves that 0% as
// CONTENT, so a long chat grew the screen to ~15000px and the composer fell off the bottom.
const detail = rule('.mob-detail');
ok(/flex: none/.test(detail) && !/flex: 1[;\s]/.test(detail), '.mob-detail has a fixed flex basis, so height: 100dvh holds');
ok(/flex-shrink: 0/.test(rule('.mob-composer')), 'the composer never shrinks away');
ok(/min-height: 46px/.test(rule('.mob-in')) && /width: 46px; height: 46px/.test(rule('.mob-send')), 'message box and send button are ≥44px tap targets');
ok(!src.includes('endRef.current?.scrollIntoView'), 'scroll-to-bottom scrolls the message list, never the page');
ok(src.includes('el.scrollTop < last.top - 2 && el.scrollHeight === last.height'), 'only a reader scrolling UP unpins the chat — arriving content never does');
// "I can't switch to regular view from mobile view"
ok(src.includes('aria-label="switch to the full console"') && src.includes('formatPath({ mobile: false'), 'the /m header links back to the full console (same path, no /m)');
ok(src.includes('Switch to the full console') && !src.includes('/?project='), 'the ⋮ menu offers it too, on the path URL — not the legacy ?project=');

console.log('\nthe full-screen terminal tab ("add a button for opening a full screen terminal window in another tab")');
ok(src.includes("const TERM_PARAM = 'term'") && src.includes('return termId ? <TerminalPage'), '/m?term=<xell id> renders the terminal page');
ok(/<ZeeTerminal[^>]*startFull/.test(src), 'it opens the console\'s own live terminal, already maximised');
ok((src.match(/href=\{terminalHref\(projectName, (xell|x)\.id\)\}/g) || []).length >= 2
   && (src.match(/target="_blank"/g) || []).length >= 2, 'a ⛶ header button and a terminal-sheet button open it in a NEW tab');
ok(src.includes("formatPath({ mobile: true, project: projectName || null })"), 'the tab stays under /m — a new top-level prefix could shadow a project name');
const term = readFileSync(new URL('../web/src/ZeeTerminal.jsx', import.meta.url), 'utf8');
ok(term.includes('useState(!!startFull)') && term.includes('startFull={startFull}'), 'ZeeTerminal → TerminalModal honours startFull');
const mainSrc = readFileSync(new URL('../web/src/main.jsx', import.meta.url), 'utf8');
ok(/<MobileChat \/>\s*<DialogHost \/>\s*<FileViewerHost \/>/.test(mainSrc), 'the file-viewer/dialog hosts are mounted on /m (the terminal explorer needs them)');

console.log('\nsending: the chat says what the server actually did (2026-11-26, "messages don\'t reach")');
const { deliveryNote } = await import('../web/src/mobileList.js');
ok(deliveryNote({ sent: false, error: 'boom' }).tone === 'err' && /boom/.test(deliveryNote({ sent: false, error: 'boom' }).text),
   'a refusal carrying only `error` (no `reason`) is an ERROR — it used to render as a delivered bubble');
ok(deliveryNote({ sent: false, reason: 'fleet paused' }).tone === 'err', 'a refusal with a reason is an error too');
ok(deliveryNote(null).tone === 'err' && deliveryNote({}).tone === 'err', 'no answer / a bare object is never "sent"');
ok(/Queued/.test(deliveryNote({ sent: true, delivery: 'queued' }).text) && deliveryNote({ sent: true, delivery: 'queued' }).tone === 'wait',
   'queued says the zee reads it when its turn ends');
ok(/open terminal/.test(deliveryNote({ sent: true, delivery: 'typed', delivery_reason: 'a terminal is OPEN on this zee' }).text),
   'typed-into-an-open-terminal says so');
ok(/reply appears here when that turn ends/.test(deliveryNote({ sent: true, delivery: 'resumed' }).text), 'resumed says when the reply shows up');
ok(src.includes('const n = deliveryNote(r);') && !src.includes('r?.sent === false && r?.reason'), 'ChatPane routes every answer through deliveryNote');

console.log('\nthe shared clipboard: chat 📋 → the full-screen terminal\'s 📋 tray, across tabs');
const SC = await import('../web/src/sharedClip.js');
const mem = (() => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; })();
ok(SC.writeSharedClip('  ', { storage: mem }) === null && SC.readSharedClip({ storage: mem }) === null, 'blank text is not a clip');
SC.writeSharedClip('hello zee', { storage: mem, now: 42 });
const rc = SC.readSharedClip({ storage: mem });
ok(rc?.text === 'hello zee' && rc.at === 42, 'a clip round-trips through storage with its time');
ok(SC.parseSharedClip('{not json') === null && SC.parseSharedClip(null) === null, 'garbage in storage reads as no clip');
SC.writeSharedClip('x'.repeat(SC.SHARED_CLIP_MAX + 10), { storage: mem });
ok(SC.readSharedClip({ storage: mem }).text.length === SC.SHARED_CLIP_MAX, 'a clip is bounded');
const tr = SC.chatTranscript([{ mine: true, body: 'do X' }, { think: true, body: 'hmm' }, { actor: 'zee', body: 'done X ' }]);
ok(tr === 'you: do X\n\nzee: done X', 'the transcript is "who: text", oldest first, thinking left out (got ' + JSON.stringify(tr) + ')');
ok(/zee \(thinking\): hmm/.test(SC.chatTranscript([{ think: true, body: 'hmm' }], { thinking: true })), 'thinking only when asked for');
ok((src.match(/copyClip\(/g) || []).length >= 3 && src.includes('📋 Copy chat'), 'a 📋 on every message and thought, plus 📋 Copy chat');
ok(src.includes('href={terminalHref(projectName, xell.id)}') && src.includes('⇥ paste'), 'the copied toast links straight to the ⛶ terminal');
const zt = readFileSync(new URL('../web/src/ZeeTerminal.jsx', import.meta.url), 'utf8');
ok(zt.includes('onSharedClip((r) =>') && zt.includes('readSharedClip()'), 'the terminal tray picks up a chat clip live, and one already waiting on open');
ok(/className="tc-text" value=\{clip\}\s*onChange=/.test(zt) && !/className="tc-text" value=\{clip\} readOnly/.test(zt),
   'the tray box is editable: on a phone, long-press → Paste into it is the way in from the device clipboard');

console.log('\nland / ship requests on /m ("let me see ship or land requests in mobile view")');
const { mobileRequests, requestStatusLabel, reviewSummary } = await import('../web/src/mobileList.js');
const F = {
  landing: [
    { id: 'l1', kind: 'push', status: 'pending', xell_id: 'a', new_sha: 'aaaa1111', requested_at: '2026-11-26T10:00:00Z' },
    { id: 'l2', kind: 'push', status: 'approved', xell_id: 'b', new_sha: 'bbbb2222', requested_at: '2026-11-26T11:00:00Z' },
    { id: 'l3', kind: 'pull', status: 'pending', xell_id: 'a', new_sha: 'cccc3333', requested_at: '2026-11-26T12:00:00Z' },
  ],
  shipping: [
    { id: 's1', status: 'pending', xell_id: 'b', commit: 'dddd4444', requested_at: '2026-11-26T09:00:00Z' },
    { id: 's2', status: 'pending', deferred_at: '2026-11-26T09:30:00Z', xell_id: 'a', commit: 'eeee5555', requested_at: '2026-11-26T09:10:00Z' },
    { id: 's3', status: 'shipped', xell_id: 'a', commit: 'ffff6666', requested_at: '2026-11-26T13:00:00Z' },
  ],
};
const all = mobileRequests(F);
ok(all.length === 6, 'every open land request and every live/recent ship is listed');
ok(all.filter((i) => i.decide).map((i) => i.req.id).join() === 'l1,s1', 'only a pending PUSH landing and a pending, un-deferred ship get buttons — decisions first, newest first');
ok(!all.find((i) => i.req.id === 'l3').decide && !all.find((i) => i.req.id === 's2').decide, 'a PR (pull) and a deferred ship are receipts, not buttons');
ok(mobileRequests(F, { xellId: 'a' }).map((i) => i.req.id).sort().join() === 'l1,l3,s2,s3', 'the detail screen narrows to its own xell');
ok(mobileRequests(null).length === 0 && mobileRequests({}).length === 0, 'no fleet → nothing, no throw');
ok(requestStatusLabel({ type: 'ship', req: F.shipping[1] }) === 'deferred' && requestStatusLabel({ type: 'ship', req: F.shipping[2] }) === 'shipped ✓'
   && requestStatusLabel({ type: 'land', req: F.landing[0] }) === 'needs you', 'status pills');
ok(reviewSummary({ reviews: [] }).tone === 'warn' && /clean/.test(reviewSummary({ reviews: [{ verdict: 'clean', reviewer: 'r1' }] }).text),
   'the card says whether anyone READ what is being decided');
const mr = readFileSync(new URL('../web/src/MobileRequests.jsx', import.meta.url), 'utf8');
ok(/decideLanding\(req\.id, 'approve'\)/.test(mr) && /decideShip\(req\.id, 'approve'\)/.test(mr) && /withdrawLanding\(/.test(mr) && /deferShip\(/.test(mr),
   'the buttons go through the console\'s own API doors (decideLanding / decideShip / withdrawLanding / deferShip)');
ok(/CURRENT TIP of main/.test(mr) && /refused for good/.test(mr), 'with the console\'s confirmation words before a ship / a reject');
ok(src.includes('<MobileRequests fleet={fleet} onDone={refresh} onOpenXell={openXell} />') && src.includes('<MobileRequests fleet={fleet} xellId={xell.id}'),
   'shown on the list screen and on each xell\'s own screen');

console.log(fail ? `\n✗ ${fail} FAILED` : '\n✓ all passed');
process.exit(fail ? 1 : 0);
