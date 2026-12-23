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
//   F. ONLINE? — the cloudflared log parser, the verdict, the chip's words, and the rendered chip:
//      nothing without a token, a ↻ only when configured-but-not-online (and never on a foreign name).
//   H. THE 2026-12-06 502: a compose-made prod server has NO network on its row, so the tunnel landed
//      on docker's default bridge and `http://<container>:<port>` routes 502'd. Now it joins the
//      server container's LIVE network, a tunnel on the wrong network is replaced, and the status says so.
//   G. the status reader + POST /tunnel-start route logic against the same fake docker (logs too).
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
  eq(tun.planTunnel({ token: TOKEN, network: 'zeehive_default', existing: { running: true, labels: managed } }).action,
     'replace', 'running on the default bridge while prod is on zeehive_default → replace');
  eq(tun.planTunnel({ token: TOKEN, network: 'zeehive_default', existing: { running: true, labels: { ...managed, 'zeehive.tunnel_net': 'zeehive_default' } } }).action,
     'keep', 'already on the right network → keep');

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
if (a.includes('--format')) { const nf = ${JSON.stringify(state)} + '.nets.' + a[a.length - 1]; process.stdout.write(fs.existsSync(nf) ? fs.readFileSync(nf, 'utf8') : '{}'); process.exit(0); }
if (a.includes('logs')) { const lf = ${JSON.stringify(state)} + '.log'; if (fs.existsSync(lf)) process.stderr.write(fs.readFileSync(lf, 'utf8')); process.exit(0); }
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


    console.log('\n── G. the status reader, on a fake docker with cloudflared logs ──');
    // r4 left a FOREIGN container in place → name taken
    eq((await tun.prodTunnelStatus(pid, { fresh: true })).state, 'refused', 'a foreign same-named container reads as refused');
    rmSync(state, { force: true });
    eq((await tun.prodTunnelStatus(pid, { fresh: true })).state, 'not-started', 'token connected, no container → not-started');
    const started = await tun.ensureProdTunnel(project, null, { mode: 'real' });   // what POST /tunnel-start runs
    eq(started.method, 'created', 'the ↻ step (ensureProdTunnel) starts it');
    writeFileSync(state + '.log', '2026-12-06T04:00:00Z ERR Failed to dial a quic connection error="timeout"\n');
    eq((await tun.prodTunnelStatus(pid, { fresh: true })).state, 'connecting', 'running with no edge connection → connecting');
    writeFileSync(state + '.log', [
      '2026-12-06T04:00:01Z INF Registered tunnel connection connIndex=0 connection=a event=0 ip=1.1.1.1 location=ams01 protocol=quic',
      '2026-12-06T04:00:02Z INF Registered tunnel connection connIndex=1 connection=b event=0 ip=1.1.1.2 location=fra08 protocol=quic',
    ].join('\n'));
    const on = await tun.prodTunnelStatus(pid, { fresh: true });
    ok(on.state === 'online' && on.connections === 2 && on.locations.join() === 'ams01,fra08', 'registered connections → online, 2, ams01+fra08');
    const cached = await tun.prodTunnelStatus(pid);
    eq(cached.checked_at, on.checked_at, 'a non-fresh read inside 20s is served from the cache');
    rmSync(state + '.log', { force: true });

    console.log('\n── H. the 2026-12-06 502s — compose-made prod rows carry NO network ──');
    // THE REAL TOPOLOGY: zeehive_server on bridge + zee-hive-net + zeehive_default (its entrypoint
    // self-joins zee-hive-net); zeehive_web ONLY on zeehive_default. Picking "the server's first user
    // network" chose zee-hive-net, where zeehive_web does not resolve — the second 502.
    await q(`UPDATE container SET network=NULL WHERE project_id=$1 AND role='server'`, [pid]);
    await q(`INSERT INTO container (project_id, role, tier, isolation, name, site_id) VALUES ($1,'webapp','prod','shared',$2,$3)`,
      [pid, `${name}_web`, sid]);
    writeFileSync(`${state}.nets.${name}_server_prod`, JSON.stringify({ bridge: {}, 'zee-hive-net': {}, zeehive_default: {} }));
    writeFileSync(`${state}.nets.${name}_web`, JSON.stringify({ zeehive_default: {} }));
    eq(await tun.prodTunnelNetworks(project, { id: sid, docker_ctx: 'fake-ctx' }), 'zee-hive-net,zeehive_default',
       'EVERY user network of the prod server AND webapp, never "bridge"');
    const st = await tun.prodTunnelStatus(pid, { fresh: true });
    ok(st.wrong_network === true, 'a tunnel not on all of them is flagged wrong_network');
    const W = await import('../web/src/tunnelStatus.js');
    const ww = W.tunnelStatusWord({ ...st, state: 'online' });
    ok(/wrong network/.test(ww.chip) && ww.action === true, 'the chip says "wrong network" and offers ↻');
    const n0 = calls().length;
    const moved = await tun.ensureProdTunnel(project, null, { mode: 'real' });
    eq(moved.method, 'replaced', '↻ / the next ship replaces it');
    const after = calls().slice(n0);
    const runCall = after.find((c) => c.a.includes('run'));
    ok(runCall && runCall.a.join(' ').includes('--network zee-hive-net'), 'docker run on the first network');
    ok(after.some((c) => c.a.join(' ').includes('network connect zeehive_default')),
       'then "docker network connect zeehive_default" — so http://<web container>:<port> resolves');
    eq((await tun.prodTunnelStatus(pid, { fresh: true })).wrong_network, undefined, 'after which the status no longer flags it');
    eq((await tun.ensureProdTunnel(project, null, { mode: 'real' })).method, 'kept', 'and a further ship keeps it');
    for (const f of [`${state}.nets.${name}_server_prod`, `${state}.nets.${name}_web`]) rmSync(f, { force: true });
    for (const a of await q(`SELECT id FROM provider_token WHERE project_id=$1`, [pid])) {
      await setProviderAccountPaused(pid, a.id, true, { by: 'test' });
    }
    eq((await tun.ensureProdTunnel(project, null, { mode: 'real' })).method, 'skipped', 'every account paused → skipped');
    eq((await tun.prodTunnelStatus(pid, { fresh: true })).state, 'paused', 'every account paused → status paused (chip renders nothing)');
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

// ── F. online? — parser, verdict, words, chip ────────────────────────────────
console.log('\n── F. is the tunnel ONLINE — parser, verdict, words, the chip ──');
{
  const L = (x) => x.join('\n');
  const c1 = tun.tunnelConnectionsFromLog(L([
    'INF Registered tunnel connection connIndex=0 location=ams01',
    'INF Registered tunnel connection connIndex=1 location=ams01',
    'INF Unregistered tunnel connection connIndex=1',
  ]));
  ok(c1.connections === 1 && c1.locations.join() === 'ams01', 'register/unregister replays to 1 live connection');
  const c2 = tun.tunnelConnectionsFromLog(L([
    'INF Registered tunnel connection connIndex=0 location=ams01',
    'ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret"',
  ]));
  ok(c2.connections === 0 && /Invalid tunnel secret/.test(c2.lastError), 'an auth error clears connections and is kept as the reason');
  eq(tun.tunnelConnectionsFromLog('').connections, 0, 'an empty log is 0 connections');

  const fp = tun.tokenFingerprint(TOKEN);
  const mine = { labels: { 'zeehive.tunnel': 'managed', 'zeehive.tunnel_fp': fp } };
  eq(tun.tunnelVerdict({ token: null, paused: false }).state, 'not-configured', 'no token → not-configured');
  eq(tun.tunnelVerdict({ token: TOKEN, existing: null, container: 'x' }).state, 'not-started', 'no container → not-started');
  eq(tun.tunnelVerdict({ token: TOKEN, existing: mine, running: false }).state, 'stopped', 'stopped');
  eq(tun.tunnelVerdict({ token: TOKEN, existing: mine, running: true, log: 'INF Registered tunnel connection connIndex=0' }).state,
     'online', 'running + registered → online');
  eq(tun.tunnelVerdict({ token: TOKEN, existing: { labels: {} }, running: true }).state, 'refused', 'foreign → refused');
  ok(tun.tunnelVerdict({ token: T(undefined, 'b2xkLW9sZC1vbGQtb2xkLW9sZC1vbGQtb2xk'), existing: mine, running: true,
     log: 'INF Registered tunnel connection connIndex=0' }).stale_token === true, 'an older token is flagged stale');

  const W = await import('../web/src/tunnelStatus.js');
  eq(W.tunnelStatusWord({ state: 'not-configured' }), null, 'no token → no chip at all');
  eq(W.tunnelStatusWord({ state: 'paused' }), null, 'paused → no chip');
  const won = W.tunnelStatusWord({ state: 'online', connections: 2, locations: ['ams01'] });
  ok(won.chip === 'tunnel: online' && won.action === false, 'online → "tunnel: online", no ↻');
  for (const st of ['not-started', 'connecting', 'stopped', 'unknown']) {
    ok(W.tunnelStatusWord({ state: st }).action === true, `${st} → offers the ↻`);
  }
  ok(W.tunnelStatusWord({ state: 'refused' }).action === false, 'refused → no ↻ (a container we did not start is a human\'s call)');

  const { buildSync } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const require_ = createRequire(import.meta.url);
  const out = 'web/src/.tunnelstatus.test-build.mjs';
  let S;
  try {
    buildSync({ entryPoints: ['web/src/TunnelStatus.jsx'], outfile: out, bundle: true, format: 'esm',
      platform: 'browser', jsx: 'automatic', external: ['react', 'react-dom'],
      define: { 'import.meta.env.BASE_URL': '"/"' } });
    S = await import('../' + out);
  } finally { rmSync(join(ROOT, out), { force: true }); }
  const React = require_('react');
  const { renderToStaticMarkup } = require_('react-dom/server');
  const html = (st) => renderToStaticMarkup(React.createElement(S.TunnelStatusChipBody, { status: st, onStart: () => {} }));
  eq(html({ state: 'not-configured' }), '', 'renders nothing without a token');
  ok(/tunnel: online/.test(html({ state: 'online', connections: 1 })) && !/tunnel-start/.test(html({ state: 'online', connections: 1 })),
     'online renders the word and no button');
  ok(/data-testid="tunnel-start"/.test(html({ state: 'not-started', container: 'z' })), 'not-started renders the ↻ button');
  ok(/data-testid="tunnel-start"/.test(html({ state: 'stopped' })) && /tunnel_down/.test(html({ state: 'stopped' })), 'down is loud and offers ↻');

  const app = read('web/src/App.jsx');
  ok(/<TunnelStatusChip projectId=/.test(app), 'the chip sits in the console status line');
  const routes = read('server/src/api/routes.js');
  ok(/router\.get\('\/projects\/:id\/tunnel-status'/.test(routes) && /router\.post\('\/projects\/:id\/tunnel-start'/.test(routes),
     'GET /tunnel-status and POST /tunnel-start are routed');
  ok(/SHIP_MODE === 'simulate' \? 'simulate' : 'real'/.test(routes.slice(routes.indexOf("'/projects/:id/tunnel-start'"))),
     'tunnel-start honours SHIP_MODE=simulate (a nested queenzee plans only)');
}

console.log(fail ? `\n✗ ${fail} failed` : '\n✓ all passed');
process.exit(fail ? 1 : 0);
