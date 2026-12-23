// A XELL NAME ON A GATE CARD IS CLICKABLE — it focuses that xell (honeycomb) or opens it (/m).
//
// Operator ask: on every seed / land / ship request, the xell's name ("nimble-meadow-…") should be
// clickable to highlight the xell on the honeycomb, or open it in the mobile view. This asserts, on
// the source text (no browser, like xell-context-menu.test.mjs's wiring half):
//   • web/src/XellLink.jsx dispatches FOCUS_XELL_EVENT with { id, slug }, or calls onOpen when given;
//   • every gate card names its xell through XellLink, not bare bold text;
//   • App.jsx listens once and focuses: honeycomb view, the xell's level, search cleared, flower open;
//   • /m passes openXell through MobileRequests to RequestCard.
// Run: node test/xell-link.test.mjs
import { readFileSync } from 'node:fs';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const r = (f) => readFileSync(f, 'utf8');

console.log('\nXellLink');
const link = r('web/src/XellLink.jsx');
ok(/export const FOCUS_XELL_EVENT = 'zeehive:focus-xell'/.test(link), 'exports the focus event name');
ok(/new CustomEvent\(FOCUS_XELL_EVENT, \{ detail: \{ id, slug \} \}\)/.test(link), 'dispatches { id, slug }');
ok(/if \(onOpen\) onOpen\(\{ id, slug \}\); else focusXell/.test(link), 'an onOpen surface overrides the event');
ok(/e\.stopPropagation\(\)/.test(link), 'a click on the name does not also toggle the card it sits in');

console.log('\nevery gate card links its xell');
const cards = {
  'web/src/Landing.jsx': [/<XellLink id=\{req\.xell_id\} slug=\{req\.xell_slug\} \/> wants to land/, /<XellLink id=\{h\.xell_id\}/],
  'web/src/Ship.jsx': [/<XellLink id=\{req\.xell_id\} slug=\{req\.xell_slug\} \/> wants to ship/, /landed by \{c\.xell_slug \? <XellLink/,
                       /locked by <XellLink/, /<XellLink id=\{r\.xell_id\}/],
  'web/src/ProdData.jsx': [/<XellLink id=\{req\.xell_id\} slug=\{req\.xell_slug\} fallback="a zee" \/>/],
};
for (const [f, res] of Object.entries(cards)) {
  const src = r(f);
  for (const re of res) ok(re.test(src), `${f}: ${re.source.slice(0, 50)}`);
  ok(!/<b>\{(req|h|r|lock|prodLock)\.xell_slug[^}]*\}<\/b>/.test(src), `${f}: no xell name left as bare bold text`);
}
const pd = r('web/src/ProdData.jsx');
ok((pd.match(/<XellLink /g) || []).length >= 5, 'the seed card links its xell in every state (pending/running/done/failed) and the bind card too');

console.log('\nApp focuses the xell');
const app = r('web/src/App.jsx');
ok(/window\.addEventListener\(FOCUS_XELL_EVENT, on\)/.test(app) && /removeEventListener\(FOCUS_XELL_EVENT, on\)/.test(app),
   'listens once, and cleans up');
const fx = app.slice(app.indexOf('focusXellRef.current = ('));
const body = fx.slice(0, fx.indexOf('\n  };'));
ok(/xx\.id === id/.test(body) && /xx\.slug === slug/.test(body), 'resolves by id, falling back to slug');
ok(/setHoneyView\('hive'\)/.test(body) && /setNodePath\(path\)/.test(body) && /setExpandedId\(x\.id\)/.test(body),
   'switches to the honeycomb, drills to the xell\'s level and blooms its flower');
ok(/itemReachable\(it, openItemById/.test(body), 'drills only to a reachable level (else the root, where it is drawn)');
ok(/setXellQuery\(''\)/.test(body), 'clears a search that could hide it');
ok(/not on this project's honeycomb/.test(body), 'a xell that is not drawn here is said, not silently ignored');

console.log('\n/m opens the xell');
const mr = r('web/src/MobileRequests.jsx');
ok(/onOpen=\{\(\{ id \}\) => onOpenXell\(id\)\}/.test(mr), 'RequestCard\'s name opens the xell');
ok((mr.match(/onOpenXell=\{onOpenXell\}/g) || []).length === 2, 'both the open and the recent lists pass it through');
ok(/<MobileRequests fleet=\{fleet\} onDone=\{refresh\} onOpenXell=\{openXell\} \/>/.test(r('web/src/MobileChat.jsx')),
   'the /m list hands it openXell');
ok(/\.xell-link/.test(r('web/src/styles.css')), 'the link is styled');

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
