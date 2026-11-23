// DEVICE XHIPS — the driver's pure transforms + the DB-backed register/discover paths (035/048).
// The pure parts (deviceConfig, deviceLoop, renderAdbShareScript — the downloadable share-adb setup
// file) run with no DB. The DB part also asserts the stale-host heal leaves a phone row's host alone, and
// the DETECTION half: listProjectDevices (health/holder), the registered-phone default on a bare attach,
// --use by serial, and refusals that name the holder. The register + auto-discover paths run
// the REAL lib/devices.js against this xell's isolated DB (self-namespaced fixtures, cleaned up),
// in PROVISION_MODE=simulate so no docker side effects fire. Skipped when no DATABASE_URL is set.
process.env.PROVISION_MODE = 'simulate';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { deviceConfig, deviceLoop, registerPhysicalDevice, discoverUsbDevices, deviceBootState, listAdbDevices, renderAdbShareScript,
        listProjectDevices, attachDeviceXhip, detachDeviceXhip } =
  await import('../server/src/lib/devices.js');

// ── deviceConfig: the manifest device block → resolved config (pure) ──────────────────────────────
test('deviceConfig: absent block → disabled, emulator defaults', () => {
  const c = deviceConfig({ manifest: {} });
  assert.equal(c.enabled, false);
  assert.equal(c.kind, 'emulator');
  assert.equal(c.auto, false);
  assert.equal(c.adbBase, 5600);
  assert.equal(c.vncBase, 6700);
  assert.equal(c.cxellImage, null);
});

test('deviceConfig: a physical device project with a custom cxell image + ports', () => {
  const c = deviceConfig({ manifest: {
    device: { enabled: true, kind: 'physical', cxell_image: 'zeehive/zee-agent-android', auto: true },
    tiers: { spinoff: { ports: { device: { adb_base: 5800, viewer_base: 6900 } } } },
  } });
  assert.equal(c.enabled, true);
  assert.equal(c.kind, 'physical');
  assert.equal(c.auto, true);
  assert.equal(c.cxellImage, 'zeehive/zee-agent-android');
  assert.equal(c.adbBase, 5800);
  assert.equal(c.vncBase, 6900);
});

test('deviceConfig: an unknown kind falls back to emulator', () => {
  assert.equal(deviceConfig({ manifest: { device: { enabled: true, kind: 'nonsense' } } }).kind, 'emulator');
});

// ── deviceLoop: the build→install→run→observe recipe (pure) ───────────────────────────────────────
test('deviceLoop: every adb command is prefixed and screenshot Reads back', () => {
  const handle = { adb_prefix: 'adb -s host:5600', connect: 'adb connect host:5600',
                   transport: 'emulator', kind: 'emulator', viewer_url: 'http://h:6700' };
  const loop = deviceLoop(handle);
  assert.ok(loop.install.startsWith('adb -s host:5600 install'));
  assert.ok(loop.launch.includes('am start'));
  assert.ok(loop.screenshot.includes('screencap -p'));
  assert.equal(loop.viewer, 'http://h:6700');
  assert.match(loop.note, /throwaway/);   // emulator note
});

test('deviceLoop: a shared physical device is told to clean up after itself', () => {
  const loop = deviceLoop({ adb_prefix: 'adb -H h -P 5037 -s S', connect: 'x', transport: 'usb-shared', kind: 'physical' });
  assert.match(loop.note, /SHARED real device/);
});

// ── renderAdbShareScript: the downloadable setup file bakes in what a cage will dial (pure) ──────
test('renderAdbShareScript: windows .bat carries the port, the scan address, the firewall rule and -a', () => {
  const s = renderAdbShareScript({ os: 'windows', machineKey: 'local', addr: 'host.docker.internal', port: 5037 });
  assert.equal(s.filename, 'zeehive-share-adb-local.bat');
  assert.ok(s.body.startsWith('@echo off\r\n'), 'CRLF batch file');
  assert.match(s.body, /adb -a -P 5037 nodaemon server/);
  assert.match(s.body, /host\.docker\.internal:5037/);           // what the human scans in the wizard
  assert.match(s.body, /netsh advfirewall .*localport=5037/);
  assert.match(s.body, /unauthenticated root/);                   // the security warning rides along
});

test('renderAdbShareScript: linux .sh execs the server on the given port and names the address', () => {
  const s = renderAdbShareScript({ os: 'linux', machineKey: 'nas', addr: '10.1.0.18', port: 5555 });
  assert.equal(s.filename, 'zeehive-share-adb-nas.sh');
  assert.ok(s.body.startsWith('#!/usr/bin/env bash\n'));
  assert.match(s.body, /exec adb -a -P 5555 nodaemon server/);
  assert.match(s.body, /10\.1\.0\.18:5555/);
  assert.doesNotMatch(s.body, /\r/);
});

// ── deviceBootState: inconclusive in simulate (no docker exec) ─────────────────────────────────────
test('deviceBootState: simulate mode is always inconclusive (never traps a device)', async () => {
  assert.equal(await deviceBootState({ docker_ctx: 'default', name: 'x' }), 'unknown');
});

// ── DB-backed: register + auto-discover ───────────────────────────────────────────────────────────
const hasDb = !!process.env.DATABASE_URL;
test('register + discover against the isolated DB', { skip: hasDb ? false : 'no DATABASE_URL' }, async (t) => {
  const { q, one, pool } = await import('../server/src/db/pool.js');
  const tag = randomUUID().slice(0, 8);
  const projId = (await one(`INSERT INTO project (name, repo_root) VALUES ($1,$2) RETURNING id`,
    [`zt-dev-${tag}`, `/tmp/zt-${tag}`])).id;
  const machId = (await one(
    `INSERT INTO machine (key, docker_ctx, can_device, max_xells, enabled)
     VALUES ($1,$2,true,0,true) RETURNING id`, [`zt-dev-${tag}`, `zt-ctx-${tag}`])).id;

  let qzMach = null, qzMade = false;   // the queenzee-host machine the heal test uses (below)
  let xource = null;                   // the xource the detection xells hang off (below)
  t.after(async () => {
    await q(`DELETE FROM container WHERE project_id=$1`, [projId]);
    await q(`DELETE FROM xell WHERE project_id=$1`, [projId]);
    if (xource) await q(`DELETE FROM xource WHERE id=$1`, [xource.id]);
    await q(`DELETE FROM machine WHERE id=$1`, [machId]);
    if (qzMade) await q(`DELETE FROM machine WHERE id=$1`, [qzMach]);
    await q(`DELETE FROM project WHERE id=$1`, [projId]);
    await pool.end();
  });

  // NETWORK device → address-based adb prefix
  const net = await registerPhysicalDevice({ projectId: projId, machineId: machId,
    transport: 'net', adbPort: 5555, host: '10.0.0.9' });
  assert.equal(net.device.transport, 'network');
  assert.equal(net.device.adb_prefix, 'adb -s 10.0.0.9:5555');
  assert.equal(net.device.connect, 'adb connect 10.0.0.9:5555');

  // USB device → server-based adb prefix, serial from conn_ref
  const usb = await registerPhysicalDevice({ projectId: projId, machineId: machId,
    transport: 'usb', serial: 'ABC123' });
  assert.equal(usb.device.transport, 'usb-shared');
  assert.equal(usb.device.serial, 'ABC123');
  assert.equal(usb.device.adb_prefix, `adb -H ${usb.device.adb_host} -P ${usb.device.adb_port} -s ABC123`);
  assert.equal(usb.device.adb_port, 5037);   // the shared adb-server port, not a per-device port

  // a usb device with no serial is refused
  await assert.rejects(() => registerPhysicalDevice({ projectId: projId, machineId: machId, transport: 'usb' }),
    /serial/);

  // THE HOST HEAL MUST LEAVE A PHONE ALONE (android-device-lab-plan D2, second cause): a shared
  // device's host is the address a cage dials (the phone's IP, or the PC running the shared adb
  // server) and is not derivable from the machine. healStaleSiteHostRows re-stamped it to the
  // queenzee host's address every tick — reproduce on a machine whose ctx IS the queenzee's.
  const { healStaleSiteHostRows } = await import('../server/src/queenzee/containers.js');
  qzMach = (await one(`SELECT id FROM machine WHERE docker_ctx='default' LIMIT 1`))?.id;
  if (!qzMach) {
    qzMach = (await one(`INSERT INTO machine (key, docker_ctx, can_device, max_xells, enabled)
                         VALUES ($1,'default',true,0,true) RETURNING id`, [`zt-qz-${tag}`])).id;
    qzMade = true;
  } else {
    await q(`UPDATE machine SET can_device=true WHERE id=$1 AND NOT can_device`, [qzMach]).catch(() => {});
  }
  const phone = await registerPhysicalDevice({ projectId: projId, machineId: qzMach,
    transport: 'net', adbPort: 5555, host: '10.0.0.77', name: `zt-phone-${tag}` });
  await healStaleSiteHostRows();
  const after = await one(`SELECT host FROM container WHERE id=$1`, [phone.device.id]);
  assert.equal(after.host, '10.0.0.77', 'the stale-host heal must not re-stamp a shared device row');

  // DETECTION + the registered-phone DEFAULT (android-device-lab-plan): a project whose manifest never
  // declared a device, but has phones registered, hands a zee a PHONE on a bare attach; --list shows
  // health + holder; --use picks by serial; the refusal names the holder when the named one is taken.
  xource = await one(`INSERT INTO xource (project_id, ref, head_commit) VALUES ($1,'main','deadbeef') RETURNING id`, [projId]);
  const mkXell = async (slug) => (await one(
    `INSERT INTO xell (project_id, xource_id, slug, branch, status, zee_type, head_commit)
       VALUES ($1,$2,$3,'spinoff/t','claimed','worker','abcdef1234567890') RETURNING *`, [projId, xource.id, `zt-${tag}-${slug}`]));
  const xa = await mkXell('a'), xb = await mkXell('b');

  const regs = await listProjectDevices(projId);
  assert.ok(regs.length >= 3, `every registered shared device is listed (${regs.length})`);
  assert.ok(regs.every((d) => d.free && d.in_use_by === null), 'nothing holds them yet');
  assert.ok(regs.every((d) => d.viewer_url === null), 'a phone has no noVNC viewer (its url column is a label)');

  // manifest {} (no device block, no kind) + registered phones → a bare attach links a PHONE
  const got = await attachDeviceXhip(xa.id);
  assert.equal(got.attached, true);
  assert.equal(got.device.kind, 'physical', 'registered phones make physical the default');
  assert.equal((await attachDeviceXhip(xa.id)).already, true, 'attach is idempotent');
  const held = await listProjectDevices(projId);
  assert.equal(held.find((d) => d.id === got.device.id)?.in_use_by, xa.slug, '--list names the holder');

  // --use by serial: the usb phone ABC123, from another xell; then the same serial is refused BY HOLDER
  const picked = await attachDeviceXhip(xb.id, { use: 'ABC123' });
  assert.equal(picked.device.serial, 'ABC123');
  const xc = await mkXell('c');
  await assert.rejects(() => attachDeviceXhip(xc.id, { use: 'ABC123' }), new RegExp(`in use by xell ${xb.slug}`));
  await assert.rejects(() => attachDeviceXhip(xc.id, { use: 'NOPE' }), /no registered device matches 'NOPE'/);

  // detach frees it for the next zee
  assert.equal((await detachDeviceXhip(xb.id)).detached, true);
  assert.equal((await listProjectDevices(projId)).find((d) => d.serial === 'ABC123').free, true, 'detached → free again');

  // auto-discovery in simulate: adb-host returns nothing → nothing registered, honest arrays
  const disc = await discoverUsbDevices(machId, { projectId: projId });
  assert.equal(disc.ok, true);
  assert.deepEqual(disc.registered, []);
  assert.deepEqual(disc.skipped, []);

  // listAdbDevices: simulate short-circuits to an empty listing (no adb/docker side effects)
  const listed = await listAdbDevices(machId, { projectId: projId });
  assert.equal(listed.ok, true);
  assert.equal(listed.source, 'simulate');
  assert.deepEqual(listed.devices, []);

  // decommission a SHARED physical device removes only the registration row — there is no container
  // to stop, so docker is skipped (not a failed/orphaned stop) and the phone is untouched.
  const { decommissionContainer } = await import('../server/src/queenzee/containers.js');
  const dev = await registerPhysicalDevice({ projectId: projId, machineId: machId, transport: 'net', host: '10.0.0.5', adbPort: 5555 });
  const dec = await decommissionContainer(dev.device.id, { force: false });
  assert.equal(dec.ok, true);
  assert.equal(dec.docker?.skipped, true);   // physical device: no container, docker step skipped
  assert.equal(dec.orphaned, false);
  assert.equal(await one(`SELECT id FROM container WHERE id=$1`, [dev.device.id]), null);
});
