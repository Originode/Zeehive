// ── THE SHARED CLIPBOARD: chat → full-screen terminal, across browser tabs ──
//
// The /m chat and its ⛶ full-screen terminal live in DIFFERENT tabs, and on a phone the OS clipboard
// is the one door between them that does not work: a plain-http webapp may not READ it at all
// (navigator.clipboard.readText needs a secure context), and long-pressing inside an xterm canvas
// offers no paste. So the chat's 📋 buttons ALSO write the text here — localStorage, same origin —
// and the terminal's 📋 tray picks it up live (the `storage` event fires in every OTHER tab), ready
// for ⇥ paste → terminal. The OS clipboard is still written as well, best-effort.
//
// Pure apart from the storage it is handed, so test/mobile-list.test.mjs runs it with a fake.
export const SHARED_CLIP_KEY = 'zeehive.sharedClip';
export const SHARED_CLIP_MAX = 64 * 1024;   // a clip is a message or a chat, not a file — bound it

const store = (s) => s ?? (typeof localStorage !== 'undefined' ? localStorage : null);

export function writeSharedClip(text, { storage = null, now = Date.now() } = {}) {
  const t = String(text ?? '').slice(0, SHARED_CLIP_MAX);
  if (!t.trim()) return null;
  const rec = { text: t, at: now };
  try { store(storage)?.setItem(SHARED_CLIP_KEY, JSON.stringify(rec)); } catch { /* quota / private mode */ }
  return rec;
}

export function parseSharedClip(raw) {
  try {
    const r = JSON.parse(raw || 'null');
    return r && typeof r.text === 'string' && r.text ? { text: r.text, at: Number(r.at) || 0 } : null;
  } catch { return null; }
}

export const readSharedClip = ({ storage = null } = {}) => {
  try { return parseSharedClip(store(storage)?.getItem(SHARED_CLIP_KEY)); } catch { return null; }
};

// Calls back with { text, at } whenever ANOTHER tab writes a clip. Returns the unsubscribe.
export function onSharedClip(cb) {
  if (typeof window === 'undefined') return () => {};
  const h = (e) => { if (e.key === SHARED_CLIP_KEY) { const r = parseSharedClip(e.newValue); if (r) cb(r); } };
  window.addEventListener('storage', h);
  return () => window.removeEventListener('storage', h);
}

// A chat transcript as plain text a terminal can take: one "who: text" block per message, oldest
// first. Thinking is left out unless asked for — it is the zee's scratch, not the conversation.
export function chatTranscript(items, { thinking = false } = {}) {
  return (items || [])
    .filter((it) => it && it.body && (thinking || !it.think))
    .map((it) => `${it.think ? 'zee (thinking)' : it.mine ? 'you' : (it.actor || 'zee')}: ${String(it.body).trim()}`)
    .join('\n\n');
}

// Best-effort OS clipboard write that works on a plain-http origin too (execCommand fallback).
export function copyToOs(text) {
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch { /* nothing more to try */ }
  };
  try {
    const p = navigator.clipboard?.writeText?.(text);
    if (p?.catch) p.catch(fallback); else if (!p) fallback();
  } catch { fallback(); }
}
