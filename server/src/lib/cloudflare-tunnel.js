// THE PROD CLOUDFLARE TUNNEL — a project's production stack reaches the internet through a
// Cloudflare tunnel whose TOKEN lives in Project setup → Providers (provider 'cloudflare', an
// INFRA credential like github: no zee runs on it and it never enters a cage). On every real ship
// the queenzee ENSURES a `cloudflared tunnel run` container is up on the prod site's docker
// context, on every docker network the prod server and webapp are on, authenticated with that token — so connecting the token
// is all a human does; the tunnel follows production wherever the site points.
//
// What it is NOT: it does not create the tunnel or its public hostnames. A token comes from a
// REMOTELY-MANAGED tunnel (Cloudflare Zero Trust → Networks → Tunnels → Create → Docker), and the
// hostname → service routes (e.g. app.example.com → http://<server container>:<port>) are set in
// the Cloudflare dashboard. cloudflared joins every prod app container's docker network precisely so those
// routes can name the server CONTAINER, not a host port.
//
// Idempotent by construction: the container carries a FINGERPRINT label of the token (a sha256
// prefix — never the token), so a ship with the same token leaves a running tunnel alone, a rotated
// token replaces it, and a container of that name that ZEEHIVE did not make is never touched.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { q, one } from '../db/pool.js';
import { cleanGitEnv } from './git.js';
import { resolveSite } from './sites.js';

export const CLOUDFLARED_IMAGE = process.env.CLOUDFLARED_IMAGE || 'cloudflare/cloudflared:latest';
export const MANAGED_LABEL = 'zeehive.tunnel';           // = 'managed' on every container we start
export const FINGERPRINT_LABEL = 'zeehive.tunnel_fp';
export const NETWORK_LABEL = 'zeehive.tunnel_net';       // the networks it was put on — sorted, comma-joined ('' = docker default)

// ── PURE: what a pasted tunnel token IS ─────────────────────────────────────────────────────────
// A cloudflared tunnel token is base64 of {"a":<account tag>,"t":<tunnel id>,"s":<secret>}. The
// Cloudflare dashboard never shows it bare — it shows an INSTALL COMMAND with the token at the end
// (`cloudflared service install eyJ…`, `docker run cloudflare/cloudflared … --token eyJ…`), so the
// paste box accepts any of those and keeps only the token. Returns null for anything that does not
// decode to that shape — so a Claude key or a GitHub PAT pasted in the wrong slot is refused.
export function parseTunnelToken(input) {
  const words = String(input || '').trim().split(/\s+/)
    .map((w) => w.replace(/^TUNNEL_TOKEN=/, '').replace(/^["']|["']$/g, ''));
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    if (!/^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(w)) continue;
    let obj;
    try { obj = JSON.parse(Buffer.from(w, 'base64').toString('utf8')); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    const { a, t, s } = obj;
    if ([a, t, s].every((v) => typeof v === 'string' && v.length > 0)) {
      return { token: w, account: a, tunnelId: t };
    }
  }
  return null;
}

// The masked read model: the TUNNEL id (what the Cloudflare dashboard lists), never the secret.
export function tunnelTokenHint(token) {
  const p = parseTunnelToken(token);
  return p ? `tunnel ${p.tunnelId.slice(0, 8)}…` : null;
}

export function tokenFingerprint(token) {
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}

// The container's name: the site's modelled ingress container when the human named one
// (deploy_site.ingress.provider_container — the topology spec's "the container that IS the
// ingress"), else <project>_cloudflared_<site key>.
export function tunnelContainerName(project, site) {
  const named = String(site?.ingress?.provider_container || '').trim();
  if (named) return named;
  const base = String(project?.name || 'project').toLowerCase().replace(/[^a-z0-9_.-]+/g, '_');
  return `${base}_cloudflared_${String(site?.key || 'prod').replace(/[^a-z0-9_.-]+/gi, '_')}`;
}

// PURE: given the token and what is (or is not) running under the name, what to do.
//   existing = null | { running, labels }
export function planTunnel({ token, existing, network = null }) {
  if (!token) return { action: 'skip', reason: 'no Cloudflare token connected for this project' };
  const fp = tokenFingerprint(token);
  if (!existing) return { action: 'create', fp };
  const labels = existing.labels || {};
  if (labels[MANAGED_LABEL] !== 'managed') {
    return { action: 'refuse', fp, reason: 'a container of that name exists and was not started by ZEEHIVE — '
      + 'it is left untouched; remove it, or set a different ingress container on the prod site' };
  }
  if (labels[FINGERPRINT_LABEL] !== fp) return { action: 'replace', fp, reason: 'the connected token changed' };
  // A tunnel on the WRONG network cannot resolve the prod container names its routes use — the
  // 2026-12-06 502 ("dial tcp [::1]:5180") was a tunnel started on docker's default bridge.
  if ((labels[NETWORK_LABEL] || '') !== (network || '')) {
    return { action: 'replace', fp, reason: `the prod containers are on ${network || 'the docker default'} — the tunnel is not on all of them` };
  }
  if (!existing.running) return { action: 'replace', fp, reason: 'the tunnel container is not running' };
  return { action: 'keep', fp };
}

// PURE: the `docker run` argv. The token is passed by NAME (`-e TUNNEL_TOKEN`, value taken from the
// spawned docker CLI's env), so it never appears in an argv a process listing or a log can show.
export function tunnelRunArgs({ ctx, name, network, project, site, fp, image = CLOUDFLARED_IMAGE }) {
  return [
    ...(ctx ? ['--context', ctx] : []),
    'run', '-d', '--name', name, '--restart', 'unless-stopped',
    ...(network ? ['--network', String(network).split(',')[0]] : []),   // the rest: `docker network connect` after the run
    '-e', 'TUNNEL_TOKEN',
    '--label', `${MANAGED_LABEL}=managed`,
    '--label', `${FINGERPRINT_LABEL}=${fp}`,
    '--label', `${NETWORK_LABEL}=${network || ''}`,
    '--label', `zeehive.project=${project?.name || ''}`,
    '--label', 'zeehive.role=infra',
    '--label', `zeehive.site=${site?.key || 'prod'}`,
    image, 'tunnel', '--no-autoupdate', 'run',
  ];
}

// ── I/O ─────────────────────────────────────────────────────────────────────────────────────────

// The freshest ACTIVE cloudflare account's token (a paused account is never used — pausing it is
// how a human stops the next ship from touching the tunnel without disconnecting the token).
export async function activeTunnelToken(projectId, { touch = false } = {}) {
  const row = await one(
    `SELECT id, token FROM provider_token WHERE project_id=$1 AND provider='cloudflare'
        AND paused_at IS NULL ORDER BY created_at DESC LIMIT 1`, [projectId]);
  if (row && touch) await q(`UPDATE provider_token SET last_used_at=now() WHERE id=$1`, [row.id]);
  return row?.token || null;
}

// Async on purpose: the console's ↻ calls this inside a request, and a sync spawn would freeze the
// whole server for as long as an image pull takes.
function docker(args, { env = {}, timeout = 60000 } = {}) {
  return new Promise((res) => {
    execFile('docker', args, { encoding: 'utf8', timeout, windowsHide: true, env: cleanGitEnv(env), maxBuffer: 4 << 20 },
      (err, stdout, stderr) => res({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        out: (stdout || '').trim(), err: (stderr || err?.message || '').trim() }));
  });
}

async function inspectContainer(ctx, name) {
  const r = await docker([...(ctx ? ['--context', ctx] : []), 'inspect', '--type', 'container', name], { timeout: 30000 });
  if (r.status !== 0) {
    if (/no such (object|container)/i.test(r.err)) return { existing: null };
    return { error: `docker inspect ${name} failed: ${r.err.slice(-300)}` };
  }
  try {
    const c = JSON.parse(r.out)[0];
    return { existing: { running: !!c?.State?.Running, labels: c?.Config?.Labels || {} } };
  } catch (e) { return { error: `docker inspect ${name}: unreadable answer (${e.message})` }; }
}

// THE NETWORKS THE TUNNEL BELONGS ON — EVERY user-defined network any prod app container (server,
// webapp) is on, so a route naming ANY of them (http://<container>:<port>) resolves from cloudflared.
// Each container's row network when it records one, else what docker says it is ACTUALLY attached to
// (a compose-made stack — Zeehive's own — leaves the rows' network NULL). One network is not enough:
// zeehive_server is on zee-hive-net AND zeehive_default while zeehive_web is only on the latter, and
// picking "the server's first" put the tunnel on zee-hive-net (2026-12-06, the second 502).
// Returned as ONE canonical string — sorted, comma-joined, '' for none — the form the label stores,
// so the ensure step and the status read compare the same thing. Shared by both so they cannot disagree.
export async function prodTunnelNetworks(project, site, { mode = 'real' } = {}) {
  const rows = await q(
    `SELECT name, network FROM container WHERE project_id=$1 AND tier='prod' AND role IN ('server','webapp')
        AND ($2::uuid IS NULL OR site_id=$2::uuid OR site_id IS NULL)`, [project.id, site?.id || null]).catch(() => []);
  const nets = new Set();
  for (const r of rows) {
    if (r.network) { nets.add(r.network); continue; }
    if (!r.name || mode !== 'real' || !site?.docker_ctx) continue;
    for (const n of await liveNetworksOf(site.docker_ctx, r.name)) nets.add(n);
  }
  return [...nets].sort().join(',');
}

// Every user-defined network a container is attached to (never 'bridge', 'host' or 'none' —
// container names do not resolve there). [] when it cannot be read.
async function liveNetworksOf(ctx, name) {
  const r = await docker(['--context', ctx, 'inspect', '--type', 'container', '--format', '{{json .NetworkSettings.Networks}}', name],
    { timeout: 20000 });
  if (r.status !== 0) return [];
  try {
    return Object.keys(JSON.parse(r.out) || {}).filter((n) => !['bridge', 'host', 'none'].includes(n));
  } catch { return []; }
}

// ENSURE the prod tunnel for one site. Never throws — the answer is a ship-results step:
//   { role:'tunnel', ok, method, container, log, error?, nonfatal:true }
// A tunnel fault never fails a ship (the build is what the human approved); it is reported on the
// ship card instead, where a human reads it.
export async function ensureProdTunnel(project, site = null, { mode = 'real' } = {}) {
  const step = { role: 'tunnel', ok: true, nonfatal: true, method: null, container: null, log: '' };
  try {
    const s = site || await resolveSite(project.id, 'prod');
    const token = await activeTunnelToken(project.id, { touch: mode === 'real' });
    if (!token) return { ...step, method: 'skipped', log: 'no active Cloudflare token in Project setup → Providers' };
    if (!s?.docker_ctx) {
      return { ...step, ok: false, method: 'failed', error: 'no prod docker context for this project — cannot start the tunnel' };
    }
    const name = tunnelContainerName(project, s);
    step.container = name;
    // Every network a prod app container is on, so the Cloudflare routes can address any of them by name.
    const network = await prodTunnelNetworks(project, s, { mode });
    if (mode !== 'real') {
      const fp = tokenFingerprint(token);
      return { ...step, method: 'not-run-simulate',
        log: `SHIP_MODE=simulate: would ensure ${name} on ${s.docker_ctx}${network ? ` (network ${network})` : ''} — `
          + `docker ${tunnelRunArgs({ ctx: s.docker_ctx, name, network, project, site: s, fp }).join(' ')}` };
    }
    const seen = await inspectContainer(s.docker_ctx, name);
    if (seen.error) return { ...step, ok: false, method: 'failed', error: seen.error };
    const plan = planTunnel({ token, existing: seen.existing, network });
    if (plan.action === 'keep') return { ...step, method: 'kept', log: `${name} already running with the connected token` };
    if (plan.action === 'refuse') return { ...step, ok: false, method: 'refused', error: `${name}: ${plan.reason}` };
    const lines = [];
    if (plan.action === 'replace') {
      const rm = await docker(['--context', s.docker_ctx, 'rm', '-f', name], { timeout: 60000 });
      lines.push(`replace (${plan.reason}): docker rm -f ${name} → ${rm.status === 0 ? 'ok' : rm.err.slice(-200)}`);
    }
    const run = await docker(tunnelRunArgs({ ctx: s.docker_ctx, name, network, project, site: s, fp: plan.fp }),
      { env: { TUNNEL_TOKEN: token }, timeout: 180000 });
    if (run.status !== 0) {
      return { ...step, ok: false, method: 'failed', log: lines.join('\n'),
               error: `cloudflared failed to start as ${name} on ${s.docker_ctx}: ${run.err.slice(-400)}` };
    }
    lines.push(`started ${name} on ${s.docker_ctx}${network ? ` (network ${network})` : ''} → ${run.out.slice(0, 12)}`);
    for (const extra of (network ? network.split(',').slice(1) : [])) {
      const con = await docker(['--context', s.docker_ctx, 'network', 'connect', extra, name], { timeout: 30000 });
      if (con.status !== 0) {
        return { ...step, ok: false, method: 'failed', log: lines.join('\n'),
                 error: `${name} started but could not join network ${extra}: ${con.err.slice(-300)}` };
      }
      lines.push(`connected ${name} to ${extra}`);
    }
    // Reflect it on a modelled row of that name, if the inventory has one (the topology spec models
    // the tunnel as role=infra) — never invent a row here.
    await q(`UPDATE container SET health='up' WHERE project_id=$1 AND tier='prod' AND name=$2`, [project.id, name])
      .catch(() => {});
    return { ...step, method: plan.action === 'replace' ? 'replaced' : 'created', log: lines.join('\n') };
  } catch (e) {
    return { ...step, ok: false, method: 'failed', error: `tunnel step error: ${e.message}` };
  }
}

// ── IS THE TUNNEL ONLINE? — the console's status-line chip (web/src/TunnelStatus.jsx) ─────────────
//
// cloudflared keeps up to four connections to Cloudflare's edge and logs each one:
//   INF Registered tunnel connection connIndex=0 connection=… location=ams01 protocol=quic
//   INF Unregistered tunnel connection connIndex=0 …
//   ERR … Unauthorized: Invalid tunnel secret          (a bad / revoked token)
// PURE: replay a log tail and count the connIndexes still registered at the end. ≥1 = ONLINE (the
// edge can reach this container). That is the whole claim — whether a public hostname ROUTES to it
// is configured in the Cloudflare dashboard and is not visible from here.
export function tunnelConnectionsFromLog(text) {
  const live = new Map();          // connIndex → location
  let lastError = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const idx = (line.match(/connIndex=(\d+)/) || [])[1];
    if (/Registered tunnel connection/.test(line) && !/Unregistered/.test(line) && idx != null) {
      live.set(idx, (line.match(/location=(\S+)/) || [])[1] || null);
      lastError = null;
    } else if (/Unregistered tunnel connection/.test(line) && idx != null) {
      live.delete(idx);
    } else if (/\b(ERR|error=)/.test(line)) {
      lastError = line.replace(/^\S+Z\s+/, '').slice(0, 300);
      if (/Unauthorized|Invalid tunnel secret|tunnel not found/i.test(line)) live.clear();
    }
  }
  return { connections: live.size, locations: [...new Set([...live.values()].filter(Boolean))], lastError };
}

// PURE: the verdict the chip renders. state ∈ not-configured | paused | not-started | stopped |
// connecting | online | refused | unknown.
export function tunnelVerdict({ token, paused, container, existing, running, log, error, network = undefined }) {
  if (error) return { state: 'unknown', container, error };
  if (!token) return { state: paused ? 'paused' : 'not-configured', container: null };
  if (!existing) return { state: 'not-started', container };
  const labels = existing.labels || {};
  if (labels[MANAGED_LABEL] !== 'managed') return { state: 'refused', container };
  if (labels[FINGERPRINT_LABEL] !== tokenFingerprint(token)) {
    // a running tunnel on an OLDER token still says what it is — the next ship replaces it
    const c = tunnelConnectionsFromLog(log);
    return { state: running && c.connections ? 'online' : (running ? 'connecting' : 'stopped'),
             container, ...c, stale_token: true };
  }
  if (!running) return { state: 'stopped', container };
  const c = tunnelConnectionsFromLog(log);
  // Online but NOT on the prod server's network: the edge reaches it, the routes' container names do
  // not resolve from it (→ Cloudflare 502). Says so, so the chip can offer the ↻ that moves it.
  const wrongNet = network !== undefined && (labels[NETWORK_LABEL] || '') !== (network || '');
  return { state: c.connections > 0 ? 'online' : 'connecting', container, ...c,
           ...(wrongNet ? { wrong_network: true, network: network || null } : {}) };
}

const statusCache = new Map();     // projectId → { at, value } — the chip polls; docker is not asked more than this
const STATUS_TTL_MS = 20_000;

// I/O: read the prod tunnel's state for one project. Never throws.
export async function prodTunnelStatus(projectId, { fresh = false } = {}) {
  const hit = statusCache.get(projectId);
  if (!fresh && hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value;
  let value;
  try {
    const token = await activeTunnelToken(projectId);
    const anyRow = token ? true : !!(await one(
      `SELECT 1 FROM provider_token WHERE project_id=$1 AND provider='cloudflare' LIMIT 1`, [projectId]));
    const project = await one(`SELECT id, name FROM project WHERE id=$1`, [projectId]);
    const site = await resolveSite(projectId, 'prod');
    const container = project && site ? tunnelContainerName(project, site) : null;
    if (!token) value = tunnelVerdict({ token: null, paused: anyRow });
    else if (!site?.docker_ctx) value = { state: 'unknown', container, error: 'no prod docker context for this project' };
    else {
      const ins = await docker(['--context', site.docker_ctx, 'inspect', '--type', 'container', container], { timeout: 20000 });
      if (ins.status !== 0 && !/no such (object|container)/i.test(ins.err)) {
        value = tunnelVerdict({ error: `docker inspect failed: ${ins.err.trim().slice(-200)}`, container });
      } else if (ins.status !== 0) {
        value = tunnelVerdict({ token, container, existing: null });
      } else {
        const c = JSON.parse(ins.out)[0] || {};
        const running = !!c.State?.Running;
        const logs = running
          ? await docker(['--context', site.docker_ctx, 'logs', '--tail', '400', container], { timeout: 20000 })
          : { out: '', err: '' };
        value = tunnelVerdict({ token, container, running, network: await prodTunnelNetworks(project, site),
          existing: { labels: c.Config?.Labels || {} }, log: `${logs.out}\n${logs.err}` });
      }
    }
    value.site = site?.key || null;
  } catch (e) {
    value = { state: 'unknown', error: e.message };
  }
  value.checked_at = new Date().toISOString();
  statusCache.set(projectId, { at: Date.now(), value });
  return value;
}
