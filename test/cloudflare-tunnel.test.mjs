// A CLOUDFLARE TUNNEL TOKEN PER PROJECT, AND PRODUCTION TUNNELS WITH IT ON EVERY SHIP.
//
// The job: "add a cloudflare token in provider settings per project allowing production server to
// automatically tunnel to cloudflare using that token."
//
// TRACE:
//   SET  — Project setup → Providers (web/src/ProjectSetup.jsx TokensSection, rendered from the
//          registry) → addProviderToken('cloudflare', paste) (lib/provider-tokens.js). The paste may
//          be the dashboard's whole install command; PROVIDERS.cloudflare.normalize keeps the token.
//   USE  — shipgate runShipBody → ensureProdTunnel(project, site, {mode}) (lib/cloudflare-tunnel.js),
//          BEFORE the container builds (Zeehive's own server target restarts the queenzee): it
//          inspects the tunnel container on the prod site's docker context and creates / keeps /
//          replaces it as `cloudflared tunnel --no-autoupdate run` with TUNNEL_TOKEN passed by NAME.
//   NEVER — the token is an INFRA credential: no dispatch, no cage (everyProviderEnv skips it).
//
// What this file covers:
//   A. the pure parser / hint / planner / docker argv.
//   B. the registry entry — paste shapes, refusals, never in a cage.
//   C. DB round trip — addProviderToken stores the NORMALIZED token with a tunnel hint.
//   D. ensureProdTunnel end-to-end against a FAKE `docker` on PATH (records argv + env): create,
//      keep, replace on rotation, refuse a foreign container, simulate runs nothing, paused = skip.
//   E. wiring — shipgate calls it before the build loop and never lets it fail the ship.
//
// Needs DATABASE_URL (a `zee db-sandbox --migrate` DSN is right). Cleans up its rows in a finally.
import { readFileSync, writeFileSync, mkdtempSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

let fail = 0;
const ok = (c, m) => { console.log(`  ${c ? '✓' : '✗ FAIL'} ${m}`); if (!c) fail++; };
const eq = (a, b, m) => ok(a === b, `${m} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

const T = (t = '6ff42ae2-765d-4adf-8112-31c55c1551ef', s = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0') =>
  Buffer.from(JSON.stringify({ a: '0123456789abcdef0123456789abcdef', t, s })).toString('base64');
const TOKEN = T();

const tun = await import('../server/src/lib/cloudflare-tunnel.js');
const { PROVIDERS, everyProviderEnv, addProviderToken, listProviderTokens, setProviderAccountPaused,
        credentialVendorMismatch } = await import('../server/src/lib/provider-tokens.js');

// ── A. pure ───────────────────────────────────────────────────────────────────
console.log('\n── A. parse / hint / plan / argv ──');
{
  eq(tun.parseTunnelToken(TOKEN)?.token, TOKEN, 'a bare token parses');
  eq(tun.parseTunnelToken(`docker run cloudflare/cloudflared:latest tunnel --no-autoupdate run --token ${TOKEN}`)?.token,
     TOKEN, 'the dashboard docker command yields the token');
  eq(tun.parseTunnelToken(`sudo cloudflared service install ${TOKEN}`)?.token, TOKEN, 'the service-install command yields the token');
  eq(tun.parseTunnelToken(`TUNNEL_TOKEN="${TOKEN}"`)?.token, TOKEN, 'TUNNEL_TOKEN=… yields the token');
  eq(tun.parseTunnelToken(TOKEN)?.tunnelId, '6ff42ae2-765d-4adf-8112-31c55c1551ef', 'the tunnel id is read');
  eq(tun.parseTunnelToken('sk-ant-oat01-' + 'x'.repeat(60)), null, 'a Claude key is not a tunnel token');
  eq(tun.parseTunnelToken('github_pat_' + 'A'.repeat(60)), null, 'a GitHub PAT is not a tunnel token');
  eq(tun.parseTunnelToken(Buffer.from('{"a":"x","t":"y"}').toString('base64') + 'AAAAAAAAAAAAAAAAAAAAAAAA'), null,
     'base64 JSON without a secret is refused');
  eq(tun.tunnelTokenHint(TOKEN), 'tunnel 6ff42ae2…', 'the hint names the tunnel, not the secret');
  ok(!tun.tunnelTokenHint(TOKEN).includes('c2VjcmV0'), 'the hint carries no secret');

  eq(tun.tunnelContainerName({ name: 'OmniBiz' }, { key: 'prod', ingress: {} }), 'omnibiz_cloudflared_prod', 'default name');
  eq(tun.tunnelContainerName({ name: 'omnibiz' }, { key: 'prod', ingress: { provider_container: 'cf_tun' } }), 'cf_tun',
     'the site\'s modelled ingress container wins');

  const fp = tun.tokenFingerprint(TOKEN);
  eq(tun.planTunnel({ token: null, existing: null }).action, 'skip', 'no token → skip');
  eq(tun.planTunnel({ token: TOKEN, existing: null }).action, 'create', 'nothing running → create');
  const managed = { 'zeehive.tunnel': 'managed', 'zeehive.tunnel_fp': fp };
  eq(tun.planTunnel({ token: TOKEN, existing: { running: true, labels: managed } }).action, 'keep', 'same token, running → keep');
  eq(tun.planTunnel({ token: TOKEN, existing: { running: false, labels: managed } }).action, 'replace', 'stopped → replace');
  eq(tun.planTunnel({ token: T(undefined, 'b3RoZXItc2VjcmV0LW90aGVyLXNlY3JldA=='), existing: { running: true, labels: managed } }).action,
     'replace', 'rotated token → replace');
  eq(tun.planTunnel({ token: TOKEN, existing: { running: true, labels: {} } }).action, 'refuse', 'foreign container → refuse');

  const args = tun.tunnelRunArgs({ ctx: 'mardale-prod', name: 'x_cf', network: 'x_net', project: { name: 'x' }, site: { key: 'prod' }, fp });
  ok(!args.join(' ').includes(TOKEN), 'the token is never in the docker argv');
  ok(args.join(' ').includes('-e TUNNEL_TOKEN'), 'TUNNEL_TOKEN is passed by name');
  ok(args.join(' ').includes('--network x_net') && args.join(' ').includes('--context mardale-prod'), 'context + network');
  ok(args.slice(-4).join(' ') === `${tun.CLOUDFLARED_IMAGE} tunnel --no-autoupdate run`, 'runs `cloudflared tunnel run`');
}

// ── B. registry ───────────────────────────────────────────────────────────────
console.log('\n── B. the provider registry entry ──');
{
  const p = PROVIDERS.cloudflare;
  ok(!!p, 'PROVIDERS.cloudflare exists');
  ok(!p.dispatch && !p.cage, 'no zee runs on it and it is not a cage credential');
  ok(p.valid(`cloudflared service install ${TOKEN}`) && p.normalize(`cloudflared service install ${TOKEN}`) === TOKEN,
     'a pasted install command validates and normalizes to the token');
  ok(!p.valid('ghp_' + 'a'.repeat(36)), 'a GitHub token is refused in the cloudflare slot');
  const { env } = everyProviderEnv([{ id: '1', provider: 'cloudflare', token: TOKEN, paused: false }]);
  ok(!Object.values(env).includes(TOKEN) && !env.ZEE_PROVIDERS, 'everyProviderEnv never puts it in a cage');
  eq(credentialVendorMismatch({ provider: 'kimi', token: TOKEN }), null, 'it asserts nothing about other vendors (attributable:false)');
}

// ── C/D. DB + fake docker ─────────────────────────────────────────────────────
if (!process.env.DATABASE_URL) {
  console.log('\n(skipping C/D — no DATABASE_URL)');
} else {
  const { q, one, pool } = await import('../server/src/db/pool.js');
  const pid = randomUUID();
  const name = `cftest-${pid.slice(0, 8)}`;
  const bin = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  const logf = join(bin, 'calls.log');
  const state = join(bin, 'state.json');      // what `docker inspect` answers; absent = no container
  // The fake docker: records argv + the TUNNEL_TOKEN it was GIVEN by env, and plays inspect/run/rm.
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logf)}, JSON.stringify({ a, tok: process.env.TUNNEL_TOKEN || null }) + '\\n');
const i = a.indexOf('inspect') >= 0 ? 'inspect' : a.indexOf('run') >= 0 ? 'run' : a.indexOf('rm') >= 0 ? 'rm' : null;
if (i === 'inspect') {
  if (!fs.existsSync(${JSON.stringify(state)})) { process.stderr.write('Error: No such object: x'); process.exit(1); }
  process.stdout.write(fs.readFileSync(${JSON.stringify(state)}, 'utf8')); process.exit(0);
}
if (i === 'run') {
  const labels = {}; a.forEach((v, k) => { if (v === '--label') { const [kk, ...vv] = a[k + 1].split('='); labels[kk] = vv.join('='); } });
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify([{ State: { Running: true }, Config: { Labels: labels } }]));
  process.stdout.write('abcdef1234567890\\n'); process.exit(0);
}
if (i === 'rm') { try { fs.unlinkSync(${JSON.stringify(state)}); } catch {} process.exit(0); }
process.exit(0);
`);
  chmodSync(join(bin, 'docker'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const calls = () => existsSync(logf) ? readFileSync(logf, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  try {
    await q(`INSERT INTO project (id, name, repo_root) VALUES ($1,$2,'/tmp/none')`, [pid, name]);
    const sid = (await one(`INSERT INTO deploy_site (project_id, key, tier, is_default, docker_ctx)
                            VALUES ($1,'prod','prod',true,'fake-ctx') RETURNING id`, [pid])).id;
    await q(`INSERT INTO container (project_id, role, tier, isolation, name, site_id, network)
             VALUES ($1,'server','prod','shared',$2,$3,$4)`, [pid, `${name}_server_prod`, sid, `${name}_net`]);
    const project = { id: pid, name };

    console.log('\n── C. stored through the Providers door ──');
    await addProviderToken(pid, 'cloudflare', `docker run cloudflare/cloudflared:latest tunnel --no-autoupdate run --token ${TOKEN}`, 'prod');
    const row = await one(`SELECT token, token_hint FROM provider_token WHERE project_id=$1 AND provider='cloudflare'`, [pid]);
    eq(row.token, TOKEN, 'the stored credential is the bare token');
    eq(row.token_hint, 'tunnel 6ff42ae2…', 'the stored hint names the tunnel');
    const listed = (await listProviderTokens(pid)).find((p) => p.provider === 'cloudflare');
    ok(listed?.connected && listed.prod_tunnel === true && !JSON.stringify(listed).includes(TOKEN),
       'the read model says connected + prod_tunnel and never carries the token');

    console.log('\n── D. ensureProdTunnel against a fake docker ──');
    const sim = await tun.ensureProdTunnel(project, null, { mode: 'simulate' });
    eq(sim.method, 'not-run-simulate', 'simulate plans only');
    eq(calls().length, 0, 'simulate runs no docker at all');
    ok(!String(sim.log).includes(TOKEN), 'the simulate log carries no token');

    const r1 = await tun.ensureProdTunnel(project, null, { mode: 'real' });
    eq(r1.method, 'created', 'first ship creates the tunnel');
    eq(r1.container, `${name}_cloudflared_prod`, 'named for the project + site');
    const run1 = calls().find((c) => c.a.includes('run'));
    ok(run1 && run1.tok === TOKEN, 'docker run was GIVEN the token by env');
    ok(run1 && !run1.a.join(' ').includes(TOKEN), 'and NOT in its argv');
    ok(run1 && run1.a.join(' ').includes('--context fake-ctx') && run1.a.join(' ').includes(`--network ${name}_net`),
       'on the prod site\'s context, on the prod server\'s network');
    ok(!!(await one(`SELECT last_used_at FROM provider_token WHERE project_id=$1 AND provider='cloudflare'`, [pid]))?.last_used_at,
       'the account shows as used');

    const r2 = await tun.ensureProdTunnel(project, null, { mode: 'real' });
    eq(r2.method, 'kept', 'a second ship with the same token keeps it');
    eq(calls().filter((c) => c.a.includes('run')).length, 1, 'no second docker run');

    const T2 = T(undefined, 'cm90YXRlZC1yb3RhdGVkLXJvdGF0ZWQtcm90YXRlZA==');
    await addProviderToken(pid, 'cloudflare', T2, 'rotated');
    const r3 = await tun.ensureProdTunnel(project, null, { mode: 'real' });
    eq(r3.method, 'replaced', 'a rotated (newer) token replaces the container');
    ok(calls().some((c) => c.a.includes('rm') && c.a.includes('-f')), 'the old container was removed first');
    eq(calls().filter((c) => c.a.includes('run')).pop()?.tok, T2, 'the newest active token is the one run');

    writeFileSync(state, JSON.stringify([{ State: { Running: true }, Config: { Labels: {} } }]));
    const before = calls().length;
    const r4 = await tun.ensureProdTunnel(project, null, { mode: 'real' });
    ok(r4.method === 'refused' && r4.ok === false && r4.nonfatal === true, 'a foreign container is refused, non-fatally');
    ok(calls().slice(before).every((c) => c.a.includes('inspect')), 'and nothing but inspect touched it');

    for (const a of await q(`SELECT id FROM provider_token WHERE project_id=$1`, [pid])) {
      await setProviderAccountPaused(pid, a.id, true, { by: 'test' });
    }
    eq((await tun.ensureProdTunnel(project, null, { mode: 'real' })).method, 'skipped', 'every account paused → skipped');
  } finally {
    await q(`DELETE FROM provider_token WHERE project_id=$1`, [pid]).catch(() => {});
    await q(`DELETE FROM container WHERE project_id=$1`, [pid]).catch(() => {});
    await q(`DELETE FROM deploy_site WHERE project_id=$1`, [pid]).catch(() => {});
    await q(`DELETE FROM project WHERE id=$1`, [pid]).catch(() => {});
    rmSync(bin, { recursive: true, force: true });
    await pool.end();
  }
}

// ── E. wiring ────────────────────────────────────────────────────────────────
console.log('\n── E. shipgate wiring ──');
{
  const sg = read('server/src/queenzee/shipgate.js');
  const call = sg.indexOf('ensureProdTunnel(project, site, { mode })');
  const loop = sg.indexOf('for (const c of cs) {');
  ok(call > 0 && call < loop, 'runShipBody ensures the tunnel BEFORE the build loop (self-restart safe)');
  ok(/results\.find\(\(r\) => !r\.ok && !r\.nonfatal\)/.test(sg), 'a nonfatal step is never the ship\'s failure reason');
  const ui = read('web/src/ProjectSetup.jsx');
  ok(ui.includes('p.prod_tunnel'), 'the Providers panel says where the token goes');
}

console.log(fail ? `\n✗ ${fail} failed` : '\n✓ all passed');
process.exit(fail ? 1 : 0);
