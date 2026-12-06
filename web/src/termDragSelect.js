// SHIFT+DRAG THAT SCROLLS — selecting text longer than the screen in an in-house terminal.
//
// The problem: a cxell zee terminal runs inside tmux, fullscreen on the ALT screen, so the
// browser engine (xterm or wterm) holds only the visible rows. Everything that scrolled off lives
// in tmux's history. A browser selection (Shift+drag, which bypasses tmux mouse mode) can only
// ever cover what is on screen: dragging past the edge does not scroll, because there is nothing
// in the engine to scroll to. Long output could not be highlighted.
//
// The fix has two halves:
//   1. attachShiftDragToPty — while the app has mouse tracking on (tmux `mouse on`), a Shift+drag
//      is forwarded to the PTY as a PLAIN SGR drag (the Shift bit stripped). tmux turns that into a
//      copy-mode selection, which auto-scrolls when the pointer sits on/past the top or bottom
//      row, and a wheel turned mid-drag scrolls the history with the selection following.
//   2. createTermStreamWatch — on release tmux copies the selection and, because the client's
//      TERM is xterm*, sends it back down the wire as OSC 52 (set-clipboard external, tmux's
//      default). Neither engine handles OSC 52, so we read it off the byte stream ourselves and
//      hand the text to the caller (the 📋 tray + OS clipboard). The same watcher tracks the
//      DEC mouse-tracking modes for wterm, which does not expose them.
//
// With no mouse tracking (a plain shell, psql without tmux) Shift+drag is left alone, so the
// engine's own selection works exactly as before.

const MOUSE_MODES = new Set(['9', '1000', '1001', '1002', '1003']);
const MAX_CARRY = 4 * 1024 * 1024;   // an unterminated OSC never grows without bound

// Decode an OSC 52 body ("<selection>;<base64>") to text. A query ("?") or junk → null.
export function decodeOsc52(body) {
  const semi = body.indexOf(';');
  if (semi < 0) return null;
  const b64 = body.slice(semi + 1).replace(/\s+/g, '');
  if (!b64 || b64 === '?') return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch { return null; }
}

const latin1 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
};

// Watch the PTY → engine byte stream. Feed every chunk (string or Uint8Array) BEFORE the engine
// writes it; it never alters the chunk. Sequences split across chunks are carried over.
export function createTermStreamWatch({ onClipboard } = {}) {
  let carry = '';
  let mouse = false;
  const feed = (chunk) => {
    if (chunk == null) return;
    if (typeof chunk !== 'string') {
      if (!carry && chunk.indexOf(0x1b) === -1) return;   // the common case: nothing to look at
      chunk = latin1(chunk);
    } else if (!carry && chunk.indexOf('\x1b') === -1) return;
    let s = carry + chunk;
    carry = '';
    let i = 0;
    while ((i = s.indexOf('\x1b', i)) !== -1) {
      const rest = s.length - i;
      if (rest < 2) { carry = s.slice(i); break; }
      const k = s[i + 1];
      if (k === '[') {
        // CSI ? Pm h|l — DEC private modes; we only care about mouse tracking.
        const m = /^\x1b\[\?([\d;]*)([hl])/.exec(s.slice(i, i + 64));
        if (m) {
          for (const p of m[1].split(';')) if (MOUSE_MODES.has(p)) mouse = m[2] === 'h';
          i += m[0].length; continue;
        }
        // Possibly a mode sequence cut at the chunk boundary.
        if (/^\x1b\[\??[\d;]*$/.test(s.slice(i))) { carry = s.slice(i); break; }
        i += 2; continue;
      }
      if (k === ']') {
        if (rest < 5) { if ('\x1b]52;'.startsWith(s.slice(i))) carry = s.slice(i); break; }
        if (s.startsWith('\x1b]52;', i)) {
          const start = i + 5;
          const bel = s.indexOf('\x07', start);
          const st = s.indexOf('\x1b\\', start);
          const end = bel === -1 ? st : st === -1 ? bel : Math.min(bel, st);
          if (end === -1) {
            const tail = s.slice(i);
            if (tail.length <= MAX_CARRY) carry = tail;
            break;
          }
          const text = decodeOsc52(s.slice(start, end));
          if (text != null && onClipboard) { try { onClipboard(text); } catch { /* caller's problem */ } }
          i = end + (end === bel ? 1 : 2);
          continue;
        }
      }
      i += 1;
    }
  };
  return { feed, mouseOn: () => mouse };
}

// Forward Shift+drag (and the wheel during it) to the PTY as an unmodified SGR mouse drag while
// the app owns the mouse. `cellAt(x, y)` → { col, row } 1-based and UNCLAMPED (it may be outside
// the grid when the pointer is past an edge); `grid()` → { cols, rows }. `doc` is the document the
// move/up listeners go on (the pointer leaves the terminal mid-drag). Returns a detach function.
export function attachShiftDragToPty(el, { sendData, mouseOn, cellAt, grid, doc = globalThis.document } = {}) {
  if (!el || !sendData) return () => {};
  const SLOP = 3;   // px of travel before a press becomes a drag (a shift+click stays a click)
  let drag = null;  // { x0, y0, started, col, row }

  const clampCell = (x, y) => {
    const { cols = 80, rows = 24 } = grid() || {};
    const c = cellAt(x, y) || { col: 1, row: 1 };
    return {
      col: Math.max(1, Math.min(cols, Math.floor(c.col) || 1)),
      row: Math.max(1, Math.min(rows, Math.floor(c.row) || 1)),
    };
  };
  const sgr = (btn, { col, row }, up = false) => `\x1b[<${btn};${col};${row}${up ? 'm' : 'M'}`;

  const onDown = (e) => {
    if (e.button !== 0 || !e.shiftKey) return;
    let on = false;
    try { on = !!mouseOn(); } catch { /* torn down */ }
    if (!on) return;   // no app owns the mouse: the engine's own Shift+drag selection stands
    e.preventDefault();
    e.stopPropagation();
    drag = { x0: e.clientX, y0: e.clientY, started: false, ...clampCell(e.clientX, e.clientY) };
    doc?.addEventListener('mousemove', onMove, true);
    doc?.addEventListener('mouseup', onUp, true);
  };
  const onMove = (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    if (!drag.started) {
      if (Math.abs(e.clientX - drag.x0) < SLOP && Math.abs(e.clientY - drag.y0) < SLOP) return;
      drag.started = true;
      sendData(sgr(0, drag));   // the press, at where the drag began
    }
    const c = clampCell(e.clientX, e.clientY);
    // On the edge row tmux keeps scrolling while the button is held; every motion there also
    // moves it one line, so a jiggle at the edge scrolls faster.
    if (c.col !== drag.col || c.row !== drag.row || c.row === 1 || c.row === (grid()?.rows || 24)) {
      drag.col = c.col; drag.row = c.row;
      sendData(sgr(32, c));    // motion with button 1 held
    }
  };
  const end = () => {
    doc?.removeEventListener('mousemove', onMove, true);
    doc?.removeEventListener('mouseup', onUp, true);
    drag = null;
  };
  const onUp = (e) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    if (drag.started) sendData(sgr(0, clampCell(e.clientX, e.clientY), true));   // release → tmux copies
    end();
  };
  // The wheel mid-drag scrolls tmux's history; the selection end follows the pointer.
  const onWheel = (e) => {
    if (!drag?.started) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.deltaY) return;
    sendData(sgr(e.deltaY < 0 ? 64 : 65, clampCell(e.clientX, e.clientY)));
  };

  el.addEventListener('mousedown', onDown, true);
  el.addEventListener('wheel', onWheel, { capture: true, passive: false });
  return () => {
    end();
    try { el.removeEventListener('mousedown', onDown, true); } catch { /* */ }
    try { el.removeEventListener('wheel', onWheel, { capture: true }); } catch { /* */ }
  };
}
