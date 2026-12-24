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

/** The setting werkplek.defaultStarter when it is left empty: the first starter. */
export const FALLBACK_STARTER = '';

/** The starter a plus uses without asking: the one the owner named, else the first. */
export function defaultStarter(starters: Starter[], wanted: string): Starter {
  return starters.find(s => s.name === wanted) ?? starters[0];
}

/** The Claude accounts: every starter of kind claude (each with its own config dir). */
export function accounts(starters: Starter[]): Starter[] { return starters.filter(s => s.kind === 'claude'); }

/**
 * The starter a new session gets without asking: the werkblad's account, else the project's, else the
 * owner's default. A name that no longer exists is skipped.
 */
export function chooseStarter(starters: Starter[], wanted: { sheet?: string | null; project?: string | null; global: string }): { starter: Starter; from: 'sheet' | 'project' | 'global' } {
  const find = (name?: string | null): Starter | undefined => (name ? starters.find(s => s.name === name) : undefined);
  const sheet = find(wanted.sheet);
  if (sheet) return { starter: sheet, from: 'sheet' };
  const project = find(wanted.project);
  if (project) return { starter: project, from: 'project' };
  return { starter: defaultStarter(starters, wanted.global), from: 'global' };
}

/**
 * Single-quoted: nothing inside is expanded or executed. zsh on a Mac; PowerShell on Windows, where a quote
 * is doubled (also the four typographic ones PowerShell reads as a quote) and a double quote becomes a
 * typographic one (Windows PowerShell 5 mangles " in arguments of programs).
 */
export function shellQuote(value: string, win = IS_WIN): string {
  if (win) return `'${value.replace(/["\u201c\u201d]/g, '\u201d').replace(/['\u2018\u2019\u201a\u201b]/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * What a hook runs to report its session's status. The same text for every session, so each agent asks to
 * trust it only once. On a Mac the hook script, found through the session's own variable. On Windows the
 * PowerShell twin of that script (report.ps1) by its full path: Claude Code runs hooks there in Git Bash or,
 * without Git, in PowerShell, and this one line is right in both (no variable to expand, no bash needed).
 */
export function reportCommand(binDir: string, win = IS_WIN): string {
  if (!win) return '"$WERKPLEK_DATA_DIR/bin/report.sh"';
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(binDir, 'report.ps1').replace(/\\/g, '/')}"`;
}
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
export function installHooks(dataDir: string, resourcesDir: string, win = IS_WIN): { script: string; claudeSettings: string; tmuxConfig: string; sleepScript: string; hostScript: string } {
  const bin = path.join(dataDir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(bin, 'report.sh');
  writeIfChanged(script, fs.readFileSync(path.join(resourcesDir, 'report.sh'), 'utf8'), 0o755);
  const claudeSettings = path.join(bin, 'claude-hooks.json');
  const hooks: Record<string, unknown> = {};
  for (const [event, status] of CLAUDE_EVENTS) hooks[event] = [{ hooks: [{ type: 'command', command: `${reportCommand(bin, win)} ${status}` }] }];
  // The same script for PowerShell: what the hooks run on Windows.
  writeIfChanged(path.join(bin, 'report.ps1'), fs.readFileSync(path.join(resourcesDir, 'report.ps1'), 'utf8'));
  writeIfChanged(claudeSettings, JSON.stringify({ hooks }, null, 1) + '\n');
  const tmuxConfig = path.join(bin, 'tmux.conf');
  writeIfChanged(tmuxConfig, fs.readFileSync(path.join(resourcesDir, 'tmux.conf'), 'utf8'));
  // The sleeper of a session that sleeps (core/sleep.ts): also on a path that survives an update of the extension.
  const sleepScript = path.join(bin, 'sleep.sh');
  writeIfChanged(sleepScript, fs.readFileSync(path.join(resourcesDir, 'sleep.sh'), 'utf8'), 0o755);
  // The session host (Windows): here too, so a host that runs keeps a script that does not move.
  const hostScript = path.join(bin, 'ptyhost.js');
  writeIfChanged(hostScript, fs.readFileSync(path.join(resourcesDir, 'ptyhost.js'), 'utf8'));
  return { script, claudeSettings, tmuxConfig, sleepScript, hostScript };
}

/** Codex takes hooks for one run as config overrides; ~/.codex/config.toml stays untouched. */
function codexHookFlags(binDir: string): string {
  // Windows: the PowerShell quoting above cannot carry this TOML (it needs plain double quotes). Codex is then
  // followed through its own session files (core/codex.ts), as while its hooks are not trusted yet.
  if (IS_WIN) return '';
  return CODEX_EVENTS.map(([event, status]) => {
    const command = `${reportCommand(binDir)} ${status}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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
  return `${st.start} ${codexHookFlags(path.dirname(hooks.claudeSettings))}`;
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
  return st.kind === 'claude' ? `${base} --settings ${shellQuote(hooks.claudeSettings)}${contextFlag(context)}` : `${base} ${codexHookFlags(path.dirname(hooks.claudeSettings))}`;
}

/** What a session gets on top of the clean environment. Never a token. */
export function sessionEnv(s: Session, dataDir: string): Record<string, string> {
  return { WERKPLEK_KEY: s.key, WERKPLEK_DATA_DIR: dataDir };
}
