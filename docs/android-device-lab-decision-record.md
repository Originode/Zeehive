# Decision Record: Android devices — one adb server per device host; cages are thin clients

Date: 2026-11-23. Author: Architect zee (xell quiet-summit-23eab8). Plan:
[android-device-lab-plan.md](android-device-lab-plan.md). Supersedes nothing; it REFINES the
2026-07-20 device-xhip design (migration 035, `lib/devices.js`) by choosing between the transports
that design left open, and records what was rejected so it is not re-proposed.

## Context

The device layer shipped in July with three shapes a zee could be handed: a per-xell emulator
(`adb connect host:port`), a phone the cage connects to directly over the LAN (`transport:'net'`),
and a USB phone behind a shared adb server (`transport:'usb'`, `adb -H host -P 5037 -s serial`).
Four months later no device has ever been attached in the fleet: 0 device rows, no adb server or
emulator listening on any host, no project opted in. Reading the code against how adb actually
authenticates turned up why the two "simple" shapes cannot work unattended, and what the
third one needs to be trustworthy.

The constraint that decides most of this: **adb authorizes the client KEY, and every cage has a
fresh one.** A cage that talks to a phone directly needs a human at the handset per xell —
tapping "Allow" (legacy `adb tcpip`) or typing a pairing code (Android 11+ wireless debugging).
Zees run unattended; a per-xell human tap is a non-feature.

## Decisions

### DR-1 — Physical phones are reached ONLY through a shared adb server on the device host

Both USB and Wi-Fi phones are attached to ONE long-lived adb server per device host (the
adb-host container). It holds the keys; it is authorized/paired once per phone, by a human,
forever. Every cage is a client: `adb -H <host_ip> -P 5037 -s <serial>`. The direct-to-phone
`transport:'net'` is retired for new registrations; existing rows keep resolving.

Options considered:

- **(a) Direct `adb connect` from the cage to the phone** (the current `net` path). FOR: no extra
  container; simplest handle. AGAINST: per-xell authorization — a human per xell (see Context);
  and Android 11+ wireless debugging uses a dynamic port advertised over mDNS, which a cage on a
  docker bridge cannot see, so the registered `ip:port` rots on every toggle. Rejected: it cannot
  be unattended, and it cannot find the phone.
- **(b) One shared `adbkey` injected into every cage at spawn** (phones authorize that key once).
  FOR: no shared server, no client/server version coupling, works for legacy and TLS adb alike.
  AGAINST: the key is root on every phone, copied into every cage of every project — including
  the ones that never touch a device; and it does not solve the dynamic-port/mDNS problem in (a),
  so a Wi-Fi phone still needs something ON the LAN to re-find it. Rejected on the second point —
  the key alone is not enough — and kept as the documented fallback if `-H` version coupling
  (DR-2) proves unworkable.
- **(c) Shared adb server on the device host; cages are thin clients.** FOR: keys live in one
  volume, authorized once; the server is on the LAN with host networking, so it can run `adb mdns
  services` and reconnect a Wi-Fi phone whose port changed; USB and Wi-Fi collapse into one
  transport shape the handle already supports (`usb-shared`). AGAINST: one more container to
  run, an unauthenticated adb server on the LAN (must be firewalled — an operator duty the code
  cannot enforce), and the adb client/server protocol version must match (DR-2). **Chosen.**

### DR-2 — The adb-host image is ours and pinned to the cage's platform-tools version

`docker/zeehive/Dockerfile.adb-host` installs platform-tools with the SAME `PLATFORM_TOOLS_VERSION`
ARG as `Dockerfile.zee-agent`; a drift assertion in `test/cxell-cli-drift.test.mjs` fails the
build when the two differ. `sorccu/adb` (today's default) is replaced as the default and kept
only as the `ADB_HOST_IMAGE` override.

Options considered: keep `sorccu/adb` (FOR: zero build work; AGAINST: unpinned, years old, and an
adb client cannot restart a REMOTE server on a version mismatch — the self-heal only exists for a
local server — so skew is a hard refusal with no path back from inside a cage). Rejected: a
fleet-wide capability must not depend on an unversioned third-party tag.

### DR-3 — The device host is a dedicated Linux machine, registered with no `machine_pool` row

Emulators need `/dev/kvm`; a USB bus needs a Linux daemon that sees it. The device host is a
`machine` row with `can_device=true, can_build=false, max_xells=0, host_ip` set and NO `machine_pool` row — so
it hosts devices and nothing else, by the existing placement rules, with no new code.

Options considered:

- **`local` (the queenzee's host).** FOR: no new machine, same daemon as the cages. AGAINST: it was
  a Docker Desktop host in the era the deploy playbook describes; Docker Desktop on Windows
  exposes neither `/dev/kvm` nor USB. Not rejected — **unmeasured**. Phase 0's probe decides; if
  it passes, it IS the device host and this decision changes nothing but the row.
- **`mardale-prod`.** FOR: Linux, already a docker context. AGAINST: it is the production host;
  an emulator runs `--privileged` (root on the host) and the host's docker address pools are
  exhausted today (condition TKT-178-06E1). Rejected: never run a privileged throwaway on the
  prod host.
- **`ugreen-nas`.** AGAINST: daemon unreachable (condition of 2026-09-24); a NAS CPU is unlikely to
  offer VT-x. Rejected on the first point alone.
- **A hosted device farm** (Firebase Test Lab, BrowserStack, Genymotion Cloud). FOR: no hardware.
  AGAINST: the first two expose no raw adb — the zee's whole loop is `adb install/shell/screencap`;
  Genymotion does, at a per-instance-hour price and with cloud credentials in every cage.
  Rejected for now; the seam is a third branch in `attachDeviceXhip`.
- **Software-rendered emulator without KVM.** AGAINST: 10×+ slower, multi-minute boots, flaky
  input; a zee waiting on it burns its turn. Rejected.

### DR-4 — A phone's health is measured from the adb-host, not from `docker ps`

For `role='device' AND isolation='shared'`, health = the serial's state in `adb devices` on the
adb-host (`device`→up, else down, exec failure→unknown). Today the sweep looks for a container
that does not exist and writes `down` forever. Alternative considered: mark shared devices
"health not tracked" (grey). Rejected: a zee is about to be told "install onto this" — a chip
that cannot say whether the phone is there has no reason to exist.

### DR-5 — Attach refuses when the device host has no address

`runEmulatorDevice` currently falls back to `'localhost'`, which in a cage is the cage. It must
refuse by name with the fix (set `machine.host_ip`), the same way `pickDeviceHost` refuses with no
`can_device` machine. A guess that produces a well-formed, wrong handle is the failure family
CLAUDE.md names ("two servers answer one path").

### DR-6 — Emulator capacity is a per-machine cap, not a hope

`machine.max_emulators` (default 1). Rejected alternative: reuse `max_xells` — it counts server
containers and is fleet-wide placement, a different question. Rejected alternative: no cap — the
second emulator on a 16 GB box OOM-kills the first, silently, and both zees report a dead device.

### DR-7 — The queenzee speaks the adb protocol itself; it carries no adb binary

Health for a shared device, and the wizard's "scan this adb server", are plain TCP exchanges in the
adb server protocol (`host:devices`), implemented in `lib/adb-protocol.js`. Options considered:
install adb in the queenzee image and `docker exec`/shell out (FOR: zero protocol code; AGAINST:
another pinned binary in the control plane, and `docker exec` only reaches an adb-host container
on a machine with a daemon — not the operator's PC, which is where the phone actually is). Rejected:
the protocol is 40 lines and reaches every adb server the same way.

### DR-8 — The operator's PC is a valid device host, via a downloadable share script

DR-3 names a dedicated Linux machine as the device host. Until one exists, the human's own PC (where
the phone is plugged in) runs the shared adb server, started by a script ZEEHIVE generates with the
port and cage-facing address baked in. Alternative considered: document the four commands (rejected:
the first attempt produced exactly the "roundabout" confusion the human reported). The script is
not a daemon — it lives as long as the window — which is acceptable for a PC and is why DR-3 still
stands for anything long-lived.

## Consequences

- Easy: unattended `zee device` for phones once a human has paired each phone ONCE; USB and
  Wi-Fi phones look identical to a zee; emulators and phones on one machine.
- Hard: the adb-host's keys volume is state that costs a human to rebuild; the device host's
  5037 must be firewalled by the operator; the two Dockerfiles must move their adb pin together.
- Impossible: a zee pairing or authorizing a phone itself (by design — that is the human gate on
  physical hardware).

## Reversibility

Everything is additive to the 035 schema: one defaulted column, one new `conn_ref` prefix, one
container per device host. Removing the adb-host loses nothing but the pairings. No row is
rewritten; legacy `net` rows still resolve. The irreversible spend is the machine, if one must be
bought — Phase 0 is where that is decided and it is deliberately the first step.

## What would change our mind

- adb over `-H` demonstrably tolerating version skew → drop the drift assertion, keep the pin.
- A device farm with raw adb at a price the project accepts → add `kind:'cloud'`; DR-1 still
  holds for phones we own.
- A second device host → add a per-project device-host preference; today `pickDeviceHost` takes
  the first `can_device` machine and that is enough.
- Phase 0 finding `/dev/kvm` on `local` → DR-3's "dedicated machine" becomes "the queenzee host";
  the row shape and every other decision stand.
