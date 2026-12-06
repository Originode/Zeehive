// Device xhips — the driver that ATTACHES a mobile device to a xell so a zee can build apps into
// it. A device is just another container row (role='device'), so the health monitor, decommission
// and reaper already carry it; this module owns only the parts that ARE new: what the container is
// (an Android emulator image, or a link to a physical phone), which host can run it (KVM), and how
// a zee reaches it (adb over TCP).
//
// Two shapes under one role:
//   emulator (per-xell)  : docker-run budtmo/docker-android on a can_device machine, on zee-hive-net,
//                          adb published + a noVNC viewer. owner_xell_id set → the reaper tears it
//                          down with the xell, no extra code.
//   physical (shared)    : a real phone reachable over network adb, pre-registered as a shared device
//                          row on a machine; a xell LINKS it ('uses'), like a shared dev db. Released
//                          (unlinked) at teardown; never removed.
//
// Reachability: the cxell runs on the queenzee's local daemon while a device runs on a (Linux)
// can_device machine — a different daemon — so they MEET OVER TCP on the LAN, exactly as the cxell
// already reaches its app tier ("co-location is unnecessary; they meet over TCP"). The binding hands
// the zee `adb connect <host_ip>:<adb_port>`; the egress firewall is default-allow, so nothing opens.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pool, q, one } from '../db/pool.js';
import { config } from '../config.js';
import { broadcast } from './events.js';
import { logline } from './logbus.js';
import { cleanGitEnv } from './git.js';
import { computePorts } from './provision.js';
import { namingFor } from './manifest.js';
import { deviceCapableMachine, machineForCtx, queenzeeHostCtx } from './machines.js';
import { adbServerDevices } from './adb-protocol.js';

const MODE = process.env.PROVISION_MODE === 'real' ? 'real' : 'simulate';

// The Android emulator image. budtmo/docker-android boots an AVD and exposes adb (5555) + a noVNC
// web viewer (6080); the tag names the API level. Overridable per-project (manifest device.image)
// and per-install (env), because the "right" Android version is a project's call, not ours.
const DEFAULT_EMULATOR_IMAGE = process.env.DEVICE_EMULATOR_IMAGE || 'budtmo/docker-android:emulator_14';
const ADB_INTERNAL = 5555;   // the port adb listens on inside the emulator image
const VNC_INTERNAL = 6080;   // the noVNC web viewer inside the emulator image
const ADB_SERVER_PORT = Number(process.env.ADB_SERVER_PORT) || 5037;   // the shared adb server (usb host)
// The container that shares a machine's USB-attached phones over TCP (see provisionAdbHost). sorccu/adb
// is the long-standing tiny "adb server over the network" image; override for a pinned/own build.
const ADB_HOST_IMAGE = process.env.ADB_HOST_IMAGE || 'sorccu/adb';

// The project's device declaration (manifest `device:` block). enabled is the gate; everything else
// has a sane default so a project can opt in with a single `device: { enabled: true }`.
export function deviceConfig(project) {
  const d = project?.manifest?.device || {};
  const ports = project?.manifest?.tiers?.spinoff?.ports?.device || {};
  return {
    enabled: !!d.enabled,
    kind: d.kind === 'physical' ? 'physical' : 'emulator',
    // Did the manifest actually CHOOSE a kind? When it did not, attach may pick a phone over an
    // emulator because the project has phones registered (attachDeviceXhip) — a declared kind wins.
    kindExplicit: d.kind === 'physical' || d.kind === 'emulator',
    image: d.image || DEFAULT_EMULATOR_IMAGE,
    // The cxell image this project's zee runs in. A device project that BUILDS apps sets this to the
    // Android SDK variant (docker/zeehive/Dockerfile.zee-agent-android → zeehive/zee-agent-android) so
    // the zee has JDK+SDK for `./gradlew`; null → the slim base. Read by spawnCxell.
    cxellImage: d.cxell_image || null,
    // auto=true attaches a device at DISPATCH; default false keeps it lazy/on-demand (`zee device`) —
    // an emulator is heavy (~GB RAM + a CPU), so we never boot one for a xell that may not test on it.
    auto: !!d.auto,
    adbBase: Number(ports.adb_base) || 5600,
    vncBase: Number(ports.viewer_base) || 6700,
    emulatorDevice: d.emulator_device || process.env.DEVICE_EMULATOR_NAME || 'Samsung Galaxy S10',
  };
}

// The device already attached to this xell, if any (the resolved handle a zee/binding reads).
export async function deviceForXell(xellId) {
  const c = await one(
    `SELECT c.*, c.host AS host_addr FROM xell_uses_container uc
       JOIN container c ON c.id = uc.container_id
      WHERE uc.xell_id = $1 AND c.role = 'device' LIMIT 1`, [xellId]);
  if (!c) return null;
  return deviceHandle(c);
}

// The shape both the binding and the `zee device` verb hand back: how to REACH the device + the exact
// build→install→run→observe loop, so a zee never has to guess the commands. Three transports, one
// contract — `adbPrefix` is the ready-made `adb …` command prefix for every later call:
//   emulator / network-adb : the device speaks adb over its OWN tcp addr → `adb connect host:port`,
//                            then `adb -s host:port …`.
//   usb-shared             : the device is USB-plugged into a MACHINE whose adb SERVER is shared over
//                            tcp (host:5037) — no `adb connect`; talk to that server and target the
//                            device by its real serial → `adb -H host -P 5037 -s <serial> …`.
// The usb case is encoded on the row as conn_ref='usb:<serial>' with host_port = the shared adb
// server port; everything else is address-based.
function deviceHandle(c) {
  const host = c.host_addr || c.host || 'localhost';
  const usbSerial = typeof c.conn_ref === 'string' && c.conn_ref.startsWith('usb:')
    ? c.conn_ref.slice(4) : null;
  const transport = usbSerial ? 'usb-shared' : (c.isolation === 'per-xell' ? 'emulator' : 'network');
  const adbPrefix = usbSerial
    ? `adb -H ${host} -P ${c.host_port} -s ${usbSerial}`
    : `adb -s ${host}:${c.host_port}`;
  const connect = usbSerial
    ? `adb -H ${host} -P ${c.host_port} devices   # USB-shared: ${usbSerial} should be listed (no 'adb connect' needed)`
    : `adb connect ${host}:${c.host_port}`;
  return {
    id: c.id,
    role: 'device',
    name: c.name,
    kind: c.isolation === 'per-xell' ? 'emulator' : 'physical',
    transport,
    platform: 'android',
    health: c.health,
    adb_host: host,
    adb_port: c.host_port,
    serial: usbSerial || `${host}:${c.host_port}`,   // the `-s` target
    connect,                                          // run this first
    adb_prefix: adbPrefix,                            // then every command is `${adb_prefix} …`
    viewer_url: c.isolation === 'per-xell' ? (c.url || null) : null,   // noVNC web screen (emulator only; a shared row's url is its label)
    image: c.image_tag || null,
    docker_ctx: c.docker_ctx || null,
  };
}

// The human-facing "how a zee drives this device" block — spelled out because a zee guessing adb
// invocations wastes its turn. Mirrors the `build`/`db` sections of the xell binding.
export function deviceLoop(handle, { buildApkHint = './gradlew assembleDebug' } = {}) {
  const p = handle.adb_prefix;
  return {
    how: 'This is YOUR Android device — build your app, install it, launch it, and VERIFY it visually. '
       + `It is reachable over adb (already firewall-allowed) as a ${handle.transport} device. Run the `
       + 'connect line once, then every command is the adb_prefix below.',
    connect: handle.connect,
    adb_prefix: p,
    build_apk: buildApkHint,
    install: `${p} install -r <path-to>.apk`,
    launch: `${p} shell am start -n <package>/.MainActivity`,
    logcat: `${p} logcat -d`,
    screenshot: `${p} exec-out screencap -p > /tmp/shot.png   # then Read /tmp/shot.png to SEE your app`,
    viewer: handle.viewer_url,
    note: 'VERIFY WITH YOUR EYES: after launching, capture a screenshot and Read it — a build that '
        + 'installs is not a build that works. Use logcat to read crashes/stack traces.'
        + (handle.kind === 'emulator' ? ' The device is throwaway (torn down with this xell), so install/uninstall freely.'
           : ' This is a SHARED real device — clean up after yourself (uninstall your app when done).'),
  };
}

// WHERE an emulator can run: the first can_device machine (a machine-wide capability). Refused with the
// FIX when none exists, so "no device host" is an actionable message, not a crash-looping container.
async function pickDeviceHost(preferCtx = null) {
  if (preferCtx) {
    const m = await machineForCtx(preferCtx);
    if (m?.can_device && m.enabled) return m;
  }
  const m = await deviceCapableMachine();
  if (!m) {
    throw new Error('no can_device machine — an Android emulator needs a Linux host with /dev/kvm. '
      + 'Mark a machine can_device in the console (container matrix → machine knobs), or tether a '
      + 'physical device to one and register it.');
  }
  return m;
}

// ── LIST what a zee could attach: every device registered for the project ─────────────────────
// The DETECTION half of `zee device` (`--list`, and the `device.available` block of the claim
// binding): the shared phones registered for this project — name, serial, transport, the live
// health the sweep measured (up = the adb server lists it ready), and which live xell holds it.
// Ready-and-free first. A zee reads this BEFORE attaching, so it never reaches for an emulator on a
// project whose phones are sitting right there.
export async function listProjectDevices(projectId) {
  const rows = await q(
    `SELECT c.*, c.host AS host_addr,
            (SELECT x.slug FROM xell_uses_container uc JOIN xell x ON x.id = uc.xell_id
              WHERE uc.container_id = c.id AND x.status <> 'retired' LIMIT 1) AS in_use_by
       FROM container c
      WHERE c.project_id = $1 AND c.role = 'device' AND c.isolation = 'shared'
      ORDER BY (c.health = 'up') DESC, c.created_at`, [projectId]);
  return rows.map((c) => ({ ...deviceHandle(c), label: c.url || null, in_use_by: c.in_use_by || null,
                            free: !c.in_use_by, ready: c.health === 'up' }));
}

// ── ATTACH (the lazy entry — dispatch-auto, the `zee device` verb, or a human action) ──────────
// Idempotent: a xell that already has a device gets its existing handle back. Otherwise stand up (or
// link) one and return the handle. The KIND: an explicit `kind`, else `use` (naming a registered
// phone IS asking for a phone), else the manifest's declared kind, else — when the project has phones
// REGISTERED — a phone, else the emulator default. That last rule is what lets a human plug a phone in
// and register it in the console without also editing the project's zeehive.yml.
export async function attachDeviceXhip(xellId, { kind = null, use = null } = {}) {
  const existing = await deviceForXell(xellId);
  if (existing) return { ok: true, attached: false, already: true, device: existing };

  const xell = await one(`SELECT * FROM xell WHERE id=$1`, [xellId]);
  if (!xell) throw new Error('xell not found');
  if (['retired', 'tearing-down'].includes(xell.status)) {
    throw new Error(`${xell.slug} is ${xell.status} — cannot attach a device to a torn-down xell`);
  }
  const project = await one(`SELECT * FROM project WHERE id=$1`, [xell.project_id]);
  const cfg = deviceConfig(project);
  const hasRegistered = !!(await one(
    `SELECT 1 FROM container WHERE project_id=$1 AND role='device' AND isolation='shared' LIMIT 1`, [xell.project_id]));
  const want = kind || (use ? 'physical' : (cfg.kindExplicit ? cfg.kind : (hasRegistered ? 'physical' : cfg.kind)));
  return want === 'physical'
    ? linkPhysicalDevice(xell, project, { use })
    : runEmulatorDevice(xell, project, cfg);
}

// EMULATOR — a per-xell Android emulator container, docker-run like the isolated per-xell db.
async function runEmulatorDevice(xell, project, cfg) {
  // Where its app tier runs — try to co-locate the emulator there when that host is also can_device,
  // else the best can_device host. Either way they meet over TCP, so cross-host is fine.
  const appCtx = (await one(
    `SELECT docker_ctx FROM container WHERE owner_xell_id=$1 AND role='server' AND docker_ctx IS NOT NULL LIMIT 1`,
    [xell.id]))?.docker_ctx || null;
  const machine = await pickDeviceHost(appCtx);
  const ctx = machine.docker_ctx;
  const host = machine.host_ip || project.dev_host_ip || config.devHostIp || null;
  const { slot } = computePorts(xell.slug, project);
  const adbPort = cfg.adbBase + slot;
  const vncPort = cfg.vncBase + slot;
  const nm = namingFor(project, 'device', xell.slug);
  const name = nm.container;
  const image = cfg.image;

  if (MODE === 'real') {
    // --privileged: budtmo/docker-android needs /dev/kvm for hardware accel; privileged is the image's
    // documented run mode. On zee-hive-net so a same-daemon cxell can also resolve it by name; the
    // published host ports are the universal path (the cxell reaches it at host:adbPort over the LAN).
    const run = spawnSync('docker',
      ['--context', ctx, 'run', '-d', '--name', name, '--restart', 'unless-stopped', '--privileged',
       '--network', 'zee-hive-net',
       '-p', `${adbPort}:${ADB_INTERNAL}`, '-p', `${vncPort}:${VNC_INTERNAL}`,
       '-e', `EMULATOR_DEVICE=${cfg.emulatorDevice}`, '-e', 'WEB_VNC=true',
       '--label', `zeehive.project=${project.name}`, '--label', 'zeehive.role=device',
       '--label', `zeehive.slug=${xell.slug}`, image],
      { encoding: 'utf8', timeout: 180000, windowsHide: true, env: cleanGitEnv() });
    if (run.status !== 0) {
      throw new Error(`emulator container ${name} failed to start on ${machine.key}: ${(run.stderr || '').slice(-300)}`);
    }
  }

  const url = host ? `http://${host}:${vncPort}` : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [c] } = await client.query(
      `INSERT INTO container (project_id, role, tier, isolation, name, image_tag, docker_ctx, network,
                              host, host_port, internal_port, url, owner_xell_id, health)
       VALUES ($1,'device','spinoff','per-xell',$2,$3,$4,'zee-hive-net',$5,$6,$7,$8,$9,$10) RETURNING *`,
      [xell.project_id, name, image, ctx, host, adbPort, ADB_INTERNAL, url, xell.id,
       MODE === 'real' ? 'up' : 'unknown']);
    await client.query(
      `INSERT INTO xell_uses_container (xell_id, container_id, relation) VALUES ($1,$2,'owns')`,
      [xell.id, c.id]);
    await client.query('COMMIT');
    broadcast('container', c);
    logline('device', `attached EMULATOR ${name} to ${xell.slug} on ${machine.key} — adb ${host || 'localhost'}:${adbPort}${url ? `, viewer ${url}` : ''}`);
    return { ok: true, attached: true, device: deviceHandle({ ...c, host_addr: host }), machine: machine.key };
  } catch (err) {
    await client.query('ROLLBACK');
    if (MODE === 'real') {
      spawnSync('docker', ['--context', ctx, 'rm', '-f', name],
        { encoding: 'utf8', timeout: 30000, windowsHide: true });   // the row that owned it is gone
    }
    throw err;
  } finally {
    client.release();
  }
}

// PHYSICAL — link a pre-registered shared device that is not already in use by another live xell.
// `use` names ONE device (its serial, its host:port, or its row name); without it the first FREE one
// is taken, ready (health up) ones first. The refusal says which of the three it was — nothing
// registered, all in use, or the named one missing/held — because the human's fix differs for each.
async function linkPhysicalDevice(xell, project, { use = null } = {}) {
  const match = `($2::text IS NULL OR c.name = $2 OR c.conn_ref = 'usb:' || $2 OR (c.host || ':' || c.host_port::text) = $2)`;
  const free = await one(
    `SELECT c.*, c.host AS host_addr FROM container c
      WHERE c.project_id=$1 AND c.role='device' AND c.isolation='shared' AND ${match}
        AND NOT EXISTS (
          SELECT 1 FROM xell_uses_container uc JOIN xell x ON x.id = uc.xell_id
           WHERE uc.container_id = c.id AND x.status <> 'retired')
      ORDER BY (c.health = 'up') DESC, c.created_at LIMIT 1`, [xell.project_id, use]);
  if (!free) {
    const all = await listProjectDevices(xell.project_id);
    if (!all.length) {
      throw new Error(`no physical device is registered for ${project.name} — a human registers one in the `
        + 'console (Machines → 📱 devices → ＋ phone) first.');
    }
    if (use) {
      const named = all.find((d) => d.name === use || d.serial === use);
      throw new Error(named
        ? `device ${use} is in use by xell ${named.in_use_by} — pick another (zee device --list) or wait for it`
        : `no registered device matches '${use}' — zee device --list shows the serials/names you can --use`);
    }
    throw new Error(`every registered device for ${project.name} is in use (`
      + all.map((d) => `${d.serial} by ${d.in_use_by}`).join(', ') + ') — zee device --list to watch for one to free up');
  }
  await q(`INSERT INTO xell_uses_container (xell_id, container_id, relation) VALUES ($1,$2,'uses')
           ON CONFLICT DO NOTHING`, [xell.id, free.id]);
  broadcast('container', free);
  logline('device', `linked PHYSICAL device ${free.name} to ${xell.slug} — adb ${free.host_addr}:${free.host_port} (health ${free.health})`);
  const health_note = free.health === 'up' ? null
    : `this device's last measured health is '${free.health}' — the adb server may not list it ready. Run the connect line and check \`adb devices\` before you install.`;
  return { ok: true, attached: true, device: deviceHandle(free), physical: true, ...(health_note ? { health_note } : {}) };
}

// ── DETACH (on-demand release; teardown is handled by the reaper for free) ─────────────────────
// A per-xell emulator is stop/rm'd + its row dropped (like decommissionContainer). A linked physical
// device is only UNLINKED — never removed. The reaper already does both at xell teardown; this is the
// explicit mid-life "give the device back" for a zee that finished on-device testing.
export async function detachDeviceXhip(xellId) {
  const c = await one(
    `SELECT c.* FROM xell_uses_container uc JOIN container c ON c.id = uc.container_id
      WHERE uc.xell_id=$1 AND c.role='device' LIMIT 1`, [xellId]);
  if (!c) return { ok: true, detached: false, note: 'no device attached' };

  if (c.isolation === 'per-xell') {
    if (MODE === 'real' && c.docker_ctx) {
      spawnSync('docker', ['--context', c.docker_ctx, 'rm', '-f', c.name],
        { encoding: 'utf8', timeout: 60000, windowsHide: true });
    }
    await q(`DELETE FROM container WHERE id=$1`, [c.id]);   // cascades the junction
    broadcast('container', { id: c.id, project_id: c.project_id, deleted: true });
    logline('device', `detached + removed emulator ${c.name} from xell ${xellId}`);
    return { ok: true, detached: true, removed: true, name: c.name };
  }
  await q(`DELETE FROM xell_uses_container WHERE xell_id=$1 AND container_id=$2`, [xellId, c.id]);
  broadcast('container', c);
  logline('device', `unlinked physical device ${c.name} from xell ${xellId} (device untouched)`);
  return { ok: true, detached: true, removed: false, name: c.name };
}

// ── REGISTER a physical device (human/API action) ──────────────────────────────────────────────
// Model a real phone as a shared device row on a can_device machine. DATA about hardware that exists —
// no container is run for it; a zee LINKS it via attach(kind:'physical'). Two transports:
//   transport='net' (default) : the phone speaks adb over its own tcp addr (`adb tcpip`); adbPort is
//                               that port, host is the phone's reachable IP (defaults to the machine's).
//   transport='usb'           : the phone is USB-plugged into the machine, shared through that
//                               machine's adb SERVER (see provisionAdbHost). adbPort is the SERVER port
//                               (5037), and `serial` is the phone's adb serial — stored as conn_ref
//                               'usb:<serial>' so the handle targets `-H host -P 5037 -s <serial>`.
export async function registerPhysicalDevice({ projectId, machineId, adbPort = null, serial = null,
                                               transport = 'net', name = null, label = null, host = null }) {
  const project = await one(`SELECT * FROM project WHERE id=$1`, [projectId]);
  if (!project) throw new Error('project not found');
  const m = await one(`SELECT * FROM machine WHERE id=$1`, [machineId]);
  if (!m) throw new Error('machine not found');
  if (!m.can_device) throw new Error(`machine ${m.key} is not can_device — mark it so before registering a device on it`);
  const usb = transport === 'usb';
  if (usb && !serial) throw new Error('a usb device needs its adb `serial` (from `adb devices` on the shared host)');
  const port = Number(adbPort) || (usb ? ADB_SERVER_PORT : 0);
  if (!Number.isInteger(port) || port <= 0) throw new Error('adbPort must be a positive integer (net: the phone\'s tcpip port; usb: the shared adb server port)');
  const hostAddr = host || m.host_ip || project.dev_host_ip || config.devHostIp || null;
  const suffix = usb ? String(serial).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) : String(port);
  const cname = name || `${namingFor(project, 'device', 'phys').container.replace(/_phys$/, '')}_${m.key.replace(/-/g, '_')}_${suffix}`;
  const row = await one(
    `INSERT INTO container (project_id, role, tier, isolation, name, docker_ctx, network, host,
                            host_port, internal_port, url, conn_ref, health)
     VALUES ($1,'device','dev','shared',$2,$3,NULL,$4,$5,$6,$7,$8,'unknown')
     ON CONFLICT (project_id, name) DO UPDATE
       SET docker_ctx=EXCLUDED.docker_ctx, host=EXCLUDED.host, host_port=EXCLUDED.host_port,
           conn_ref=EXCLUDED.conn_ref
     RETURNING *`,
    [projectId, cname, m.docker_ctx, hostAddr, port, ADB_INTERNAL, label || null,
     usb ? `usb:${serial}` : null]);
  broadcast('container', row);
  logline('device', `registered ${usb ? 'USB' : 'NETWORK'} device ${cname} on ${m.key} — `
    + (usb ? `adb -H ${hostAddr} -P ${port} -s ${serial}` : `adb connect ${hostAddr}:${port}`));
  return { ok: true, device: deviceHandle({ ...row, host_addr: hostAddr }) };
}

// ── BOOT READINESS (item #2) ────────────────────────────────────────────────────────────────────
// A docker-'running' emulator is not the same as a BOOTED, installable Android device: the AVD inside
// takes ~30–60s to finish booting. This probes the real thing — `adb shell getprop sys.boot_completed`
// INSIDE the emulator container (budtmo/docker-android ships adb + the emulator on one host, so we
// exec locally rather than reach in over TCP). The container health monitor calls this for a running
// per-xell emulator to decide 'up' (booted) vs 'booting' (running, not yet installable).
//   'booted'  → boot_completed=1: the device will accept `adb install`.
//   'booting' → the container runs but the OS is not up yet.
//   'unknown' → we could NOT tell (simulate, no ctx, or the exec failed) — the caller MUST NOT trap a
//               device in 'booting' on an inconclusive probe; treat unknown as "trust docker running".
export async function deviceBootState(container) {
  if (MODE !== 'real' || !container?.docker_ctx || !container?.name) return 'unknown';
  const r = spawnSync('docker',
    ['--context', container.docker_ctx, 'exec', container.name, 'adb', 'shell', 'getprop', 'sys.boot_completed'],
    { encoding: 'utf8', timeout: 12000, windowsHide: true });
  if (r.status !== 0) return 'unknown';
  return (r.stdout || '').trim() === '1' ? 'booted' : 'booting';
}

// ── SHARING USB DEVICES: the adb-host container ─────────────────────────────────────────────────
// A phone plugged into a machine over USB is visible ONLY to that machine's local adb server. To
// SHARE it with cxells (which run on the queenzee's daemon, and with other machines), we run ONE
// small container ON that machine that (a) owns the USB bus (`/dev/bus/usb` + privileged) and (b)
// re-exports the adb server over TCP (`adb -a … server` on 5037, published). Then any client reaches
// EVERY plugged phone with `adb -H <machine> -P 5037 -s <serial>` — hot-plug included, no per-device
// setup. This containerizes the "usb host" so the queenzee manages it like any other xhip.
//
// SECURITY: an adb server on 0.0.0.0:5037 has NO auth — anyone who reaches it controls every attached
// device (install/shell/root). It MUST be firewalled to the trusted LAN. That is an operator setting
// on the machine, not something this code can enforce; provisionAdbHost logs the warning.
export async function provisionAdbHost(machineId, { image = ADB_HOST_IMAGE, port = ADB_SERVER_PORT } = {}) {
  const m = await one(`SELECT * FROM machine WHERE id=$1`, [machineId]);
  if (!m) throw new Error('machine not found');
  if (!m.can_device) throw new Error(`machine ${m.key} is not can_device — mark it so first`);
  const name = `zeehive_adbhost_${m.key.replace(/-/g, '_')}`;
  if (MODE === 'real') {
    // --privileged + the raw USB bus so adb inside sees the phones; --net=host is simplest for adb's
    // server on this port (it also serves mdns). unless-stopped so it survives a machine reboot.
    const run = spawnSync('docker',
      ['--context', m.docker_ctx, 'run', '-d', '--name', name, '--restart', 'unless-stopped',
       '--privileged', '-v', '/dev/bus/usb:/dev/bus/usb', '-p', `${port}:${port}`,
       '--label', 'zeehive.role=adb-host', '--label', `zeehive.machine=${m.key}`,
       '-e', `ADB_SERVER_PORT=${port}`, image],
      { encoding: 'utf8', timeout: 120000, windowsHide: true, env: cleanGitEnv() });
    if (run.status !== 0 && !/already in use/i.test(run.stderr || '')) {
      throw new Error(`adb-host container ${name} failed on ${m.key}: ${(run.stderr || '').slice(-300)}`);
    }
  }
  logline('device', `adb-host up on ${m.key}: ${name} sharing USB devices at ${m.host_ip || '<machine>'}:${port} `
    + '— FIREWALL this port to the trusted LAN (an open adb server is unauthenticated root on every attached phone)');
  return { ok: true, name, machine: m.key, adb_server: `${m.host_ip || m.docker_ctx}:${port}`,
           list: `adb -H ${m.host_ip || '<machine>'} -P ${port} devices` };
}

// Enumerate the phones plugged into a machine's shared adb host — `adb devices` inside the adb-host
// container. Returns [{ serial, state }]. What a human/dashboard calls before registering, and what
// discovery would auto-register from. Empty (or an error) when no adb-host runs there.
export async function listUsbDevices(machineId) {
  const m = await one(`SELECT * FROM machine WHERE id=$1`, [machineId]);
  if (!m) throw new Error('machine not found');
  if (MODE !== 'real') return { ok: true, machine: m.key, devices: [], note: 'simulate mode' };
  const name = `zeehive_adbhost_${m.key.replace(/-/g, '_')}`;
  const r = spawnSync('docker', ['--context', m.docker_ctx, 'exec', name, 'adb', 'devices'],
    { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) {
    return { ok: false, machine: m.key, devices: [],
      error: `could not reach the adb-host on ${m.key} (${(r.stderr || 'no adb-host container?').slice(-160)}) — provision one first` };
  }
  const devices = (r.stdout || '').split('\n').slice(1)   // drop the "List of devices attached" header
    .map((l) => l.trim()).filter(Boolean)
    .map((l) => { const [serial, state] = l.split(/\s+/); return { serial, state: state || 'unknown' }; });
  return { ok: true, machine: m.key, devices };
}

// Tag each listed serial net|usb by shape and mark it `registered` when a shared device row already
// covers it for projectId — a direct net row by host:port, a shared-server row by conn_ref — so the UI
// shows Register only for the ones not yet added.
async function annotateRegistered(parsed, projectId) {
  const existing = projectId
    ? await q(`SELECT host AS host, host_port, conn_ref FROM container
                WHERE project_id=$1 AND role='device' AND isolation='shared'`, [projectId])
    : [];
  return parsed.map((d) => {
    const kind = d.serial.includes(':') ? 'net' : 'usb';
    const [host, port] = kind === 'net' ? d.serial.split(':') : [null, null];
    const registered = existing.some((e) => e.conn_ref === `usb:${d.serial}`
      || (kind === 'net' && e.conn_ref == null && e.host === host && String(e.host_port) === String(port)));
    return { ...d, kind, registered };
  });
}

// List the adb devices a MACHINE can see, tagged and annotated for the dashboard's "list adb devices"
// action (a Register button per device). Two sources, tried in order:
//   1. the machine's shared adb-host container (USB-plugged phones) — `docker exec … adb devices`;
//   2. if none runs, the queenzee host's OWN adb server — where a `adb connect <ip:port>` network
//      device lives (e.g. a wifi-adb phone).
// Each entry is tagged net|usb by its serial shape (a `host:port` serial is a network device; a bare
// serial is USB) and marked `registered` when a shared device row already covers it for `projectId`,
// so the UI shows Register only for the ones not yet added.
export async function listAdbDevices(machineId, { projectId = null, server = null } = {}) {
  const m = await one(`SELECT * FROM machine WHERE id=$1`, [machineId]);
  if (!m) throw new Error('machine not found');

  // A NAMED adb server (`server` = "host:port") — the wizard's "scan" for a phone shared through an
  // adb server the operator runs themselves (their PC's `adb -a nodaemon server`, or an adb-host).
  // Spoken over TCP in the adb protocol: no `adb` binary and no docker involved, and it works in
  // every mode because it touches nothing — it is a read of a server the operator pointed us at.
  if (server) {
    const [sh, sp] = String(server).split(':');
    const sport = Number(sp);
    if (!sh || !Number.isInteger(sport) || sport <= 0) throw new Error('server must be host:port (e.g. host.docker.internal:5037)');
    let parsed;
    try { parsed = await adbServerDevices(sh, sport); }
    catch (e) {
      return { ok: false, machine: m.key, source: 'adb-server', server, devices: [],
        error: `${e.message} — is the shared adb server running there (adb -a -P ${sport} nodaemon server), and is ${sport} open in that machine's firewall?` };
    }
    const devices = await annotateRegistered(parsed, projectId);
    return { ok: true, machine: m.key, source: 'adb-server', server, devices,
      note: `read from the adb server at ${server} — the address a cage will use is the one you typed.` };
  }
  if (MODE !== 'real') return { ok: true, machine: m.key, source: 'simulate', devices: [] };

  const containerName = `zeehive_adbhost_${m.key.replace(/-/g, '_')}`;
  let source = 'adb-host';
  let r = spawnSync('docker', ['--context', m.docker_ctx, 'exec', containerName, 'adb', 'devices'],
    { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) {
    // No adb-host container — read the queenzee host's own adb server, which is where a network
    // `adb connect`ed phone shows up. A network address is globally routable, so a device seen here
    // is still valid to register against this machine; a USB serial would be host-specific.
    source = 'host-adb';
    r = spawnSync('adb', ['devices'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    if (r.status !== 0) {
      return { ok: false, machine: m.key, devices: [],
        error: `no adb-host container on ${m.key}, and \`adb devices\` is unavailable on the queenzee host `
             + `(${(r.stderr || r.error?.message || 'adb not found').toString().slice(-160)}). Provision an `
             + `adb-host for USB phones, or install adb and \`adb connect <ip:port>\` a network phone on the host first.` };
    }
  }
  const parsed = (r.stdout || '').split('\n').slice(1)   // drop the "List of devices attached" header
    .map((l) => l.trim()).filter(Boolean)
    .map((l) => { const [serial, state] = l.split(/\s+/); return { serial, state: state || 'unknown' }; });

  const devices = await annotateRegistered(parsed, projectId);
  // WHERE this ran matters, and an empty list is usually a location mismatch, not a fault: `adb
  // devices` here reads the adb server ON THE SERVER'S HOST (source='host-adb') or inside the machine's
  // adb-host container ('adb-host') — NOT the operator's laptop. A phone plugged into a Windows/Mac
  // workstation is on THAT box's adb server; Windows does not share USB into WSL/Docker (needs
  // usbipd-win), and a remote/prod server is a different machine on a different network. So say so, and
  // point at the path that always works for a network phone: register it by its ip:port directly.
  const note = source === 'adb-host'
    ? `read from the shared adb-host container on ${m.key}.`
    : `read from the adb server on the SERVER host (no adb-host container on ${m.key}). A phone plugged `
      + `into your workstation is on ITS adb server, not this one — Windows/Mac don't share USB into `
      + `WSL/Docker/a remote server. For a network (wifi/tcp) phone, skip this and register its ip:port `
      + `with "＋ net device"; for USB on a can_device host, provision the adb-host there first.`;
  return { ok: true, machine: m.key, source, devices, note };
}

// ── USB AUTO-DISCOVERY (item #3) ────────────────────────────────────────────────────────────────
// Enumerate a machine's USB-plugged phones (listUsbDevices) and REGISTER every ready one as a shared
// USB device row for `project`, so a human doesn't hand-type each serial. Idempotent: registerPhysical
// upserts on (project, name) and the name is derived from the serial, so re-running just refreshes.
// Only serials in adb state 'device' are registered — an 'unauthorized'/'offline' phone isn't usable
// yet (accept the RSA prompt on the handset first), so we report it as skipped instead of registering
// a dead row. Returns what it found, what it added, and what it skipped and why.
export async function discoverUsbDevices(machineId, { projectId }) {
  if (!projectId) throw new Error('projectId required to auto-register discovered devices');
  const listed = await listUsbDevices(machineId);
  if (!listed.ok) return { ...listed, registered: [], skipped: [] };
  const registered = [];
  const skipped = [];
  for (const d of listed.devices) {
    if (d.state !== 'device') { skipped.push({ ...d, reason: `adb state '${d.state}' (not ready — authorize it on the handset)` }); continue; }
    try {
      const r = await registerPhysicalDevice({ projectId, machineId, transport: 'usb', serial: d.serial });
      registered.push({ serial: d.serial, name: r.device?.name || null });
    } catch (err) {
      skipped.push({ ...d, reason: err.message });
    }
  }
  logline('device', `USB discovery on ${listed.machine}: ${registered.length} registered, ${skipped.length} skipped `
    + `(of ${listed.devices.length} attached)`);
  return { ok: true, machine: listed.machine, devices: listed.devices, registered, skipped };
}

// ── THE SETUP SCRIPT a human downloads to SHARE their PC's phones with the fleet ────────────────
// The "via shared adb server" shape (docs/android-device-lab-decision-record.md DR-1) needs ONE adb
// server, on the machine the phone is plugged into, listening on all interfaces so cages can reach it.
// Setting that up by hand is four commands in the right order plus a firewall rule, and the wizard
// hands it over as a file instead: everything a cage will later dial is baked in (the port, and the
// ADDRESS the cages use — host.docker.internal when the machine IS the queenzee host, else its IP).
// Pure: renders text from values. The route resolves the machine and sets the download headers.
export function renderAdbShareScript({ os, machineKey, addr, port = ADB_SERVER_PORT, consolePath = 'Machines → 📱 devices → ＋ phone → via shared adb server' }) {
  const scan = `${addr}:${port}`;
  if (os === 'windows') {
    return { filename: `zeehive-share-adb-${machineKey}.bat`, contentType: 'application/x-bat', body: [
      '@echo off',
      `REM ZEEHIVE - share this PC's Android devices with the fleet (machine "${machineKey}").`,
      'REM It: checks adb is installed, opens TCP ' + port + ' in Windows Firewall (first run needs Administrator),',
      'REM restarts the adb server listening on ALL interfaces, and keeps it running in THIS window.',
      'REM SECURITY: an adb server reachable over the network is unauthenticated root on every attached',
      'REM phone. Keep this PC on the trusted LAN and close the window when you are done.',
      'where adb >nul 2>nul || (',
      '  echo adb was not found on PATH. Install Android platform-tools and add it to PATH:',
      '  echo   https://developer.android.com/tools/releases/platform-tools',
      '  pause & exit /b 1',
      ')',
      `netsh advfirewall firewall show rule name="ZEEHIVE adb share" >nul 2>nul || netsh advfirewall firewall add rule name="ZEEHIVE adb share" dir=in action=allow protocol=TCP localport=${port} >nul 2>nul || echo (firewall rule NOT added - run this file once as Administrator)`,
      'adb kill-server >nul 2>nul',
      'echo.',
      'echo 1. Plug your phone in over USB (Developer options - USB debugging ON).',
      'echo 2. On the phone, accept "Allow USB debugging?" ONCE and TICK "Always allow from this computer" -',
      'echo    without the tick Android asks again on EVERY reconnect. Then in Developer options turn ON',
      'echo    "Disable adb authorization timeout" (Android 11+ silently forgets this PC after 7 idle days).',
      `echo 3. In the ZEEHIVE console: ${consolePath}, scan  ${scan}  and register the phone.`,
      'echo    (Optional, to go wireless afterwards: in ANOTHER window run  adb tcpip 5555  then',
      'echo     adb connect PHONE-IP:5555  - the phone then stays attached without the cable.)',
      'echo.',
      `echo Shared adb server starting on 0.0.0.0:${port} - KEEP THIS WINDOW OPEN while zees use the phone.`,
      `adb -a -P ${port} nodaemon server`,
      '', ].join('\r\n') };
  }
  return { filename: `zeehive-share-adb-${machineKey}.sh`, contentType: 'application/x-sh', body: [
    '#!/usr/bin/env bash',
    `# ZEEHIVE — share this machine's Android devices with the fleet (machine "${machineKey}").`,
    '# It: checks adb is installed, starts the adb server listening on ALL interfaces on TCP ' + port + ',',
    '# and keeps it running in THIS terminal. Open the port in your firewall if one is on (ufw example below).',
    '# SECURITY: an adb server reachable over the network is unauthenticated root on every attached phone.',
    '# Keep this machine on the trusted LAN and stop the server (Ctrl-C) when you are done.',
    'set -e',
    'if ! command -v adb >/dev/null 2>&1; then',
    '  echo "adb was not found on PATH. Install Android platform-tools:"',
    '  echo "  https://developer.android.com/tools/releases/platform-tools  (or: sudo apt install android-tools-adb)"',
    '  exit 1',
    'fi',
    `command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q active && sudo ufw allow ${port}/tcp comment "ZEEHIVE adb share" || true`,
    'adb kill-server >/dev/null 2>&1 || true',
    'echo',
    'echo "1. Plug your phone in over USB (Developer options → USB debugging ON)."',
    'echo "2. On the phone, accept \"Allow USB debugging?\" ONCE and TICK \"Always allow from this computer\" —"',
    'echo "   without the tick Android asks again on EVERY reconnect. Then in Developer options turn ON"',
    'echo "   Disable adb authorization timeout (Android 11+ silently forgets this PC after 7 idle days)."',
    `echo "3. In the ZEEHIVE console: ${consolePath}, scan  ${scan}  and register the phone."`,
    'echo "   (Optional, wireless afterwards: in another terminal  adb tcpip 5555 && adb connect PHONE-IP:5555)"',
    'echo',
    `echo "Shared adb server starting on 0.0.0.0:${port} — keep this terminal open while zees use the phone."`,
    `exec adb -a -P ${port} nodaemon server`,
    '', ].join('\n') };
}

// Resolve the machine, decide the address cages will dial, render. The queenzee-host machine is
// reached from a cage as host.docker.internal (the same name every cage already uses for the API);
// any other machine by its host_ip — refused by name when it has none, because a script with a blank
// address would "work" and then every cage would dial nothing.
export async function adbShareScript(machineId, { os = 'linux', port = ADB_SERVER_PORT } = {}) {
  const m = await one(`SELECT * FROM machine WHERE id=$1`, [machineId]);
  if (!m) throw new Error('machine not found');
  const addr = m.docker_ctx === queenzeeHostCtx() ? 'host.docker.internal' : m.host_ip;
  if (!addr) throw new Error(`machine ${m.key} has no host_ip — set it (Machines → ${m.key} → host) so cages know where to dial the adb server`);
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) throw new Error('port must be 1-65535');
  return renderAdbShareScript({ os: os === 'windows' ? 'windows' : 'linux', machineKey: m.key, addr, port: p });
}
