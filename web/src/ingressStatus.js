// IS THE SITE REACHABLE AT THE DOMAINS IT CLAIMS? The console's words for one deploy site's
// ingress probe (server: lib/ingress-status.js) — a PURE function, kept out of the JSX for the
// same reason meshStatus.js and gatewayHealth.js are: every surface says the same thing, and the
// states are testable in plain node.
//
// The honesty rules it inherits, both earned live:
//   • A READ that failed is not a verdict. An unreachable console API renders muted, never "DOWN".
//   • A 200 IS NOT SUCCESS. The green state requires the public reply to carry the SAME BUILD
//     FINGERPRINT as the origin — "answered" and "answered with production" are different facts,
//     and conflating them is how a parked page or another tenant reads as a healthy deploy.
//     A hostname that answers with no control to compare against is 'unverified', not up.
//   • A site with NO domains configured is not an outage — it is a LAN site, by design, quiet.

export const INGRESS_POLL_MS = 120_000;

// One domain's verdict → the short word a human scans, and the long one they hover for.
export const DOMAIN_WORDS = {
  ok: ['serving production', 'Answered, and served the same build as the origin — this really is production.'],
  'wrong-origin': ['WRONG ORIGIN', 'Something answers this hostname, but it is NOT the production build.'],
  'answered-unverified': ['answered (unverified)', 'Answered, but no origin is configured to compare against — not proof production is serving it.'],
  'no-dns': ['NO DNS', 'The hostname does not resolve. A tunnel route does not create a DNS record; publishing the public hostname does.'],
  'origin-unreachable': ['ORIGIN UNREACHABLE', 'The edge answered but could not reach the origin — the tunnel is up, the origin URL is the suspect.'],
  tls: ['TLS FAILED', 'The TLS handshake failed (certificate or SNI), before any application reply.'],
  'http-error': ['HTTP ERROR', 'Answered with a non-2xx status.'],
  unreachable: ['UNREACHABLE', 'No reply at all — refused or timed out.'],
};

export const domainWord = (verdict) => DOMAIN_WORDS[verdict] || ['unknown', 'No verdict recorded.'];

// The chip's word for a site. `status` is the server's ingress-status payload, `error` a READ
// failure, `siteKey` the site it belongs to.
export function ingressStatusWord({ status = null, error = null, siteKey = null } = {}) {
  const where = siteKey ? ` (${siteKey})` : '';
  if (error) {
    return { kind: 'ingress_unknown', loud: false, chip: 'public: unread',
             why: `Could not read the ingress status${where}: ${error}. That is a READ failure — it says `
                + 'nothing about whether the site is reachable.' };
  }
  if (!status) {
    return { kind: 'ingress_unknown', loud: false, chip: 'public: …',
             why: 'Reading the site\'s public reachability…' };
  }
  const domains = status.domains || [];
  if (!domains.length) {
    return { kind: 'ingress_none', loud: false, chip: 'public: not set up',
             why: `No public hostname is configured for this site${where}. That is the LAN default, not a `
                + 'fault — add a domain in Project setup → ingress to have it dialled.' };
  }
  const bad = domains.filter((d) => d.verdict !== 'ok' && d.verdict !== 'answered-unverified');
  const unver = domains.filter((d) => d.verdict === 'answered-unverified');
  const ok = domains.filter((d) => d.verdict === 'ok');

  const lines = domains.map((d) => {
    const [short] = domainWord(d.verdict);
    return `${d.host} — ${short}${d.detail ? `: ${d.detail}` : ''}`;
  });
  const tail = status.origin_url
    ? `\n\nOrigin (the control): ${status.origin_url}`
      + (status.origin_error ? ` — UNREADABLE from the queenzee: ${status.origin_error}` : '')
    : '\n\nNo origin URL configured, so nothing can be verified as production — set ingress.origin_url.';

  if (bad.length) {
    const first = bad[0];
    const [short] = domainWord(first.verdict);
    return {
      kind: 'ingress_broken', loud: true,
      chip: `PUBLIC ${short}: ${first.host}`,
      why: `${bad.length} of ${domains.length} public hostname(s) are not serving production${where}.`
         + `\n\n${lines.join('\n')}${tail}`,
    };
  }
  if (ok.length === domains.length) {
    return {
      kind: 'ingress_ok', loud: false,
      chip: `public: ${ok[0].host}${ok.length > 1 ? ` +${ok.length - 1}` : ''}`,
      why: `Every public hostname answers AND serves the same build as the origin${where} — a legit `
         + `reply from production.\n\n${lines.join('\n')}${tail}`,
    };
  }
  return {
    kind: 'ingress_unverified', loud: false,
    chip: `public: ${unver[0]?.host || domains[0].host} (unverified)`,
    why: `Answering, but not verified as production${where}.\n\n${lines.join('\n')}${tail}`,
  };
}
