// THE ALWAYS-VISIBLE PUBLIC-REACHABILITY INDICATOR — "can the world actually reach production,
// and is what answers really ours?" in the console status line, beside the mesh chip.
//
// NOT the same question as TunnelStatus.jsx, and the live case is why both exist. That chip asks
// "is cloudflared running and connected to Cloudflare's edge?" (docker inspect + its Registered
// connection lines) — and on 2026-09-24 it correctly said ONLINE while the site could not be
// reached at all. This chip asks the question from the other side of the internet: does the
// hostname resolve, does anything answer, and is what answers OUR BUILD? Online-but-unreachable is
// the normal shape of a tunnel fault, so the two chips are complementary, never redundant.
//
// Project setup records a site's ingress (domains, the tunnel/proxy container, the origin URL).
// That is CONFIG — until this chip it was never dialled, so the console could show a fully
// configured Cloudflare tunnel while the hostname resolved to nothing. The live failure
// (2026-09-24): Zero Trust said "tunnel online", a route was published for zeehive.originode.dev,
// and the site could not be reached — no DNS record pointed at the tunnel, and the route's origin
// named a `localhost` the cloudflared container could never reach (it runs on a different docker
// context from the webapp).
//
// The states (ingressStatus.js owns the words):
//   a claimed hostname not serving production → ⚠ PUBLIC NO DNS / ORIGIN UNREACHABLE / WRONG
//                                               ORIGIN — LOUD, names the hostname, tooltip says
//                                               the fix
//   every hostname answers with OUR build     → calm "public: <domain>", tooltip lists each
//   answering but no origin to compare        → quiet "(unverified)" — answered is not production
//   no domains / unread                       → quiet; a LAN site is not an outage and a failed
//                                               read is not a verdict
//
// Body/wrapper split, like MeshStatus.jsx: the body is a PURE FUNCTION OF PROPS so every state can
// be rendered through react-dom/server in a test; the fetch and the timer live in the default
// export. It polls the DEFAULT PROD site only — the one a human means by "production".
import React, { useState, useEffect, useCallback } from 'react';
import { getIngressStatus, getSites } from './api.js';
import { ingressStatusWord, INGRESS_POLL_MS } from './ingressStatus.js';

// PURE. `site` is the prod site this describes (null → render nothing), `status` the server's
// ingress-status payload, `error` a read failure, `onOpenSite(site)` the click-through.
export function IngressStatusChipBody({ site = null, status = null, error = null, onOpenSite = null }) {
  if (!site) return null;
  const word = ingressStatusWord({ status, error, siteKey: site.key });
  // A site with nothing configured says so quietly — but only when a human can act on it. With no
  // click-through wired there is nothing to offer, so stay silent rather than nag.
  if (word.kind === 'ingress_none' && !onOpenSite) return null;
  const open = onOpenSite ? () => onOpenSite(site) : null;
  return (
    <span className={`ingress-status ${word.kind}${word.loud ? ' loud' : ''}`}
          data-testid="ingress-status" data-kind={word.kind} data-loud={word.loud ? '1' : undefined}
          role={word.loud ? 'status' : undefined}
          title={word.why + (open ? `\n\nClick to open ingress settings for ${site.key}.` : '')}
          onClick={open || undefined}
          style={open ? { cursor: 'pointer' } : undefined}>
      {' · '}{word.chip}
    </span>
  );
}

// `projectId` is all the chrome has to pass: the chip resolves the project's DEFAULT PROD site
// itself (sites are not on the fleet poll) and then polls that one site's reachability. `sites`
// stays overridable so a test drives it without the network.
export default function IngressStatusChip({ projectId = null, sites = null, onOpenSite = null }) {
  const [loaded, setLoaded] = useState([]);
  useEffect(() => {
    if (sites || !projectId) return;
    let live = true;
    getSites(projectId).then((r) => { if (live) setLoaded(Array.isArray(r) ? r : []); })
      .catch(() => { if (live) setLoaded([]); });
    return () => { live = false; };
  }, [projectId, sites]);
  const all = sites || loaded;
  const prod = (all || []).filter((s) => s && s.tier === 'prod');
  const site = prod.find((s) => s.is_default) || prod[0] || null;
  const id = site?.id || null;
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);

  const read = useCallback(async () => {
    if (!id) return;
    try { setStatus(await getIngressStatus(id)); setError(null); }
    catch (e) {
      // A failed read must not leave the previous verdict standing — clear into 'unread', where
      // the word says the read failed instead of claiming anything about the site.
      setStatus(null); setError(e?.error || e?.message || String(e));
    }
  }, [id]);

  useEffect(() => {
    if (!id) return undefined;
    read();
    const t = setInterval(read, INGRESS_POLL_MS);
    return () => clearInterval(t);
  }, [id, read]);

  return <IngressStatusChipBody site={site} status={status} error={error} onOpenSite={onOpenSite} />;
}
