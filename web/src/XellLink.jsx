import React from 'react';

// A XELL NAME YOU CAN CLICK — on every land / ship / seed / prod-bind card.
//
// The gate cards name the xell that is asking ("nimble-meadow-1154e6 wants to ship …") and, until
// this, that name was plain bold text: a human had to go and find the hexagon by eye. Clicking it now
// FOCUSES that xell — on the console, the honeycomb drills to the xell's level and blooms its flower;
// on /m, the xell's detail opens.
//
// The cards render in several places (the panels, the waiting-on-you bar, /m), and threading a
// callback through each would be a prop chain per card. So the console default is a window event,
// FOCUS_XELL_EVENT, that App.jsx listens for once; a surface with its own notion of "open" (MobileChat)
// passes `onOpen` instead. The payload is { id, slug } — a ship payload's commit rows carry only a
// slug, so the listener resolves by id first and falls back to the slug.
export const FOCUS_XELL_EVENT = 'zeehive:focus-xell';

export function focusXell({ id = null, slug = null } = {}) {
  if (!id && !slug) return;
  window.dispatchEvent(new CustomEvent(FOCUS_XELL_EVENT, { detail: { id, slug } }));
}

export default function XellLink({ id = null, slug = null, onOpen = null, fallback = 'unknown xell',
                                   className = '' }) {
  if (!id && !slug) return <b>{fallback}</b>;
  const open = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (onOpen) onOpen({ id, slug }); else focusXell({ id, slug });
  };
  return (
    <button type="button" className={`xell-link ${className}`.trim()} data-testid="xell-link"
            title={`Show ${slug || 'this xell'}${onOpen ? '' : ' on the honeycomb'}`} onClick={open}>
      {slug || fallback}
    </button>
  );
}
