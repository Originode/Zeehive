# ANDROID DEVICE LAB — making `zee device` real (emulators, USB phones, Wi-Fi phones)

Status: PLAN (Architect, 2026-11-23), with §2b BUILT the same day. Companion:
[android-device-lab-decision-record.md](android-device-lab-decision-record.md).

## 1. The ask, as the human said it

> "i need android devices to work.. either an emulator machine, or actual phones via adb (usb or
> network).... help me plan this out...."

Read as: a zee in a cxell must be able to run `zee device`, get an Android device it can
`adb install` into, launch, screenshot and read logcat from — unattended, with no human tapping
a phone per xell — and the fleet must be able to supply that device from (a) an emulator on a
machine that can run one, (b) a phone plugged into a machine over USB, or (c) a phone on the LAN.

## 2. What exists today — VERIFIED in this xell, not assumed

Read from the code on this branch and exercised where a cage can:

| piece | where | state |
|---|---|---|
| `device` as a container role; `machine.can_device` | `db/migrations/035_device_xhips.sql` | landed |
| driver: emulator run, physical register/link/unlink, adb-host, USB list/discover, boot probe | `server/src/lib/devices.js` | landed, 7/7 `test/devices.test.mjs` pass on a sandbox db |
| human routes `/api/devices`, `/api/machines/:id/{adb-host,usb-devices,adb-devices}`, `/api/xells/:id/device` | `server/src/api/routes.js` ~1839 | landed |
| zee verb `zee device` + the `device` block in the claim binding | `queenzee/self.js selfDevice`, `queenzee/intake.js` ~1001 | landed |
| dispatch auto-attach (`manifest.device.auto`) | `queenzee/intake.js` ~1504 | landed |
| console: can_device knob + `DevicePanel` (adb-host, discover, register net/usb) | `web/src/Machines.jsx` | landed |
| `adb` 35.0.2 in every cage | `Dockerfile.zee-agent` (`PLATFORM_TOOLS_VERSION=r35.0.2`) | landed — `adb version` in this cage confirms |
| Android SDK cxell variant | `Dockerfile.zee-agent-android` | file exists; **built by nobody** (not in `publish-images.yml`, not in either self-ship script) |

And what the fleet looks like, read from this xell's db (a **clone** of the registry — see the
2026-09-24 condition: clone rows can disagree with the live registry; a human must re-read these
live before acting): `local` is the only `can_device` machine and it has **no `host_ip`**;
`mardale-prod` and `ugreen-nas` are `can_device=false`; there are **0** device rows; **no project
declares a `device:` manifest block**. Probed from this cage: nothing listens on 10.1.0.15 or
10.2.0.16 at 5037 (adb server), 5555 (emulator adb) or 6080 (noVNC).

So the zee-facing contract is DONE and does not change in this plan. What is missing is the
HOST side — the thing that actually answers `adb`. Five defects stand between the code and
"works":

- **D1 — per-xell authorization.** `adb` authenticates the CLIENT KEY (`~/.android/adbkey`). Every
  cage mints a fresh key, so a cage that `adb connect`s a phone directly gets the "Allow USB
  debugging?" prompt (legacy `adb tcpip`) or needs `adb pair <code>` (Android 11+ wireless
  debugging) — a human at the handset **for every xell**. The `transport:'net'` register path
  (phone's own ip:port, cage connects directly) is therefore unusable unattended.
- **D2 — phone health lies.** A shared device row carries the machine's `docker_ctx`; the health
  sweep (`queenzee/containers.js` ~430) matches it against `docker ps`, finds no container, and
  writes `down`. Every registered phone is red forever.
- **D3 — the adb-host image is unpinned and foreign.** `ADB_HOST_IMAGE=sorccu/adb` ships whatever
  adb Alpine had years ago; cages pin platform-tools r35.0.2. An adb client talking to a REMOTE
  server (`-H`) cannot restart it on a version mismatch the way it does locally, so a mismatch is
  a hard refusal, not a self-heal.
- **D4 — the device host has no address.** `runEmulatorDevice` falls back to `'localhost'` when
  `machine.host_ip` is null — which, in a cage, is the cage. It must refuse, not guess.
- **D5 — the Android SDK cage image is never built**, so `device.cxell_image:
  'zeehive/zee-agent-android'` points at an image no daemon has.

## 2b. Built 2026-11-23 (D2 + the operator's half of DR-1, verified in-cage)

- **D2 fixed two ways.** (i) `lib/adb-protocol.js` speaks the adb server protocol over plain TCP, so
  the sweep asks the shared adb server for the phone's state (`usb:` rows) or knocks on the phone's
  own adbd (direct rows) — no `adb` binary in the queenzee. (ii) `healStaleSiteHostRows` was
  re-stamping EVERY shared device row's host to the machine's address each tick, which is why a
  direct phone read down and would have failed its `adb connect` as well; shared device rows are now
  excluded from that heal. A phone registered before this landed may carry the wrong host — check
  the row and re-register it.
- **The ＋ phone wizard** (Machines → 📱 devices) replaces the chained prompt: pick *direct* or *via
  shared adb server*; the shared mode downloads a setup script (`.bat`/`.sh`, generated with the
  port and the address cages will dial baked in — `GET /api/machines/:id/adb-share-script`), scans
  the server (`?server=host:port` on `adb-devices`) and registers a serial with one click.
- Verified: `test/adb-protocol.test.mjs` (fake adb server), `test/devices.test.mjs` 9/9, and the
  real `checkContainers()` sweep against a sandbox db with fake servers — up / down / unknown land
  as specified. Not verified: a real phone (none reachable from a cage).
- **Detection for zees** (same day). `zee device --list` returns every device registered for the
  project with serial, transport, live health and the holding xell (`listProjectDevices`); the claim
  binding carries the same list as `device.available` whether or not the manifest declares a device;
  a bare `zee device` links a PHONE by default when phones are registered (a declared `device.kind`
  still wins); `--use <serial>` picks one; refusals name the holder. Manual updated by migration 262.
- The rename `transport:'usb'` → "behind a shared adb server" is still only in UI wording; the
  stored `conn_ref` prefix stays `usb:` for compatibility.

Plus one HOST FACT nobody has measured: whether any machine has `/dev/kvm` (emulator) or a USB
bus a container can see (phones). The queenzee's own host (`local`) was a Docker-Desktop host
in the era `docker/zeehive/README.md` describes; Docker Desktop on Windows exposes neither.

## 3. Boundary

Three units, one of them new.

1. **The device host** (new, physical): ONE Linux machine, registered as a `machine` row with
   `enabled=true, can_device=true, can_build=false, max_xells=0`, `host_ip` set, and **no `machine_pool` row**
   for any project — so the pickers never place a xell on it (`devMachines` inner-joins `machine_pool`, and `pickDevMachine` also refuses when `liveXellCount >= max_xells`; a machine with no pool row is "not
   a dev host for this project" by the existing rule). It runs: the **adb-host** container (USB
   phones + Wi-Fi phones) and, if it has `/dev/kvm`, **emulator** containers. It owns the adb
   keys. Nothing else runs there.
2. **The queenzee** (exists): registers phones, attaches/detaches devices, measures health,
   hands a zee the handle. It talks to the device host over its docker context (control plane)
   and never over adb itself except through `docker exec` into the adb-host.
3. **The cage** (exists): a thin adb CLIENT. Reaches the device over TCP on the LAN — the
   adb-host's server port for a phone, the emulator's published adb port for an emulator —
   exactly as it reaches its app tier. Holds no keys, pairs nothing.

What crossing each line costs: queenzee→host is a `docker --context` call (already paid for
every other role); cage→device is a LAN TCP hop (already open — the cage firewall is default
accept, only prod DBs are dropped).

## 4. Interfaces

### 4.1 The zee's contract — UNCHANGED

`zee device` / `zee device --status` / `zee device --detach` and the `device` block in the claim
binding keep their shape (`deviceHandle` + `deviceLoop`): `connect`, `adb_prefix`, `serial`,
`viewer_url`, and the install/launch/logcat/screenshot loop. A zee that reads today's manual
needs no new words. Three transports resolve to two `adb_prefix` shapes, as now:

| device | transport | `connect` | `adb_prefix` |
|---|---|---|---|
| emulator | `emulator` | `adb connect <host_ip>:<56xx>` | `adb -s <host_ip>:<56xx>` |
| USB phone | `usb-shared` | `adb -H <host_ip> -P 5037 devices` | `adb -H <host_ip> -P 5037 -s <serial>` |
| Wi-Fi phone | `wifi-shared` (new label, same shape as usb-shared) | same | `adb -H <host_ip> -P 5037 -s <ip:port>` |

### 4.2 The adb-host — ours, pinned, host-networked

`docker/zeehive/Dockerfile.adb-host`: `FROM` the same Debian base as the cage, installs
platform-tools with the **same `ARG PLATFORM_TOOLS_VERSION`** as `Dockerfile.zee-agent`, and runs
`adb -a -P 5037 server nodaemon` plus a reconnect loop (§4.3). `provisionAdbHost` runs it with:
`--net=host` (5037 on the LAN, and mDNS visibility for `adb mdns services`), `--privileged
-v /dev/bus/usb:/dev/bus/usb` (the phones), and `-v zeehive_adbkeys_<machine>:/root/.android`
(**the keys — this volume IS the pairing state**; delete it and every phone must be re-authorized).
`ADB_HOST_IMAGE` stays as an override; its default becomes `zeehive/adb-host`.

`test/cxell-cli-drift.test.mjs` gains one assertion: the two Dockerfiles' `PLATFORM_TOOLS_VERSION`
agree. That is the whole defence against D3.

Security (unchanged from the code's own warning): an adb server on the LAN is unauthenticated
root on every attached phone. The device host's firewall must restrict 5037 to the hive's hosts.
That is an operator setting the plan names and the code cannot enforce.

### 4.3 Wi-Fi phones — paired ONCE, on the adb-host, reconnected by the adb-host

- `POST /api/machines/:id/adb-host/pair { addr, code }` → `docker exec <adbhost> adb pair <addr> <code>`.
  A human reads the pairing code off the handset ONCE; the key that gets authorized is the
  adb-host's. The console's `DevicePanel` gets a "pair Wi-Fi phone" prompt beside "＋ net device".
- The adb-host entrypoint runs a loop: every 30s, `adb mdns services` → for every
  `_adb-tls-connect._tcp` service whose name is in `/root/.android/zeehive-paired` (written by
  the pair action), `adb connect <ip:port>` if not already connected. This is what survives the
  dynamic wireless-debugging port, phone reboots and queenzee restarts — none of which a cage on
  a bridge network can see (mDNS does not cross it).
- Registration goes through the EXISTING "list adb devices" (`listAdbDevices`, source
  `adb-host`): a connected Wi-Fi phone appears with a `host:port` serial and a Register button.
  `registerPhysicalDevice` stores it as `conn_ref='wifi:<serial>'` with `host`/`host_port` = the
  adb-host's address, not the phone's. The old direct-to-phone `transport:'net'` (cage connects
  to the phone) is **retired for new registrations** (refused with the reason: D1); an existing
  row of that shape still resolves exactly as before (`deviceHandle` branches on the `conn_ref`
  prefix, and a null prefix is today's address-based path).

### 4.4 Emulators

`runEmulatorDevice` as today, with four changes: (i) refuse when the chosen machine has no
`host_ip` (D4 — same refusal shape as `pickDeviceHost`: by name, with the fix); (ii) drop
`--network zee-hive-net` — the published ports are the universal path and the hive net does not
exist on a device-only machine; (iii) refuse when the machine's running emulators ≥
`machine.max_emulators` (§5); (iv) pass `--device /dev/kvm` and let the image fail fast with the
KVM error in the refusal text instead of a crash-loop. Health already walks `booting → up` through
`deviceBootState`.

### 4.5 Phone health (D2)

In the health sweep: for `role='device' AND isolation='shared'`, do not consult `docker ps`.
Once per sweep per machine, `docker exec <adbhost> adb devices` (one call, cached for the tick)
→ serial state `device` → `up`; `offline`/`unauthorized`/absent → `down`; exec failed (no
adb-host, daemon unreachable) → `unknown` (never claim down on an inconclusive probe — the rule
`deviceBootState` already follows). The chip in the container matrix then tells the truth.

## 5. Data shape

No new table. One new column, one re-used column with a widened contract, one row convention.

- `machine.max_emulators integer NOT NULL DEFAULT 1` (migration, number via
  `zee migration-number`). Cap on concurrent per-xell emulator rows on that machine; 0 = phones
  only. An emulator is ~4 GB RAM + 2 vCPU; a second one on a 16 GB box OOMs the first, so the
  cap is a refusal, not a tuning knob. Authoritative: the row. Derived: the count of
  `container WHERE role='device' AND isolation='per-xell' AND docker_ctx=<m>`.
- `container.conn_ref` for shared devices: `usb:<serial>` (exists) | `wifi:<ip:port>` (new) |
  `NULL` (legacy direct-address net row — resolves as today). `host`/`host_port` on a `usb:`/`wifi:`
  row name the **adb-host**, never the phone. The adb-host's address is derivable from the
  machine; it is stored on the row anyway so a cage's handle is one row read (the pattern every
  other role follows: the row is what the binding is stamped from).
- `container.url` on a shared device row carries the human `label` today. Leave it — but name it
  in the code comment; it is a smell the next person will trip on.
- The device-only machine has **no `machine_pool` row**. That absence is what keeps it out of
  xell placement; `can_build=false` keeps it out of build-host selection. Both are existing
  rules — nothing new to write.
- Authoritative when things disagree: for a phone's presence, the adb-host's `adb devices`; for an
  emulator, `docker ps` then `boot_completed`; the row's `health` is derived from those and
  nothing else.

## 6. Migration — phased, each phase safe to stop at

**Phase 0 — measure the hosts (human, ~30 min, no code).** On the queenzee host, for each
candidate ctx: `docker --context <ctx> info -f '{{.OperatingSystem}} {{.OSType}} {{.Architecture}}'`
and `docker --context <ctx> run --rm --privileged alpine sh -c 'ls -l /dev/kvm; ls /dev/bus/usb'`.
Outcome: which machine (if any) is the device host. Then set the registry honestly:
`can_device` true ONLY where a probe passed, `host_ip` set on it. Today `local` reads
`can_device=true` with no `host_ip` in the clone — that is either stale or a lie; fix it live.
If NO machine passes: buy/assign one Linux box (any x86-64 with VT-x and ≥16 GB; Debian +
docker) and onboard it with the existing New Machine flow + `zee infra bootstrap`. This is the
one step nobody can code around.

**Phase 1 — USB phones through a pinned adb-host (D2, D3, D4, D5).** `Dockerfile.adb-host` +
drift assertion; `provisionAdbHost` → our image, host-net, keys volume; phone health from
`adb devices`; emulator refusal on null `host_ip`; add `zeehive-zee-agent-android` and
`zeehive-adb-host` to `publish-images.yml` and to both self-ship scripts. Verify: a human plugs a
phone into the device host, accepts the RSA prompt once, clicks "Provision adb-host" then
"discover USB" in the console; a zee in ANY cage runs `adb -H <host_ip> -P 5037 devices` and sees
the serial, `zee device` on a `device.enabled` project returns the `usb-shared` handle, and the
loop (install → launch → screencap → Read) runs. Stop here and you have a working one-phone lab.

**Phase 2 — Wi-Fi phones (§4.3).** Pair action + reconnect loop + `wifi:` registration; retire
direct `transport:'net'` for new rows. Verify: toggle wireless debugging off/on on the phone (new
port); within a minute the row is `up` again with no human action.

**Phase 3 — emulators (§4.4, §5).** `max_emulators` migration + refusal; `--device /dev/kvm`;
drop the hive-net flag. Verify: `zee device` on an emulator project → row `booting` → `up`
within ~90 s, `viewer_url` shows the screen in the console, install/launch/screencap from the
cage; a second attach past the cap is refused by name.

**Phase 4 — a project opts in.** Its manifest gains `device: { enabled: true, kind, auto,
cxell_image: 'zeehive/zee-agent-android' }` (if it BUILDS apks; a project that only installs a
prebuilt apk keeps the slim cage). Zeehive itself declares nothing — it is not an Android project.

## 7. The way back

Every phase is additive. `docker rm -f zeehive_adbhost_<m>` removes the adb-host (phones
untouched); deleting its keys volume forces re-authorization (that is the only state that costs
a human to rebuild). `max_emulators` is a defaulted column — dropping it reverts to no cap.
Direct-address `net` rows keep resolving, so retiring the transport for NEW rows loses nothing.
No step rewrites an existing row. **One-way door: none in data.** The irreversible cost is in
Phase 0 — a machine bought or dedicated.

## 8. What I could not verify from this cage, and the named check for each

- Host OS / KVM / USB on any machine → Phase 0's two commands.
- Whether the live registry agrees with this clone (`local` can_device + null host_ip, 0 device
  rows) → `SELECT key, can_device, host_ip FROM machine` on the meta-DB.
- adb's exact refusal text for a remote server version mismatch → `adb -H <adbhost> -P 5037
  version` from a cage once an adb-host of a DIFFERENT platform-tools version runs. The design
  pins them equal so the answer never matters; the check is for the record.
- budtmo/docker-android's current tag names and RAM floor → the image's README at build time
  (the default `emulator_14` is config, overridable per project).

## 9. Work items to cut (in order; sizes are a developer's day = 1)

1. Phase 0 probes + registry fix — human, 0.5. Blocks everything; nothing else is worth starting
   on a fleet with no device host.
2. `Dockerfile.adb-host` + `publish-images.yml`/self-ship matrix (android + adb-host) + drift
   assertion — 0.5.
3. `provisionAdbHost`: own image, `--net=host`, keys volume; `listAdbDevices` unchanged — 0.5.
4. ~~Phone health in the sweep (D2) + test~~ — DONE 2026-11-23 (§2b), via the adb protocol rather than `docker exec adb devices`.
5. `runEmulatorDevice`: refuse on null `host_ip`, drop hive-net, `--device /dev/kvm` — 0.5.
6. Wi-Fi: pair route + console prompt, `wifi:` conn_ref in register/handle, reconnect loop in the
   adb-host entrypoint, retire new `net` rows — 1.5.
7. `max_emulators` migration + cap refusal + test — 0.5.
8. Live verification on the device host, both shapes, written up as a verification doc with the
   actual outputs (the pattern of `observability-part3-verification.md`) — 1.

## 10. What would change this design

- A machine with KVM turns out to be the queenzee host itself → the device host is not a new
  box; §3 still holds (it is a role, not a machine), Phase 0 just answers differently.
- adb proves to tolerate client/server version skew over `-H` → the pin stays (it costs
  nothing) but the drift assertion could be dropped.
- The team wants >1 device host → `pickDeviceHost` already picks the first `can_device`
  machine; add a per-project preference only when a second host exists. Not before.
- A hosted device farm with raw adb access becomes affordable → a `kind:'cloud'` shape would be a
  third branch in `attachDeviceXhip`, not a change to the zee's contract.
