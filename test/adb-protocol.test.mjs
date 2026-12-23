// ADB PROTOCOL CLIENT (docs/android-device-lab-plan.md D2) — the queenzee asks an adb SERVER which
// devices it sees, and knocks on a phone's own adbd, over plain TCP with no `adb` binary. What is
// asserted, against a FAKE adb server on 127.0.0.1 that speaks the real wire format:
//   1. `host:devices` → OKAY + hex length + "<serial>\t<state>" lines parse to [{serial,state}];
//   2. a FAIL answer rejects with the server's reason; an unreachable port rejects (not hangs);
//   3. probeSharedDevice: a 'usb:<serial>' row is up when that serial is 'device', down when it is
//      'offline'/'unauthorized' or absent, and UNKNOWN when the server itself cannot be reached;
//   4. probeSharedDevice: a direct net row (conn_ref null) is up when something listens on
//      host:port and down when nothing does.
// No database, no docker. Every server it opens is closed in finally.
import net from 'node:net';
import { adbServerDevices, adbServerRequest, probeSharedDevice, tcpReachable } from '../server/src/lib/adb-protocol.js';

let failures = 0;
const ok = (cond, msg) => { console.log(`  ${cond ? '✓' : '✗ FAIL'} ${msg}`); if (!cond) failures++; };
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));

// A fake adb server: answers host:devices with `lines`, anything else with FAIL.
function fakeAdbServer(lines) {
  return net.createServer((sock) => {
    sock.once('data', (d) => {
      const req = d.toString().slice(4);
      const reply = (status, body) => sock.end(status + body.length.toString(16).padStart(4, '0') + body);
      if (req === 'host:devices') reply('OKAY', lines.map((l) => l.join('\t') + '\n').join(''));
      else reply('FAIL', `unknown host service: ${req}`);
    });
  });
}

const servers = [];
try {
  const srv = fakeAdbServer([['R58M123ABC', 'device'], ['10.1.6.205:5555', 'device'], ['ZX1G22', 'unauthorized']]);
  servers.push(srv);
  const port = await listen(srv);

  console.log('1. host:devices parses');
  const devs = await adbServerDevices('127.0.0.1', port);
  ok(devs.length === 3, `three devices listed (got ${devs.length})`);
  ok(devs[0].serial === 'R58M123ABC' && devs[0].state === 'device', 'usb serial + state');
  ok(devs[1].serial === '10.1.6.205:5555', 'a host:port serial survives the split');
  ok(devs[2].state === 'unauthorized', 'a non-ready state is carried, not dropped');

  console.log('2. refusals are errors, not hangs');
  const fail = await adbServerRequest('127.0.0.1', port, 'host:nonsense').then(() => null, (e) => e);
  ok(fail && /refused: unknown host service/.test(fail.message), `FAIL carries the server's reason (${fail?.message})`);
  const dead = net.createServer(); servers.push(dead);
  const deadPort = await listen(dead); await new Promise((r) => dead.close(r));
  const unreachable = await adbServerDevices('127.0.0.1', deadPort, { timeoutMs: 1500 }).then(() => null, (e) => e);
  ok(unreachable && /ECONNREFUSED|closed/.test(unreachable.message), `an unreachable server rejects (${unreachable?.message})`);

  console.log('3. probeSharedDevice — behind a shared adb server');
  const row = (serial) => ({ host: '127.0.0.1', host_port: port, conn_ref: `usb:${serial}` });
  ok(await probeSharedDevice(row('R58M123ABC')) === 'up', 'serial in state device → up');
  ok(await probeSharedDevice(row('ZX1G22')) === 'down', 'serial unauthorized → down');
  ok(await probeSharedDevice(row('NOPE')) === 'down', 'serial absent → down');
  ok(await probeSharedDevice({ host: '127.0.0.1', host_port: deadPort, conn_ref: 'usb:R58M123ABC' }, { timeoutMs: 1500 }) === 'unknown',
     'server unreachable → unknown (never down on an inconclusive probe)');
  ok(await probeSharedDevice({ host: null, host_port: null, conn_ref: null }) === 'unknown', 'row with no address → unknown');

  console.log('4. probeSharedDevice — a direct net phone');
  ok(await tcpReachable('127.0.0.1', port) === true, 'tcpReachable: listening port → true');
  ok(await tcpReachable('127.0.0.1', deadPort, { timeoutMs: 1500 }) === false, 'tcpReachable: closed port → false');
  ok(await probeSharedDevice({ host: '127.0.0.1', host_port: port, conn_ref: null }) === 'up', 'net row, adbd listening → up');
  ok(await probeSharedDevice({ host: '127.0.0.1', host_port: deadPort, conn_ref: null }, { timeoutMs: 1500 }) === 'down', 'net row, nothing listening → down');
} finally {
  for (const s of servers) await new Promise((r) => s.close(() => r()));
}
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
