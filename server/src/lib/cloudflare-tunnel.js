// THE PROD CLOUDFLARE TUNNEL — a project's production stack reaches the internet through a
// Cloudflare tunnel whose TOKEN lives in Project setup → Providers (provider 'cloudflare', an
// INFRA credential like github: no zee runs on it and it never enters a cage). On every real ship
// the queenzee ENSURES a `cloudflared tunnel run` container is up on the prod site's docker
// context, on the prod server's network, authenticated with that token — so connecting the token
// is all a human does; the tunnel follows production wherever the site points.
//
// What it is NOT: it does not create the tunnel or its public hostnames. A token comes from a
// REMOTELY-MANAGED tunnel (Cloudflare Zero Trust → Networks → Tunnels → Create → Docker), and the
// hostname → service routes (e.g. app.example.com → http://<server container>:<port>) are set in
// the Cloudflare dashboard. cloudflared joins the prod server's docker network precisely so those
// routes can name the server CONTAINER, not a host port.
//
// Idempotent by construction: the container carries a FINGERPRINT label of the token (a sha256
// prefix — never the token), so a ship with the same token leaves a running tunnel alone, a rotated
// token replaces it, and a container of that name that ZEEHIVE did not make is never touched.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { q, one } from '../db/pool.js';
import { cleanGitEnv } from './git.js';
import { resolveSite } from './sites.js';

export const CLOUDFLARED_IMAGE = process.env.CLOUDFLARED_IMAGE || 'cloudflare/cloudflared:latest';
export const MANAGED_LABEL = 'zeehive.tunnel';           // = 'managed' on every container we start
export const FINGERPRINT_LABEL = 'zeehive.tunnel_fp';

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
export function planTunnel({ token, existing }) {
  if (!token) return { action: 'skip', reason: 'no Cloudflare token connected for this project' };
  const fp = tokenFingerprint(token);
  if (!existing) return { action: 'create', fp };
  const labels = existing.labels || {};
  if (labels[MANAGED_LABEL] !== 'managed') {
    return { action: 'refuse', fp, reason: 'a container of that name exists and was not started by ZEEHIVE — '
      + 'it is left untouched; remove it, or set a different ingress container on the prod site' };
  }
  if (labels[FINGERPRINT_LABEL] !== fp) return { action: 'replace', fp, reason: 'the connected token changed' };
  if (!existing.running) return { action: 'replace', fp, reason: 'the tunnel container is not running' };
  return { action: 'keep', fp };
}

// PURE: the `docker run` argv. The token is passed by NAME (`-e TUNNEL_TOKEN`, value taken from the
// spawned docker CLI's env), so it never appears in an argv a process listing or a log can show.
export function tunnelRunArgs({ ctx, name, network, project, site, fp, image = CLOUDFLARED_IMAGE }) {
  return [
    ...(ctx ? ['--context', ctx] : []),
    'run', '-d', '--name', name, '--restart', 'unless-stopped',
    ...(network ? ['--network', network] : []),
    '-e', 'TUNNEL_TOKEN',
    '--label', `${MANAGED_LABEL}=managed`,
    '--label', `${FINGERPRINT_LABEL}=${fp}`,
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

function docker(args, { env = {}, timeout = 60000 } = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout, windowsHide: true, env: cleanGitEnv(env) });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}

function inspectContainer(ctx, name) {
  const r = docker([...(ctx ? ['--context', ctx] : []), 'inspect', '--type', 'container', name], { timeout: 30000 });
  if (r.status !== 0) {
    if (/no such (object|container)/i.test(r.err)) return { existing: null };
    return { error: `docker inspect ${name} failed: ${r.err.slice(-300)}` };
  }
  try {
    const c = JSON.parse(r.out)[0];
    return { existing: { running: !!c?.State?.Running, labels: c?.Config?.Labels || {} } };
  } catch (e) { return { error: `docker inspect ${name}: unreadable answer (${e.message})` }; }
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
    // The prod SERVER's network, so the Cloudflare routes can address the server container by name.
    const srv = await one(
      `SELECT network FROM container WHERE project_id=$1 AND tier='prod' AND role='server'
          AND ($2::uuid IS NULL OR site_id=$2::uuid OR site_id IS NULL)
        ORDER BY (site_id IS NULL) LIMIT 1`, [project.id, s.id || null]).catch(() => null);
    const network = srv?.network || null;
    if (mode !== 'real') {
      const fp = tokenFingerprint(token);
      return { ...step, method: 'not-run-simulate',
        log: `SHIP_MODE=simulate: would ensure ${name} on ${s.docker_ctx}${network ? ` (network ${network})` : ''} — `
          + `docker ${tunnelRunArgs({ ctx: s.docker_ctx, name, network, project, site: s, fp }).join(' ')}` };
    }
    const seen = inspectContainer(s.docker_ctx, name);
    if (seen.error) return { ...step, ok: false, method: 'failed', error: seen.error };
    const plan = planTunnel({ token, existing: seen.existing });
    if (plan.action === 'keep') return { ...step, method: 'kept', log: `${name} already running with the connected token` };
    if (plan.action === 'refuse') return { ...step, ok: false, method: 'refused', error: `${name}: ${plan.reason}` };
    const lines = [];
    if (plan.action === 'replace') {
      const rm = docker(['--context', s.docker_ctx, 'rm', '-f', name], { timeout: 60000 });
      lines.push(`replace (${plan.reason}): docker rm -f ${name} → ${rm.status === 0 ? 'ok' : rm.err.slice(-200)}`);
    }
    const run = docker(tunnelRunArgs({ ctx: s.docker_ctx, name, network, project, site: s, fp: plan.fp }),
      { env: { TUNNEL_TOKEN: token }, timeout: 180000 });
    if (run.status !== 0) {
      return { ...step, ok: false, method: 'failed', log: lines.join('\n'),
               error: `cloudflared failed to start as ${name} on ${s.docker_ctx}: ${run.err.slice(-400)}` };
    }
    lines.push(`started ${name} on ${s.docker_ctx}${network ? ` (network ${network})` : ''} → ${run.out.slice(0, 12)}`);
    // Reflect it on a modelled row of that name, if the inventory has one (the topology spec models
    // the tunnel as role=infra) — never invent a row here.
    await q(`UPDATE container SET health='up' WHERE project_id=$1 AND tier='prod' AND name=$2`, [project.id, name])
      .catch(() => {});
    return { ...step, method: plan.action === 'replace' ? 'replaced' : 'created', log: lines.join('\n') };
  } catch (e) {
    return { ...step, ok: false, method: 'failed', error: `tunnel step error: ${e.message}` };
  }
}
