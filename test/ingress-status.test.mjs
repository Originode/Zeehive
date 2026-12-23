// PUBLIC REACHABILITY — "is production answering at the hostnames it claims, and is what answers
// actually OURS?" (server: lib/ingress-status.js, console: ingressStatus.js + IngressStatus.jsx).
//
// The live failure this exists for (2026-09-24): a human published a Cloudflare tunnel route for
// zeehive.originode.dev, Zero Trust said "tunnel online", and the site could not be reached. TWO
// faults, neither visible anywhere in the console: (a) no DNS record pointed at the tunnel — a
// tunnel ROUTE does not create one; (b) the route's origin was `http://localhost:5180`, and the
// cloudflared container runs on a DIFFERENT docker context from the webapp, so `localhost` could
// never reach it. Ingress was config nobody dialled.
//
// What is pinned here:
//   1. the DOMAIN LIST normalizer (bare hosts, full URLs, {host} objects, public_url, dedupe);
//   2. the FINGERPRINT — the identity of a reply, with no endpoint, no auth and no data;
//   3. the CLASSIFICATION TABLE, verdict by verdict, including the two rules that matter most:
//      a 200 is NOT success without a matching control, and a failed READ is never an outage;
//   4. the probe end to end over a stub fetch (no internet);
//   5. the console's words + rendered chip states;
//   6. the WIRING (the chip is mounted, api.js addresses the route, the route exists).
import { buildSync } from 'esbuild';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const require_ = createRequire(import.meta.url);
const read = (p) => readFileSync(p, 'utf8');

const S = await import('../server/src/lib/ingress-status.js');
const W = await import('../web/src/ingressStatus.js');

console.log('\n── the domain list: bare hosts, URLs, objects, public_url, deduped ──');
ok(JSON.stringify(S.ingressDomains({ domains: ['a.example.com', 'b.example.com'] }))
   === JSON.stringify(['a.example.com', 'b.example.com']), 'bare hostnames pass through in order');
ok(S.ingressDomains({ domains: ['https://a.example.com/path'] })[0] === 'a.example.com',
   'a full URL is reduced to its host');
ok(S.ingressDomains({ domains: [{ host: 'c.example.com' }] })[0] === 'c.example.com',
   'a { host } object is accepted');
ok(S.ingressDomains({ public_url: 'https://p.example.com' })[0] === 'p.example.com',
   'public_url is included (every existing site already carries one)');
ok(S.ingressDomains({ domains: ['A.Example.com'], public_url: 'https://a.example.com' }).length === 1,
   'the same host twice (case-insensitively) is ONE entry');
ok(S.ingressDomains({}).length === 0 && S.ingressDomains({ domains: ['', '  ', null, 7] }).length === 0,
   'junk and emptiness yield no domains, never a bogus one');

console.log('\n── the fingerprint: what proves a reply is OUR build ──');
const INDEX = '<!doctype html><script type="module" src="/assets/index-AbC123.js"></script>'
  + '<link rel="stylesheet" href="/assets/index-Zz9.css">';
ok(S.originFingerprint(INDEX) === 'assets/index-AbC123.js,assets/index-Zz9.css',
   'the hashed build assets are the fingerprint, sorted');
ok(S.originFingerprint(INDEX) === S.originFingerprint(INDEX.replace('<!doctype html>', '<!DOCTYPE HTML>')),
   'it ignores everything that is not a build asset');
ok(S.originFingerprint('<html><body>Parked</body></html>') === '',
   'a page with no build assets fingerprints EMPTY — so it can never match a real build');

console.log('\n── the classification table (the verdict is the whole product) ──');
const c = (o) => S.classifyIngressReply(o).verdict;
ok(c({ error: { code: 'ENOTFOUND' } }) === 'no-dns', 'ENOTFOUND → no-dns (the live fault)');
ok(/tunnel ROUTE does not create/.test(S.classifyIngressReply({ error: { code: 'ENOTFOUND' } }).detail),
   '…and the detail says a route does not create the DNS record');
ok(c({ error: { code: 'EAI_AGAIN' } }) === 'no-dns', 'a transient resolver failure reads the same way');
ok(c({ status: 530, body: 'error code: 1033' }) === 'origin-unreachable',
   'Cloudflare 530/1033 → origin-unreachable (the tunnel is up, the origin is the suspect)');
ok(c({ status: 502 }) === 'origin-unreachable' && c({ status: 523 }) === 'origin-unreachable',
   '52x origin errors classify the same');
ok(/cloudflared container resolves .localhost. to ITSELF/.test(
     S.classifyIngressReply({ status: 502 }).detail),
   '…and the detail names the localhost trap that caused the live failure');
ok(c({ error: { code: 'CERT_HAS_EXPIRED' } }) === 'tls', 'a cert failure is its own verdict, not an app fault');
ok(c({ error: { code: 'ECONNREFUSED' } }) === 'unreachable', 'refused → unreachable');
ok(c({ status: 404 }) === 'http-error', 'a 404 is an http-error, not an outage of the host');
// THE RULE THAT MATTERS MOST: answered is not production.
ok(c({ status: 200, fp: 'assets/x.js', originFp: 'assets/x.js' }) === 'ok',
   'answered + fingerprint MATCHES the origin → ok (the only green verdict)');
ok(c({ status: 200, fp: 'assets/other.js', originFp: 'assets/x.js' }) === 'wrong-origin',
   'answered + a DIFFERENT build → wrong-origin (the failure that reads as success everywhere else)');
ok(c({ status: 200, fp: '', originFp: 'assets/x.js' }) === 'wrong-origin',
   'a parked page that answers 200 is wrong-origin, never ok');
ok(c({ status: 200, fp: 'assets/x.js', originFp: null }) === 'answered-unverified',
   'answered with NO control to compare against is UNVERIFIED — a 200 alone is not evidence');

console.log('\n── the probe, end to end over a stub fetch ──');
const stub = (map) => async (url) => {
  const hit = map[String(url)];
  if (!hit) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  if (hit.throw) throw hit.throw;
  return { status: hit.status ?? 200, text: async () => hit.body ?? '' };
};
const live = await S.probeIngressDomain('zeehive.originode.dev', {
  originUrl: 'http://10.1.0.15:5180', fetchImpl: stub({ 'http://10.1.0.15:5180': { body: INDEX } }),
});
ok(live.verdict === 'no-dns' && live.host === 'zeehive.originode.dev',
   `the REAL live case reproduces: the hostname does not resolve [${live.verdict}]`);
const good = await S.probeIngressDomain('app.example.com', {
  originUrl: 'http://10.1.0.15:5180',
  fetchImpl: stub({ 'https://app.example.com/': { body: INDEX }, 'http://10.1.0.15:5180': { body: INDEX } }),
});
ok(good.verdict === 'ok', 'the same build on both ends → ok');
const imposter = await S.probeIngressDomain('app.example.com', {
  originUrl: 'http://10.1.0.15:5180',
  fetchImpl: stub({ 'https://app.example.com/': { body: '<html>someone else</html>' },
                    'http://10.1.0.15:5180': { body: INDEX } }),
});
ok(imposter.verdict === 'wrong-origin', 'a different app on the hostname → wrong-origin');

console.log('\n── the site roll-up + read model ──');
const site = { id: 's1', key: 'mardale-prod',
  ingress: { kind: 'cloudflare-tunnel', domains: ['a.example.com', 'b.example.com'],
             origin_url: 'http://10.1.0.15:5180' } };
const st = await S.ingressStatusForSite(site, {
  fetchImpl: stub({ 'https://a.example.com/': { body: INDEX }, 'http://10.1.0.15:5180': { body: INDEX } }),
});
ok(st.domains.length === 2 && st.verdict === 'broken' && st.ok === 1 && st.bad === 1,
   `one good + one unresolvable rolls up to broken [${st.verdict} ok=${st.ok} bad=${st.bad}]`);
ok(st.origin_fingerprint === S.originFingerprint(INDEX), 'the origin control is read ONCE for all domains');
ok(S.rollUpIngress([]).verdict === 'none', 'a site with no domains is "none", never broken');
const noOrigin = await S.ingressStatusForSite(
  { id: 's2', key: 'x', ingress: { domains: ['a.example.com'] } },
  { fetchImpl: stub({ 'https://a.example.com/': { body: INDEX } }) });
ok(noOrigin.domains[0].verdict === 'answered-unverified' && noOrigin.verdict === 'unverified',
   'with no origin configured, an answering site is unverified — not green');

console.log('\n── the console words: loud only for a CLAIMED host not serving production ──');
const w = (o) => W.ingressStatusWord(o);
ok(w({ status: { domains: [{ host: 'a.b', verdict: 'no-dns', detail: 'x' }] } }).loud === true,
   'no-dns on a claimed hostname is LOUD');
ok(/a\.b/.test(w({ status: { domains: [{ host: 'a.b', verdict: 'no-dns' }] } }).chip),
   '…and the chip NAMES the hostname (an alarm you cannot act on is noise)');
ok(w({ status: { domains: [] } }).kind === 'ingress_none'
   && w({ status: { domains: [] } }).loud === false,
   'a site with no domains is quiet — a LAN site is not an outage');
ok(w({ error: 'read ingress status failed (404)' }).kind === 'ingress_unknown'
   && w({ error: 'boom' }).loud === false,
   'a failed READ is muted, never an outage (the mesh chip\'s hard-won rule)');
ok(w({ status: { domains: [{ host: 'a.b', verdict: 'ok' }], origin_url: 'http://o:1' } }).kind === 'ingress_ok',
   'every hostname serving our build → calm ok');
ok(w({ status: { domains: [{ host: 'a.b', verdict: 'answered-unverified' }] } }).loud === false
   && /unverified/.test(w({ status: { domains: [{ host: 'a.b', verdict: 'answered-unverified' }] } }).chip),
   'answering-but-unverified is neither green nor an alarm');
ok(/no origin is configured|set ingress.origin_url/i.test(
     w({ status: { domains: [{ host: 'a.b', verdict: 'answered-unverified' }] } }).why),
   'and the tooltip says what to set to make it verifiable');
const tip = w({ status: { domains: [{ host: 'a.b', verdict: 'ok', detail: 'same build' },
                                    { host: 'c.d', verdict: 'no-dns', detail: 'nope' }],
                          origin_url: 'http://10.1.0.15:5180' } }).why;
ok(/a\.b/.test(tip) && /c\.d/.test(tip) && /10\.1\.0\.15:5180/.test(tip),
   'the tooltip lists EVERY domain and names the origin it compared against');

console.log('\n── the rendered chip ──');
let React, renderToStaticMarkup, C;
const built = [];
try {
  const out = 'web/src/.ingress.test-build.mjs';
  buildSync({ entryPoints: ['web/src/IngressStatus.jsx'], outfile: out, bundle: true, format: 'esm',
    platform: 'browser', jsx: 'automatic', external: ['react', 'react-dom'] });
  built.push(out);
  C = await import('../' + out);
  React = require_('react');
  renderToStaticMarkup = require_('react-dom/server').renderToStaticMarkup;
} finally { for (const f of built) rmSync(f, { force: true }); }
const chip = (p) => renderToStaticMarkup(React.createElement(C.IngressStatusChipBody, p));
const SITE = { id: 's1', key: 'mardale-prod', tier: 'prod', is_default: true };
const downHtml = chip({ site: SITE, status: { domains: [{ host: 'zeehive.originode.dev', verdict: 'no-dns', detail: 'd' }] },
                        onOpenSite: () => {} });
ok(/data-testid="ingress-status"/.test(downHtml) && /data-kind="ingress_broken"/.test(downHtml),
   'the broken state renders with its kind as an ATTRIBUTE, not only a colour');
ok(/data-loud="1"/.test(downHtml) && /class="ingress-status ingress_broken loud"/.test(downHtml),
   'and is marked loud — what the danger pill styles on');
ok(/zeehive\.originode\.dev/.test(downHtml), 'the hostname is ON SCREEN, not only in the tooltip');
ok(/role="status"/.test(downHtml), 'the loud state is announced, not only styled');
const okHtml = chip({ site: SITE, status: { domains: [{ host: 'a.b', verdict: 'ok' }], origin_url: 'http://o:1' } });
ok(/ingress_ok/.test(okHtml) && !/data-loud/.test(okHtml), 'the ok state is calm, with no loud marker');
ok(chip({ site: null, status: null }) === '', 'no prod site → nothing to say (renders nothing)');
ok(chip({ site: SITE, status: { domains: [] } }) === '',
   'a site with no domains and no click-through renders nothing rather than nagging');
ok(/ingress_none/.test(chip({ site: SITE, status: { domains: [] }, onOpenSite: () => {} })),
   '…but with a click-through wired it offers the quiet "not set up" chip');
const unread = chip({ site: SITE, error: 'read ingress status failed (404)' });
ok(/ingress_unknown/.test(unread) && !/data-loud/.test(unread),
   'an unreadable status renders muted — a 404 on the route is not an outage of the site');

console.log('\n── wiring: the chip is MOUNTED, api.js addresses the route, the route exists ──');
const app = read('web/src/App.jsx'); const api = read('web/src/api.js');
const routes = read('server/src/api/routes.js'); const setup = read('web/src/ProjectSetup.jsx');
const css = read('web/src/styles.css');
ok(/import IngressStatusChip from '\.\/IngressStatus\.jsx'/.test(app), 'App.jsx imports the chip');
ok(/<IngressStatusChip projectId=\{projectId\}/.test(app),
   'App.jsx RENDERS it in the chrome (an import nothing renders is worthless)');
ok(/onOpenSite=\{\(\) => setShowSetup\(true\)\}/.test(app),
   'the click-through calls a REAL opener that exists in App (the invented-handler bug class)');
ok(/\/api\/sites\/\$\{siteId\}\/ingress-status/.test(api), 'api.js addresses the documented route');
ok(/router\.get\('\/sites\/:id\/ingress-status'/.test(routes), 'the server route exists');
ok(/ingressStatusForSite/.test(routes), '…and calls the lib rather than re-implementing it');
ok(/data-testid="ingress-status"|ingress-status/.test(css) && /\.ingress-status\.loud/.test(css),
   'the loud state is a filled danger pill in CSS (a red word among grey ones gets scanned past)');
ok(/mesh-down-pulse/.test(css.slice(css.indexOf('.statusline .ingress-status.loud'))),
   'it reuses the mesh alarm animation rather than inventing a second one');
// The editor must actually be able to SET what the probe reads.
ok(/f\.domains/.test(setup) && /origin_url/.test(setup),
   'ProjectSetup edits domains AND the origin URL');
ok(/domains: f\.domains\.split/.test(setup), 'the domains textarea is parsed into the array the server validates');
ok(/ingress\.domains must be an array of hostnames/.test(read('server/src/lib/sites.js')),
   'and the server VALIDATES them by name instead of storing junk');

console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
process.exit(fail ? 1 : 0);
