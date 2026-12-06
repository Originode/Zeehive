// MOBILE TOUCH test — the console on a PHONE: copyable terminals, a terminal that scrolls under a
// finger, and a honeycomb that answers a tap.
//
// Reported from a phone: "use wterm for terminals so I can copy-paste; in the full-screen terminal
// allow scrolling; in the honeycomb I can't click anything — some overlay eats the taps". Pins:
//   1. termPref.isMobileTerm / getTermEngine — a phone (the /m view, or a coarse-only pointer) always
//      opens wterm (DOM text a long-press can select), whatever the stored desktop choice; a desktop
//      (or a touch laptop that also has a fine pointer) keeps the stored preference.
//   2. termHost (wterm) — a one-finger SWIPE scrolls: DOM history first, else SGR wheel steps to the
//      PTY (tmux on the alt screen has no DOM history); a LONG-PRESS is left to the browser's text
//      selection; the host is touch-action:none so no native pan starts first.
//   3. HiveCanvas — a TAP is a click even when the fingertip drifts a few px (the old 4px mouse
//      threshold turned every real tap into a micro-pan, which is what read as "an overlay"), and a
//      touch never leaves a hover tooltip pinned over the hexes after the finger lifts.
//   4. the full-screen terminal follows the dynamic viewport (100dvh) and its footer speaks touch.
// Behaviour of (2) and (3) was exercised in headless Chromium with Pixel-7 touch emulation when this
// landed; this file is the no-browser regression net (termPref is run for real with a fake window).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(resolve(here, rel), 'utf8');
let failures = 0;
const ok = (cond, msg) => { console.log(`  ${cond ? '✓' : '✗ FAIL'} ${msg}`); if (!cond) failures++; };

// ── 1. termPref with a fake browser ──
console.log('\n── termPref: phones always get wterm ──');
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
const env = { path: '/', coarse: false, fine: true };
globalThis.window = {
  get location() { return { pathname: env.path }; },
  matchMedia: (q) => ({ matches: q === '(pointer: coarse)' ? env.coarse : q === '(any-pointer: fine)' ? env.fine : false }),
};
const pref = await import(resolve(here, '../web/src/termPref.js'));
ok(typeof pref.isMobileTerm === 'function', 'termPref exports isMobileTerm');
pref.setTermEngine('xterm');
ok(pref.getTermEngine() === 'xterm', 'desktop: the stored choice (xterm) is honoured');
env.path = '/m/zeehive';
ok(pref.isMobileTerm() && pref.getTermEngine() === 'wterm', 'the /m mobile view opens wterm even with xterm stored');
env.path = '/m';
ok(pref.getTermEngine() === 'wterm', 'bare /m too');
env.path = '/mardale';
ok(pref.getTermEngine() === 'xterm', 'a project named m… is not the mobile view');
env.path = '/'; env.coarse = true; env.fine = false;
ok(pref.getTermEngine() === 'wterm', 'a finger-only device (coarse, no fine pointer) opens wterm on the console too');
env.fine = true;
ok(pref.getTermEngine() === 'xterm', 'a touch laptop that also has a mouse keeps the stored choice');
delete globalThis.window;
ok(pref.isMobileTerm() === false, 'no window (node) → not a phone, never throws');

// ── 2. termHost touch scroll ──
console.log('\n── termHost: swipe scrolls, long-press selects ──');
const host = read('../web/src/termHost.js');
const css = read('../web/src/styles.css');
ok(/addEventListener\('touchmove', onTouchMove, \{ passive: false \}\)/.test(host), 'wterm host listens to touchmove non-passively (it must preventDefault)');
ok(/LONG_PRESS_MS/.test(host) && /'select'/.test(host), 'a held finger becomes a selection, not a scroll');
ok(/el\.scrollTop = Math\.max\(0, Math\.min\(maxScroll/.test(host), 'a swipe scrolls the DOM history first');
ok(/wheelToPty\(Math\.min\(12, steps\), tg\.acc > 0/.test(host), '…and hands whole rows to the PTY as wheel steps (finger down = wheel up)');
ok(/removeEventListener\('touchmove', onTouchMove\)/.test(host), 'touch listeners are removed on dispose');
const wtermRule = css.slice(css.indexOf('.term-wterm-host.wterm {'), css.indexOf('}', css.indexOf('.term-wterm-host.wterm {')));
ok(/touch-action: none/.test(wtermRule), 'the wterm host is touch-action:none so no native pan pre-empts the handler');

// ── 3. HiveCanvas tap slop ──
console.log('\n── HiveCanvas: a wobbly tap is still a click ──');
const hive = read('../web/src/hive/HiveCanvas.jsx');
const slop = Number((hive.match(/const TOUCH_TAP_SLOP = (\d+)/) || [])[1]);
ok(slop >= 10, `touch tap slop is generous (${slop}px)`);
ok(/const MOUSE_TAP_SLOP = 4;/.test(hive), 'the mouse keeps its tight 4px threshold');
ok(/d\.touch \? TOUCH_TAP_SLOP : MOUSE_TAP_SLOP/.test(hive), 'the pan threshold depends on the pointer type');
ok(/touch: e\.pointerType === 'touch'/.test(hive), 'the press records whether it is a finger');
ok(/if \(e\.pointerType === 'touch'\) \{\s*hideXellTooltip\(\);/.test(hive), 'a lifted finger clears the hover tooltips');

// ── 4. full-screen terminal on a phone ──
console.log('\n── full-screen terminal ──');
ok(/@supports \(height: 100dvh\) \{ \.term\.full, \.zeeterm\.full \{ height: 100dvh/.test(css), 'fullscreen follows the dynamic viewport');
const zee = read('../web/src/ZeeTerminal.jsx');
ok(/isMobileTerm\(\)/.test(zee) && /data-testid="term-mobile-hint"/.test(zee), 'the footer tells a phone: swipe to scroll, long-press to copy');

console.log(failures === 0 ? '\nALL PASSED ✓' : `\n${failures} FAILURE(S) ✗`);
process.exit(failures ? 1 : 0);
