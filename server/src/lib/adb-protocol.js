// The adb SERVER protocol, spoken directly over TCP — so the queenzee can ask any adb server "which
// devices do you see?" and probe a phone's own adbd WITHOUT an `adb` binary (the queenzee container
// carries none, and never will: that binary belongs in the cage and the adb-host, not here).
//
// Why this exists (docs/android-device-lab-plan.md D2): a SHARED device row (a real phone) is not a
// container, so matching it against `docker ps` reads 'down' forever. The truthful probe is what adb
// itself would do — ask the server the phone is attached to, or knock on the phone's adbd port.
//
// Wire format (platform-tools/adb/OVERVIEW.TXT): the client sends a 4-hex-digit length + the request
// ("000Chost:devices"); the server answers "OKAY" + 4-hex length + payload, or "FAIL" + length + reason.
// `host:devices` yields "<serial>\t<state>\n" lines. That is the whole protocol we need.
import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 4000;

// One request/response round-trip against an adb server. Resolves the payload string; rejects on
// FAIL (with the server's reason), a connection error, or a timeout. Never leaves a socket open.
export function adbServerRequest(host, port, request, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port: Number(port) });
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`adb server ${host}:${port} did not answer within ${timeoutMs}ms`)), timeoutMs);
    sock.on('error', (e) => finish(new Error(`adb server ${host}:${port}: ${e.code || e.message}`)));
    sock.on('connect', () => {
      const len = request.length.toString(16).padStart(4, '0');
      sock.write(len + request);
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 8) return;
      const status = buf.subarray(0, 4).toString();
      const len = parseInt(buf.subarray(4, 8).toString(), 16);
      if (Number.isNaN(len)) return finish(new Error(`adb server ${host}:${port}: malformed length header`));
      if (buf.length < 8 + len) return;
      const payload = buf.subarray(8, 8 + len).toString();
      if (status === 'OKAY') return finish(null, payload);
      if (status === 'FAIL') return finish(new Error(`adb server ${host}:${port} refused: ${payload}`));
      finish(new Error(`adb server ${host}:${port}: unexpected status '${status}'`));
    });
    sock.on('close', () => { if (!done) finish(new Error(`adb server ${host}:${port} closed the connection before answering`)); });
  });
}

// The devices an adb server sees — [{ serial, state }], the same shape listAdbDevices parses out of
// `adb devices`. A `host:port` serial is a network-connected phone (or emulator); a bare one is USB.
export async function adbServerDevices(host, port, opts = {}) {
  const payload = await adbServerRequest(host, port, 'host:devices', opts);
  return payload.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [serial, state] = l.split(/\s+/);
    return { serial, state: state || 'unknown' };
  });
}

// Is anything accepting TCP on host:port? The probe for a phone the cage dials DIRECTLY (a `net` row:
// the phone's own adbd on its tcpip port). adbd authenticates before it says anything, so a bare
// connect is as far as a keyless probe can go — and it is exactly the "is the phone there" question.
export function tcpReachable(host, port, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: Number(port) });
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); sock.destroy(); resolve(true); });
    sock.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// HEALTH of a shared device row, for the sweep (queenzee/containers.js). Two row shapes:
//   conn_ref 'usb:<serial>' : the phone sits behind a SHARED adb server at row.host:row.host_port.
//        ask that server; the serial's state 'device' → 'up'; present-but-not-ready or absent →
//        'down'; the SERVER itself unreachable → 'unknown' (we could not tell — never claim down
//        on an inconclusive probe, the rule deviceBootState already follows).
//   conn_ref NULL           : a DIRECT net device — row.host:row.host_port IS the phone's adbd.
//        reachable → 'up', refused/timeout → 'down' (the zee would fail the same `adb connect`).
export async function probeSharedDevice(row, opts = {}) {
  const host = row.host, port = row.host_port;
  if (!host || !port) return 'unknown';
  const usbSerial = typeof row.conn_ref === 'string' && row.conn_ref.startsWith('usb:') ? row.conn_ref.slice(4) : null;
  if (!usbSerial) return (await tcpReachable(host, port, opts)) ? 'up' : 'down';
  let devices;
  try { devices = await adbServerDevices(host, port, opts); } catch { return 'unknown'; }
  const d = devices.find((x) => x.serial === usbSerial);
  return d && d.state === 'device' ? 'up' : 'down';
}
