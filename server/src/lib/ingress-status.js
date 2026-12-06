// IS THE SITE REACHABLE FROM THE PUBLIC INTERNET, AND IS WHAT ANSWERS ACTUALLY OURS?
//
// A deploy site records HOW it is reached (lib/sites.js — `ingress.kind` lan / reverse-proxy /
// cloudflare-tunnel / wireguard). Until this module that was DOCUMENTATION: a hostname typed into
// a form, never dialled. The live failure that earned it (2026-09-24): a human published a
// Cloudflare tunnel route for zeehive.originode.dev, the Zero-Trust page said "tunnel online", and
// the site could not be reached — because "tunnel online" means cloudflared reached Cloudflare's
// edge and says NOTHING about (a) whether any DNS record points at that tunnel or (b) whether the
// origin the route names can be reached from where cloudflared actually runs.
//
// So the probe answers the question a human actually has, and it refuses to call a 200 a success:
//
//   ok                  — answered, AND the reply FINGERPRINT matches the origin's: a legit reply
//                         from production. This is the only green verdict.
//   wrong-origin        — answered, fingerprint does NOT match: something is serving this hostname
//                         and it is not the production app (a parked page, another tenant, a stale
//                         proxy). The failure mode that reads as success everywhere else.
//   answered-unverified — answered 2xx but no origin was configured to compare against. NOT green:
//                         the project's own doctrine is that an answer from an unknown server is
//                         not evidence (CLAUDE.md "two servers answer the same paths").
//   no-dns              — the hostname does not resolve. A tunnel ROUTE does not create a DNS
//                         record; publishing a public hostname (or `cloudflared tunnel route dns`)
//                         is what does. The exact live fault above.
//   origin-unreachable  — the edge answered for us but could not reach the origin (Cloudflare 1033
//                         / 502 / 521 / 523 / 530). The tunnel is up; the origin URL is wrong or
//                         the service is down. The SECOND live fault above: a cloudflared container
//                         on one docker context cannot reach `localhost:5180` of another machine.
//   tls                 — the TLS handshake failed (cert/SNI), not an application fault.
//   http-error          — answered with some other non-2xx.
//   unreachable         — refused or timed out before any reply.
//
// Everything here is PURE except probeIngressDomain's one fetch, which is injectable — so the
// classification table is driven in plain node instead of against the internet.

// Cloudflare's own origin-side failures. 1033 = tunnel/hostname not routed to a running tunnel;
// 52x/530 = edge reached, origin did not answer. Body codes matter because Cloudflare returns 530
// with the real code ("error code: 1033") in the page.
const CF_ORIGIN_CODES = [502, 521, 522, 523, 524, 530];
const CF_BODY_CODE = /error code:\s*(\d{3,4})|Error\s*(10\d\d)/i;

export const INGRESS_POLL_MS = 120_000;   // a public hostname does not move minute to minute

// PURE: the hostnames a site claims, from `ingress.domains` (strings, or { host } objects) plus the
// host of `ingress.public_url` — deduped, lowercased, order preserved. public_url stays supported
// because it is what every existing site already carries; `domains` is how a human adds the
// subdomains a tunnel serves (one provider, many hostnames).
export function ingressDomains(ingress = {}) {
  const out = [];
  const add = (raw) => {
    if (typeof raw !== 'string') return;
    let s = raw.trim();
    if (!s) return;
    // Accept a full URL or a bare hostname; keep only the host.
    try { if (/^https?:\/\//i.test(s)) s = new URL(s).host; } catch { return; }
    s = s.replace(/\/.*$/, '').toLowerCase();
    if (s && !out.includes(s)) out.push(s);
  };
  for (const d of Array.isArray(ingress.domains) ? ingress.domains : []) {
    add(typeof d === 'string' ? d : d?.host);
  }
  add(ingress.public_url);
  return out;
}

// PURE: the identity of what a web origin served. The console's index.html references hashed build
// assets (`/assets/index-<hash>.js`), which change every build and are identical for every client
// of the SAME build — so the set of asset paths is a fingerprint that needs no endpoint, no auth
// and no data. An HTML page with no assets fingerprints as '' and can therefore never match a real
// build, which is the correct answer for a parked page.
export function originFingerprint(body = '') {
  const found = [...String(body).matchAll(/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g)].map((m) => m[0]);
  return [...new Set(found)].sort().join(',');
}

// PURE: one domain's verdict from what the dial came back with. `fp` is the public reply's
// fingerprint, `originFp` the origin control's (null = no control to compare against).
export function classifyIngressReply({ error = null, status = null, body = '', fp = null, originFp = null } = {}) {
  if (error) {
    const code = String(error.code || error.message || error);
    if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|getaddrinfo/i.test(code)) {
      return { verdict: 'no-dns',
               detail: 'the hostname does not resolve — no DNS record points at this tunnel. '
                 + 'A tunnel ROUTE does not create one: publish the public hostname (Zero Trust → '
                 + 'Tunnels → Public hostname) or run `cloudflared tunnel route dns <tunnel> <host>`.' };
    }
    if (/CERT|TLS|SSL|ERR_TLS|self.signed|altname/i.test(code)) {
      return { verdict: 'tls', detail: `TLS handshake failed: ${code}` };
    }
    return { verdict: 'unreachable', detail: `no reply: ${code}` };
  }
  const bodyCode = CF_BODY_CODE.exec(String(body || ''));
  const cfCode = bodyCode ? Number(bodyCode[1] || bodyCode[2]) : null;
  if (CF_ORIGIN_CODES.includes(Number(status)) || cfCode === 1033 || (cfCode && cfCode >= 1000)) {
    return { verdict: 'origin-unreachable',
             detail: `the edge answered ${status}${cfCode ? ` (error ${cfCode})` : ''} but could not reach the `
               + 'origin. The tunnel is up; the ORIGIN URL is the suspect — a cloudflared container '
               + 'resolves `localhost` to ITSELF, not to the host, and not at all to a service on '
               + 'another machine. Point it at the address that actually serves the app.' };
  }
  if (!(Number(status) >= 200 && Number(status) < 400)) {
    return { verdict: 'http-error', detail: `answered HTTP ${status}` };
  }
  if (!originFp) {
    return { verdict: 'answered-unverified',
             detail: `answered HTTP ${status}, but no origin is configured to compare it against — `
               + 'an answer from an unidentified server is not evidence that production is serving it. '
               + 'Set the ingress origin URL (what the tunnel forwards to) to verify.' };
  }
  if (fp && fp === originFp) {
    return { verdict: 'ok', detail: `answered HTTP ${status} and served the SAME build as the origin` };
  }
  return { verdict: 'wrong-origin',
           detail: `answered HTTP ${status} but served a DIFFERENT build than the origin `
             + `(public ${fp || 'no assets'} vs origin ${originFp}) — something else is serving this hostname.` };
}

// The one impure call: GET a url, bounded, never throwing. Returns { status, body, error }.
async function dial(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  try {
    const r = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text().catch(() => '');
    return { status: r.status, body };
  } catch (e) {
    return { error: e.cause || e };
  }
}

// One domain, end to end: dial the public hostname, dial the ORIGIN control, classify.
// `originFp` may be passed in by the caller so a site with many domains reads its origin once.
export async function probeIngressDomain(host, { originUrl = null, originFp = null, fetchImpl, timeoutMs } = {}) {
  const url = `https://${host}/`;
  const pub = await dial(url, { fetchImpl, timeoutMs });
  let fp = null;
  if (!pub.error) fp = originFingerprint(pub.body);
  let control = originFp;
  if (control === null && originUrl) {
    const o = await dial(originUrl, { fetchImpl, timeoutMs });
    control = o.error ? null : originFingerprint(o.body);
  }
  const c = classifyIngressReply({ error: pub.error, status: pub.status, body: pub.body, fp, originFp: control });
  return { host, url, http_status: pub.status ?? null, ...c };
}

// PURE: the site-level roll-up. Loud only when a domain is CLAIMED and demonstrably not serving
// production — the same honesty rule the mesh chip lives by: an unread or unconfigured state is
// never an alarm.
export function rollUpIngress(domains = []) {
  if (!domains.length) return { verdict: 'none', ok: 0, bad: 0, total: 0 };
  const bad = domains.filter((d) => ['no-dns', 'origin-unreachable', 'wrong-origin', 'http-error', 'unreachable', 'tls']
    .includes(d.verdict));
  const ok = domains.filter((d) => d.verdict === 'ok');
  return {
    verdict: bad.length ? 'broken' : ok.length === domains.length ? 'ok' : 'unverified',
    ok: ok.length, bad: bad.length, total: domains.length,
  };
}

// The read model the route answers: every claimed hostname, dialled, plus the roll-up.
export async function ingressStatusForSite(site, { fetchImpl, timeoutMs } = {}) {
  const ingress = site?.ingress || {};
  const hosts = ingressDomains(ingress);
  const originUrl = typeof ingress.origin_url === 'string' && ingress.origin_url.trim()
    ? ingress.origin_url.trim() : null;
  // Read the origin ONCE for all domains (one control, many hostnames).
  let originFp = null;
  let originError = null;
  if (originUrl) {
    const o = await dial(originUrl, { fetchImpl, timeoutMs });
    if (o.error) originError = String(o.error.code || o.error.message || o.error);
    else originFp = originFingerprint(o.body);
  }
  const domains = [];
  for (const h of hosts) {
    domains.push(await probeIngressDomain(h, { originUrl, originFp, fetchImpl, timeoutMs }));
  }
  return {
    site_id: site?.id ?? null,
    site_key: site?.key ?? null,
    kind: ingress.kind || 'lan',
    origin_url: originUrl,
    origin_fingerprint: originFp,
    origin_error: originError,
    domains,
    ...rollUpIngress(domains),
  };
}
