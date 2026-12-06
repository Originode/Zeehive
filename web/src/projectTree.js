// PROJECT TREE — the project list/selector draws a SUB-PROJECT under its parent.
//
// listProjects returns the flat rows (each carrying parent_project_id, migration 263) in created
// order. This turns that list into rows carrying a DEPTH, so a selector can indent a child under
// the project that owns it. It is pure data — no React, no fetch — because two surfaces read it
// (the header's project switcher and the phone's project picker) and because a rule about what a
// list looks like should be testable without a browser.
//
// Two deliberate degradations, both in the "never lose a project" direction:
//   * a row whose parent is NOT in the list (a stale refresh, a filtered list) is drawn at the top
//     level rather than vanishing — an unlabelled project in the selector beats a missing one;
//   * a stored loop cannot happen (263 refuses cycles, and its trigger has the last word), but if
//     one ever were forced in from outside, the walk terminates: each project is emitted at most
//     once, and anything unreachable is appended at the top level.
export function projectTreeRows(projects = []) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const parentOf = (p) => (p.parent_project_id && byId.has(p.parent_project_id) ? p.parent_project_id : null);

  const children = new Map();
  const roots = [];
  for (const p of projects) {
    const pid = parentOf(p);
    if (!pid) { roots.push(p); continue; }
    if (!children.has(pid)) children.set(pid, []);
    children.get(pid).push(p);
  }

  const rows = [];
  const seen = new Set();
  const walk = (list, depth) => {
    for (const p of list) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      rows.push({ project: p, depth });
      walk(children.get(p.id) || [], depth + 1);
    }
  };
  walk(roots, 0);
  for (const p of projects) if (!seen.has(p.id)) rows.push({ project: p, depth: 0 });
  return rows;
}

// The label one nested <option> carries: an indented child name under its parent's row. The indent
// uses NON-BREAKING spaces (U+00A0) on purpose: an <option> collapses runs of ordinary
// whitespace, so a plain-space indent would disappear and the child would look top-level again.
export function projectTreeLabel(row) {
  return `${row.depth ? '  '.repeat(row.depth) + '↳ ' : ''}${row.project?.name || '—'}`;
}
