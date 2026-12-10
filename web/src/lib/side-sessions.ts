// Sessions drawn under the session that started them while staying sessions of their own (#5935): a Claude desktop
// app's side chat, /btw question or spawned session names its parent in `parent_agent_id` (docs/protocol/protocol.md
// "Session hierarchy"). Unlike a folded child (lib/child-sessions.ts) it keeps its row, its state and its place in every
// count; the lists only move it under its parent, a level in. This module is the arrangement, for any row type.

import type { Session } from "./types";

/** Sidebar-only nesting: nest real side/fork conversations under their listed parent while keeping
 *  internal subagents (`is_subagent`) folded inside the parent chat view rather than cluttering the sidebar.
 *  Filtered-out parents never swallow visible rows. */
export function sidebarSessionChildren(listed: Session[], raw: readonly Session[]) {
  const key = (s: Session) => `${s.machine_id}/${s.session_id}`;
  const visible = new Set(listed.map(key));
  const isSideChild = (s: Session) => !s.is_subagent && (s.folded_as === "side" || Boolean(s.parent_agent_id));
  const rows = new Map(
    raw.filter((s) => !s.archived && !s.assistant && isSideChild(s)).map((s) => [key(s), s]),
  );
  for (const s of listed) rows.set(key(s), s);
  const tree = nestUnderParents([...rows.values()], key, (s) => {
    if (s.is_subagent) return undefined;
    const parent = s.folded_as === "side" ? s.folded_under || s.parent_agent_id : s.parent_agent_id;
    return parent ? `${s.machine_id}/${parent}` : undefined;
  });
  const children = new Map<string, Session[]>();
  const nested = new Set<string>();
  let parent: string | undefined;
  for (const s of tree.rows) {
    if (!tree.nested.has(s)) {
      parent = visible.has(key(s)) ? key(s) : undefined;
    } else if (parent) {
      const list = children.get(parent) ?? [];
      list.push(s);
      children.set(parent, list);
      nested.add(key(s));
    }
  }
  return { roots: listed.filter((s) => !nested.has(key(s))), children };
}

export interface Nested<T> {
  /** The rows in the order to draw them: each group where its most recent member was, its top first, then the rest. */
  rows: readonly T[];
  /** The rows drawn a level in, under their group's top. */
  nested: ReadonlySet<T>;
  /** Each row's group's most recent member (the first of `rows` given): the row that places the group. */
  lead: ReadonlyMap<T, T>;
}

/**
 * Arranges `rows` (newest first, as a list sorts them) so each row whose parent is among them comes under that parent.
 * A row nests under its topmost ancestor in `rows`, one level in whatever its depth; a row whose parent is not in
 * `rows` (another page, another filter, not listed) stays where it is; a loop links nothing. A group sits where its most
 * recent member was: the top first, then its other members in their own order. Nothing is added or left out, so every
 * count over the rows stays the same. `parentKey` gives the key of a row's parent as `key` gives a row's.
 */
export function nestUnderParents<T>(rows: readonly T[], key: (row: T) => string, parentKey: (row: T) => string | undefined): Nested<T> {
  const byKey = new Map<string, T>();
  for (const row of rows) byKey.set(key(row), row);
  const topOf = (row: T): T => {
    const seen = new Set([key(row)]);
    let at = row;
    for (;;) {
      const up = parentKey(at);
      const parent = up === undefined ? undefined : byKey.get(up);
      if (parent === undefined) return at;
      const k = key(parent);
      if (seen.has(k)) return row; // a loop: the row stays a top of its own
      seen.add(k);
      at = parent;
    }
  };
  const groups = new Map<T, T[]>(); // top → its members in list order, the top among them; insertion order places groups
  let moved = false;
  for (const row of rows) {
    const top = topOf(row);
    if (top !== row) moved = true;
    const members = groups.get(top);
    if (members) members.push(row);
    else groups.set(top, [row]);
  }
  const lead = new Map<T, T>();
  if (!moved) {
    for (const row of rows) lead.set(row, row);
    return { rows, nested: new Set(), lead };
  }
  const out: T[] = [];
  const nested = new Set<T>();
  for (const [top, members] of groups) {
    const first = members[0];
    out.push(top);
    lead.set(top, first);
    for (const row of members) {
      if (row === top) continue;
      out.push(row);
      nested.add(row);
      lead.set(row, first);
    }
  }
  return { rows: out, nested, lead };
}
