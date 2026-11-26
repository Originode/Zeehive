// ── MOBILE LIST: search, filter and sort the /m xell boxes ──
//
// The /m list (MobileChat.jsx) used to be every xell of the project in server order, with no way to
// find one on a phone but scrolling. This module is the RULE behind its search bar, its filter
// chips and its sort — pure on purpose, so test/mobile-list.test.mjs runs it for real.
//
// The keyword match is the console's own (hive/search.js#xellMatches): the same fields, the same
// AND, so a query finds the same xells on a phone as it does in the honeycomb's 🔍 box.
import { searchTokens, xellMatches } from './hive/search.js';
import { hiveHeat } from './hive/status.js';

// The hive keys that ask a HUMAN for something: a held gate (land/ship/prod/seed/manager), a hint,
// a tend, a done proposal, an environment alert, a quarantine, or a zee gone quiet / a dirty xell.
// Paused and holding are deliberately NOT here — a human already decided those; nothing is asked.
export const ATTENTION_KEYS = new Set([
  'occ-tendRequest', 'occ-envAlert', 'occ-quarantined', 'occ-idle', 'vac-dirty',
  'occ-landRequest', 'occ-shipRequest', 'occ-prodRequest', 'occ-seedRequest', 'occ-mintRequest',
  'occ-landHint', 'occ-shipHint', 'occ-doneRequest', 'occ-doneSuggest', 'live-unprotected',
]);

// The filter chips, in display order. `test` decides membership from a fleet xell row.
export const MOB_FILTERS = [
  { key: 'all',       label: 'All',       test: () => true },
  { key: 'attention', label: 'Needs you', test: (x) => ATTENTION_KEYS.has(x?.hive_status) },
  { key: 'working',   label: 'Working',   test: (x) => x?.hive_status === 'occ-working' },
  { key: 'quiet',     label: 'Quiet',
    test: (x) => x?.hive_status !== 'occ-working' && !ATTENTION_KEYS.has(x?.hive_status) },
];
const FILTER_BY_KEY = Object.fromEntries(MOB_FILTERS.map((f) => [f.key, f]));
export const isFilterKey = (k) => Object.prototype.hasOwnProperty.call(FILTER_BY_KEY, k);

// The sorts. 'server' keeps the fleet read model's own order (what the list always showed);
// 'urgent' puts the hottest hive status first (the palette's cold→hot scale, hive/status.js);
// 'name' is alphabetical by slug; 'cost' is the most expensive xell first.
export const MOB_SORTS = [
  { key: 'urgent', label: 'Urgent first' },
  { key: 'server', label: 'Fleet order' },
  { key: 'name',   label: 'Name' },
  { key: 'cost',   label: 'Cost' },
];
export const isSortKey = (k) => MOB_SORTS.some((s) => s.key === k);

const bySlug = (a, b) => String(a?.slug || '').localeCompare(String(b?.slug || ''));
const cost = (x) => Number(x?.burn?.cost || 0);

export function sortXells(xells, sort) {
  const list = [...(xells || [])];
  if (sort === 'name') return list.sort(bySlug);
  if (sort === 'cost') return list.sort((a, b) => cost(b) - cost(a) || bySlug(a, b));
  if (sort === 'urgent') {
    // stable within one heat: Array.prototype.sort is stable, so ties keep the fleet order
    return list.sort((a, b) => hiveHeat(b?.hive_status) - hiveHeat(a?.hive_status));
  }
  return list;
}

// How many xells each chip would show for THIS query — so a chip can say "Needs you 3" while the
// search box narrows the list, and a human sees where the matches are before tapping.
export function filterCounts(xells, query) {
  const tokens = searchTokens(query);
  const hits = (xells || []).filter((x) => xellMatches(x, tokens));
  return Object.fromEntries(MOB_FILTERS.map((f) => [f.key, hits.filter(f.test).length]));
}

// The visible list: keyword AND match, then the chip, then the sort. An unknown filter/sort key
// falls back to 'all' / fleet order rather than showing an empty list.
export function visibleXells(xells, { query = '', filter = 'all', sort = 'server' } = {}) {
  const tokens = searchTokens(query);
  const f = FILTER_BY_KEY[filter] || FILTER_BY_KEY.all;
  return sortXells((xells || []).filter((x) => xellMatches(x, tokens) && f.test(x)), sort);
}

// The chat transcript search: does a chat item's body (or who said it) hold every keyword?
export const chatItemMatches = (item, tokens) => {
  if (!tokens || !tokens.length) return true;
  const hay = `${item?.body || ''} ${item?.actor || ''} ${item?.kind || ''}`.toLowerCase();
  return tokens.every((t) => hay.includes(t));
};

// "updated 12s ago" — the age of the last successful fleet poll, coarse on purpose.
export function fmtAgo(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

// What a send ACTUALLY did, in the words a human on a phone needs. The server answers with one of
// four deliveries (server/src/lib/zee-turn.js decideMessageDelivery); "sent" alone used to cover all
// of them, so a message that was queued behind a running turn — or refused — read as delivered.
// Returns { tone: 'ok'|'wait'|'err', text }.
export function deliveryNote(r) {
  if (!r || r.sent !== true) {
    return { tone: 'err', text: `Not delivered — ${r?.reason || r?.error || 'no live zee to reach'}` };
  }
  switch (r.delivery) {
    case 'typed':
      return { tone: 'ok', text: /terminal is OPEN/i.test(r.delivery_reason || '')
        ? 'Typed into the zee’s open terminal — it answers there (and here once it is recorded).'
        : 'Typed into the zee’s live session.' };
    case 'queued':
      return { tone: 'wait', text: 'Queued — the zee is mid-turn. It reads this the moment its turn ends.' };
    case 'resumed':
      return { tone: 'ok', text: 'Delivered — the zee woke up to act on it. Its reply appears here when that turn ends.' };
    default:
      return { tone: 'ok', text: 'Sent.' };
  }
}

// ── LAND / SHIP REQUESTS on /m ──
// The fleet read model already carries them (fleet.landing: open land_requests; fleet.shipping:
// open ships + those that finished in the last 15 min) — the console's LandingPanel / ShipPanel read
// the very same arrays. This only decides which ones are a DECISION (buttons) and which are a
// RECEIPT (status only), newest first. `xellId` narrows to one xell (the detail screen).
//   land: kind 'push' + status 'pending' → decide; 'approved' → receipt. A 'pull' (a PR into a
//         xell's xource) is a different card the console answers — shown as a receipt, no buttons.
//   ship: status 'pending' and not deferred → decide; deferred / approved / shipping / shipped /
//         failed → receipt.
export function mobileRequests(fleet, { xellId = null } = {}) {
  const mine = (r) => !xellId || r?.xell_id === xellId;
  const out = [];
  for (const r of fleet?.landing || []) {
    if (!r || !mine(r)) continue;
    out.push({ type: 'land', req: r, decide: r.kind !== 'pull' && r.status === 'pending',
               at: r.requested_at });
  }
  for (const r of fleet?.shipping || []) {
    if (!r || !mine(r)) continue;
    out.push({ type: 'ship', req: r, decide: r.status === 'pending' && !r.deferred_at,
               at: r.requested_at });
  }
  return out.sort((a, b) => (Number(b.decide) - Number(a.decide))
    || (new Date(b.at || 0) - new Date(a.at || 0)));
}

// The words on a request's status pill.
export function requestStatusLabel({ type, req }) {
  if (type === 'ship' && req?.status === 'pending' && req?.deferred_at) return 'deferred';
  if (type === 'land' && req?.kind === 'pull') return 'PR';
  return ({ pending: 'needs you', approved: type === 'ship' ? 'approved — deploying' : 'approved',
            shipping: 'deploying…', shipped: 'shipped ✓', failed: 'failed' })[req?.status] || req?.status || '—';
}

// Has anyone READ what is being decided? (the `reviews` the fleet attaches per sha)
export function reviewSummary(req) {
  const rv = Array.isArray(req?.reviews) ? req.reviews : [];
  if (!rv.length) return { tone: 'warn', text: 'not reviewed' };
  const latest = rv[0];
  return latest.verdict === 'clean'
    ? { tone: 'ok', text: `reviewed clean by ${latest.reviewer}` }
    : { tone: 'warn', text: `${latest.verdict} — ${latest.reviewer}` };
}
