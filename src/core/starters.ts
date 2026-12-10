import * as fs from 'node:fs';
import * as path from 'node:path';
import { Kind, Session } from './model';
import { IS_WIN } from './platform';

/** One way to start a session. `resume` holds {id} where the conversation id goes. */
export interface Starter { name: string; kind: Kind; start: string; resume: string; }

/** Mac: sessions run in a login shell, so your own aliases and functions work in `werkplek.starters` too. */
const MAC_STARTERS: Starter[] = [
  { name: 'Claude', kind: 'claude', start: 'claude --dangerously-skip-permissions', resume: 'claude --dangerously-skip-permissions --resume {id}' },
  { name: 'Codex', kind: 'codex', start: 'codex --dangerously-bypass-approvals-and-sandbox', resume: 'codex --dangerously-bypass-approvals-and-sandbox resume {id}' },
  { name: 'Shell', kind: 'shell', start: '', resume: '' },
];

/** Windows: Claude Code as installed (claude.exe or the npm shim), and PowerShell. */
const WIN_STARTERS: Starter[] = [
  { name: 'Claude', kind: 'claude', start: 'claude --dangerously-skip-permissions', resume: 'claude --dangerously-skip-permissions --resume {id}' },
  { name: 'PowerShell', kind: 'shell', start: '', resume: '' },
];

export const DEFAULT_STARTERS: Starter[] = IS_WIN ? WIN_STARTERS : MAC_STARTERS;

/** The starter a plus uses without asking: the one the owner named, else the first. */
export function defaultStarter(starters: Starter[], wanted: string): Starter {
  return starters.find(s => s.name === wanted) ?? starters[0];
}

/**
 * Single-quoted: nothing inside is expanded or executed. zsh on a Mac; PowerShell on Windows, where a quote
 * is doubled and a double quote becomes a typographic one (Windows PowerShell 5 mangles " in arguments of programs).
 */
export function shellQuote(value: string, win = IS_WIN): string {
  if (win) return `'${value.replace(/["\u201c\u201d]/g, '\u201d').replace(/['\u2018\u2019]/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The same text for every session, so each agent asks to trust it only once. */
// On Windows Claude Code runs hooks in Git Bash: `bash` there, so the script needs no execute bit.
const REPORT = IS_WIN ? 'bash "$WERKPLEK_DATA_DIR/bin/report.sh"' : '"$WERKPLEK_DATA_DIR/bin/report.sh"';
const CLAUDE_EVENTS: [string, 'running' | 'waiting'][] = [
  ['SessionStart', 'waiting'], ['UserPromptSubmit', 'running'], ['PostToolUse', 'running'],
  ['Stop', 'waiting'], ['StopFailure', 'waiting'], ['Notification', 'waiting'],
];
const CODEX_EVENTS: [string, 'running' | 'waiting'][] = [
  ['SessionStart', 'waiting'], ['UserPromptSubmit', 'running'], ['PostToolUse', 'running'],
  ['PermissionRequest', 'waiting'], ['Stop', 'waiting'],
];

function writeIfChanged(file: string, content: string, mode?: number): void {
  let old: string | null = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  if (old !== content) fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

/**
 * Puts the hook script and the Claude hooks file in <dataDir>/bin: a path that stays the same when
 * the extension updates, so sessions that are already running keep reporting.
 */
export function installHooks(dataDir: string, resourcesDir: string): { script: string; claudeSettings: string; tmuxConfig: string; hostScript: string } {
  const bin = path.join(dataDir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(bin, 'report.sh');
  writeIfChanged(script, fs.readFileSync(path.join(resourcesDir, 'report.sh'), 'utf8'), 0o755);
  const claudeSettings = path.join(bin, 'claude-hooks.json');
  const hooks: Record<string, unknown> = {};
  for (const [event, status] of CLAUDE_EVENTS) hooks[event] = [{ hooks: [{ type: 'command', command: `${REPORT} ${status}` }] }];
  writeIfChanged(claudeSettings, JSON.stringify({ hooks }, null, 1) + '\n');
  const tmuxConfig = path.join(bin, 'tmux.conf');
  writeIfChanged(tmuxConfig, fs.readFileSync(path.join(resourcesDir, 'tmux.conf'), 'utf8'));
  // The session host (Windows): here too, so a host that runs keeps a script that does not move.
  const hostScript = path.join(bin, 'ptyhost.js');
  writeIfChanged(hostScript, fs.readFileSync(path.join(resourcesDir, 'ptyhost.js'), 'utf8'));
  return { script, claudeSettings, tmuxConfig, hostScript };
}

/** Codex takes hooks for one run as config overrides; ~/.codex/config.toml stays untouched. */
function codexHookFlags(): string {
  return CODEX_EVENTS.map(([event, status]) => {
    const command = `${REPORT} ${status}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `-c ${shellQuote(`hooks.${event}=[{hooks=[{type="command",command="${command}"}]}]`)}`;
  }).join(' ');
}

/** Only a plain id may be put on a command line. */
const safeId = (id: string | null): string | null => (id && /^[A-Za-z0-9._-]+$/.test(id) ? id : null);

/**
 * What an agent is told about the todo its task hangs on: background it knows from its first moment.
 * It is not a prompt: the agent still waits for the owner.
 */
export function todoContext(title: string, description?: string): string | null {
  const name = title.replace(/\s+/g, ' ').trim();
  if (!name) return null;
  const more = (description ?? '').trim().slice(0, 4000);
  return `Deze sessie hoort bij deze todo van de gebruiker (uit Todoist): "${name}".${more ? `\nBeschrijving van de todo:\n${more}` : ''}\nDit is achtergrond: begin er niet uit jezelf aan, wacht op wat de gebruiker vraagt.`;
}

/** Claude Code takes the todo as an addition to its system prompt (also on a resume: it is not kept with the conversation). */
const contextFlag = (context?: string | null): string => (context ? ` --append-system-prompt ${shellQuote(context)}` : '');

export function startCommand(st: Starter, s: Session, hooks: { claudeSettings: string }, context?: string | null): string {
  if (st.kind === 'shell' || !st.start) return '';
  if (st.kind === 'claude') {
    const id = safeId(s.agentId);
    return `${st.start}${id ? ` --session-id ${id}` : ''} --settings ${shellQuote(hooks.claudeSettings)}${contextFlag(context)}`;
  }
  return `${st.start} ${codexHookFlags()}`;
}

/**
 * Reopens the conversation and waits; nothing is ever sent to the agent. A conversation that was
 * never used does not exist for the agent ("No conversation found"), so it is started again.
 */
export function resumeCommand(st: Starter, s: Session, hooks: { claudeSettings: string }, used: boolean, context?: string | null): string {
  if (st.kind === 'shell' || !st.start) return '';
  const id = safeId(s.agentId);
  if (!id || !used || !st.resume.includes('{id}')) return startCommand(st, { ...s, agentId: id }, hooks, context);
  const base = st.resume.replace('{id}', id);
  return st.kind === 'claude' ? `${base} --settings ${shellQuote(hooks.claudeSettings)}${contextFlag(context)}` : `${base} ${codexHookFlags()}`;
}

/** What a session gets on top of the clean environment. Never a token. */
export function sessionEnv(s: Session, dataDir: string): Record<string, string> {
  return { WERKPLEK_KEY: s.key, WERKPLEK_DATA_DIR: dataDir };
}
