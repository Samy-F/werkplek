import { Group, Session } from './model';

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A session that still carries the name of its starter ("Claude 2", "Claude 2 3") has no name of its own. */
export function isDefaultSessionName(s: Session): boolean {
  return s.name === s.starter || new RegExp(`^${escape(s.starter)} \\d+$`).test(s.name);
}

/** A loose task that was started with one click is called "Sessie 3" until its conversation has a title. */
export const isDefaultGroupName = (name: string): boolean => /^Sessie \d+$/.test(name);

/** What a list shows for a session: its own name, never the name of its starter. */
export function shownSessionName(s: Session): string { return isDefaultSessionName(s) ? 'Nieuwe sessie' : s.name; }

/**
 * Gives a session the title its agent gave the conversation, as long as the owner did not name it in the
 * Werkplek. A loose task takes the title of its first session too. Changes `g`; true when something changed.
 */
export function applyTitle(g: Group, key: string, title: string): boolean {
  const name = title.replace(/\s+/g, ' ').trim();
  const s = g.sessions.find(x => x.key === key);
  if (!name || !s) return false;
  let changed = false;
  if ((isDefaultSessionName(s) || s.name === s.autoName) && s.name !== name) { s.name = name; s.autoName = name; changed = true; }
  const first = g.sessions[0]?.key === key;
  if (first && g.todoId === null && (isDefaultGroupName(g.name) || g.name === g.autoName) && g.name !== name) { g.name = name; g.autoName = name; changed = true; }
  return changed;
}
