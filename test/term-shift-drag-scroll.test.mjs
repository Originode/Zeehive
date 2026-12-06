// SHIFT+DRAG THAT SCROLLS — the operator could not highlight text longer than the terminal screen.
//
// A zee terminal runs under tmux on the alt screen, so the browser engine holds only the visible
// rows and a browser Shift+drag selection cannot scroll. termDragSelect.js forwards Shift+drag to
// tmux as a plain SGR drag (tmux selects in copy-mode and auto-scrolls at the edges / on the wheel),
// and reads the copied text back off the stream as OSC 52. This pins both halves without a browser;
// the tmux side (edge autoscroll + wheel + OSC 52 on release) was exercised against a real tmux 3.3a.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { attachShiftDragToPty, createTermStreamWatch, decodeOsc52 } from '../web/src/termDragSelect.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(resolve(here, rel), 'utf8');

let failures = 0;
const ok = (cond, msg) => { console.log(`  ${cond ? '✓' : '✗ FAIL'} ${msg}`); if (!cond) failures++; };

class FakeTarget {
  constructor() { this._ = new Map(); }
  addEventListener(type, fn) { if (!this._.has(type)) this._.set(type, new Set()); this._.get(type).add(fn); }
  removeEventListener(type, fn) { this._.get(type)?.delete(fn); }
  count(type) { return this._.get(type)?.size || 0; }
  fire(type, props = {}) {
    const ev = { button: 0, shiftKey: false, clientX: 0, clientY: 0, deltaY: 0, prevented: 0, stopped: 0,
      preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; }, ...props };
    for (const fn of [...(this._.get(type) || [])]) fn(ev);
    return ev;
  }
}
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

// 10px cells, 80×24 grid with its top-left at (0,0).
const mk = ({ mouse = true } = {}) => {
  const el = new FakeTarget(), doc = new FakeTarget(), sent = [];
  const off = attachShiftDragToPty(el, {
    sendData: (d) => sent.push(d), mouseOn: () => mouse, doc,
    grid: () => ({ cols: 80, rows: 24 }),
    cellAt: (x, y) => ({ col: x / 10 + 1, row: y / 10 + 1 }),
  });
  return { el, doc, sent, off };
};

console.log('\n── Shift+drag becomes a plain SGR drag to tmux ──');
{
  const { el, doc, sent, off } = mk();
  const down = el.fire('mousedown', { shiftKey: true, clientX: 45, clientY: 145 });
  ok(down.prevented === 1 && down.stopped === 1, 'the press is swallowed so the engine does not start its own selection');
  ok(sent.length === 0, 'nothing is sent on press alone (a shift+click stays a click)');
  doc.fire('mousemove', { clientX: 45, clientY: 90 });
  ok(sent[0] === '\x1b[<0;5;15M', `press at the drag origin, Shift bit stripped (got ${JSON.stringify(sent[0])})`);
  ok(sent[1] === '\x1b[<32;5;10M', `motion with button 1 held (got ${JSON.stringify(sent[1])})`);
  doc.fire('mousemove', { clientX: 45, clientY: -300 });   // far past the top of the terminal
  ok(sent[2] === '\x1b[<32;5;1M', `past the top edge clamps to row 1 — where tmux auto-scrolls (got ${JSON.stringify(sent[2])})`);
  doc.fire('mousemove', { clientX: 46, clientY: -310 });
  ok(sent[3] === '\x1b[<32;5;1M', 'motion ON the edge row is still sent (each one scrolls tmux a line)');
  const w = el.fire('wheel', { deltaY: -100, clientX: 45, clientY: 5 });
  ok(sent[4] === '\x1b[<64;5;1M' && w.prevented === 1, 'the wheel mid-drag scrolls tmux history (unmodified wheel-up)');
  doc.fire('mouseup', { clientX: 45, clientY: 5 });
  ok(sent[5] === '\x1b[<0;5;1m', `release (lowercase m) → tmux copies the selection (got ${JSON.stringify(sent[5])})`);
  ok(doc.count('mousemove') === 0 && doc.count('mouseup') === 0, 'document listeners are removed after the drag');
  const n = sent.length;
  el.fire('wheel', { deltaY: -100 });
  ok(sent.length === n, 'a wheel with no drag in progress is left to the engine');
  off();
  ok(el.count('mousedown') === 0 && el.count('wheel') === 0, 'detach removes the host listeners');
}

console.log('\n── left alone when it is not a tmux-owned Shift+drag ──');
{
  const { el, sent } = mk();
  const ev = el.fire('mousedown', { shiftKey: false, clientX: 10, clientY: 10 });
  ok(ev.prevented === 0 && sent.length === 0, 'a plain drag still goes to the engine/app untouched');
  const r = el.fire('mousedown', { shiftKey: true, button: 2 });
  ok(r.prevented === 0, 'a right button is not ours');
}
{
  const { el, sent } = mk({ mouse: false });
  const ev = el.fire('mousedown', { shiftKey: true, clientX: 10, clientY: 10 });
  ok(ev.prevented === 0 && sent.length === 0, 'no mouse tracking (plain shell): the engine keeps its own Shift+drag selection');
}
{
  const { el, doc, sent } = mk();
  el.fire('mousedown', { shiftKey: true, clientX: 10, clientY: 10 });
  doc.fire('mousemove', { clientX: 11, clientY: 11 });
  doc.fire('mouseup', { clientX: 11, clientY: 11 });
  ok(sent.length === 0, 'a shift+click inside the slop sends no press/release to tmux');
}

console.log('\n── OSC 52 from tmux lands in the clipboard sink ──');
{
  ok(decodeOsc52(';' + b64('hello')) === 'hello', 'tmux shape "52;;<b64>" decodes');
  ok(decodeOsc52('c;' + b64('naïve → ok')) === 'naïve → ok', 'UTF-8 survives');
  ok(decodeOsc52('c;?') === null, 'a clipboard QUERY is not a copy');

  const got = [];
  const w = createTermStreamWatch({ onClipboard: (t) => got.push(t) });
  const long = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n');
  w.feed(`before\x1b]52;;${b64(long)}\x07after`);
  ok(got.length === 1 && got[0] === long, 'BEL-terminated OSC 52 in a string chunk → the full long text');

  const seq = new TextEncoder().encode(`x\x1b]52;c;${b64('split me')}\x1b\\y`);
  for (const cut of [1, 2, 3, 5, 9, seq.length - 1]) {
    const g = [];
    const ww = createTermStreamWatch({ onClipboard: (t) => g.push(t) });
    ww.feed(seq.subarray(0, cut)); ww.feed(seq.subarray(cut));
    ok(g.length === 1 && g[0] === 'split me', `ST-terminated, byte chunks split at ${cut}`);
  }
  w.feed(new TextEncoder().encode('plain output, no escapes'));
  ok(got.length === 1, 'ordinary output fires nothing');
}

console.log('\n── mouse-tracking modes are tracked off the stream (wterm has no API for it) ──');
{
  const w = createTermStreamWatch();
  ok(w.mouseOn() === false, 'off by default');
  w.feed('\x1b[?1000h\x1b[?1002h\x1b[?1006h');
  ok(w.mouseOn() === true, 'tmux `mouse on` (1000/1002 h) → on');
  w.feed('\x1b[?10'); w.feed('02l');
  ok(w.mouseOn() === false, 'a mode reset split across chunks → off');
  w.feed(new TextEncoder().encode('\x1b[?1000;1006h'));
  ok(w.mouseOn() === true, 'combined params in a byte chunk → on');
}

console.log('\n── wired into both engines and the zee terminal ──');
{
  const host = read('../web/src/termHost.js');
  ok((host.match(/attachShiftDragToPty\(el,/g) || []).length === 2, 'termHost attaches the drag forwarder for xterm AND wterm');
  ok((host.match(/watch\.feed\(data\)/g) || []).length === 2, 'both engines feed the stream watcher on write');
  ok(/detachDrag\?\.\(\)/.test(host), 'dispose detaches it');
  const zt = read('../web/src/ZeeTerminal.jsx');
  ok(/onClipboard:\s*\(t\)\s*=>\s*capture\(t\)/.test(zt), 'ZeeTerminal routes copied text into the 📋 tray');
}

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nall passed');
