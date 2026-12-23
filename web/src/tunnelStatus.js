// THE PROD CLOUDFLARE TUNNEL IN WORDS — the pure half of the status-line chip (TunnelStatus.jsx),
// kept out of the JSX so it can be tested in plain node (the gatewayHealth.js / meshStatus.js
// precedent). The server's verdict (lib/cloudflare-tunnel.js tunnelVerdict) is a STATE; this turns
// it into a word, a reason and whether the ↻ (check again / start it now) belongs beside it.
//
//   online        → "tunnel: online"            calm green, no ↻
//   online, wrong network → "tunnel: online · wrong network"  amber, ↻ (routes naming a container 502)
//   connecting    → "tunnel: connecting…"        amber, ↻   (running, no edge connection yet)
//   not-started   → "tunnel: not started"        amber, ↻   (token connected, no container yet)
//   stopped       → "⚠ tunnel: down"             danger, ↻
//   refused       → "⚠ tunnel: name taken"       danger, no ↻ (a container we did not start — a human's call)
//   unknown       → "tunnel: no verdict"         muted, ↻   (could not ask docker)
//   not-configured / paused → nothing rendered: no token is not a fault.
export const TUNNEL_POLL_MS = 60_000;

export function tunnelStatusWord(s) {
  if (!s || s.state === 'not-configured' || s.state === 'paused') return null;
  const name = s.container ? ` (${s.container})` : '';
  const err = s.lastError || s.error || null;
  switch (s.state) {
    case 'online':
      if (s.wrong_network) {
        return { kind: 'tunnel_warn', chip: 'tunnel: online · wrong network', action: true,
          why: `cloudflared${name} is connected to Cloudflare but is not on the prod server's network`
            + `${s.network ? ` (${s.network})` : ''}, so routes that name a prod container (http://<container>:<port>) `
            + 'answer 502. ↻ restarts it on the right network.' };
      }
      return { kind: 'tunnel_ok', chip: 'tunnel: online', action: false,
        why: `cloudflared${name} holds ${s.connections} connection(s) to Cloudflare`
          + `${s.locations?.length ? ` (${s.locations.join(', ')})` : ''}. Whether a public hostname routes to it is `
          + 'set in the Cloudflare dashboard.'
          + (s.stale_token ? '\nIt runs on an OLDER token than the one connected — ↻ or the next ship replaces it.' : '') };
    case 'connecting':
      return { kind: 'tunnel_warn', chip: 'tunnel: connecting…', action: true,
        why: `cloudflared${name} is running but has no connection to Cloudflare yet.`
          + (err ? `\nLast error: ${err}` : '') };
    case 'not-started':
      return { kind: 'tunnel_warn', chip: 'tunnel: not started', action: true,
        why: `A Cloudflare token is connected, but no tunnel container${name} runs yet — it starts on the next ship, or ↻ now.` };
    case 'stopped':
      return { kind: 'tunnel_down', chip: '⚠ tunnel: down', action: true,
        why: `The tunnel container${name} exists but is not running.` };
    case 'refused':
      return { kind: 'tunnel_down', chip: '⚠ tunnel: name taken', action: false,
        why: `A container${name} that ZEEHIVE did not start holds the tunnel's name, so it is left alone. `
          + 'Remove it, or set a different ingress container on the prod site.' };
    default:
      return { kind: 'tunnel_unknown', chip: 'tunnel: no verdict', action: true,
        why: `Could not read the tunnel's state${err ? `: ${err}` : ''}.` };
  }
}
