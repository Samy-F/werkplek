// When an account runs out (its usage limit), the chats of a project go on with its reserve account.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IS_WIN } from './platform';
import { Starter, shellQuote } from './starters';

/**
 * What Claude Code shows when an account is out: "You've hit your usage limit", "… session limit",
 * "… weekly limit", "… monthly spend limit", "5-hour limit reached".
 */
const LIMIT = [/^[\s⎿│]*You['’]ve hit your [\w -]*limit/i, /^[\s⎿│]*(?:[\w-]+ )?(?:usage|session|weekly|5-hour|daily) limit reached\b/i];

/** A line of an answer of the agent: what stands under a limit message when the chat went on after it. */
const ANSWER = /^\s*[\u25cf\u23fa]/;

/**
 * The limit message at the bottom of a Claude screen with what stands under it, or null. Only the last lines
 * count: an old message higher up must not switch the chat again. Claude's own message stands at the start
 * of a line (after ⎿); an answer that quotes it ("●", quotes, code) is none. And a message with an answer
 * under it is history: the chat went on after it (it waited for its account, or was moved to another one).
 */
function limitMessage(screen: string, lines = 14): string[] | null {
  const tail = screen.split('\n').filter(l => l.trim()).slice(-lines);
  for (let i = tail.length - 1; i >= 0; i--) {
    if (/[`"“”]/.test(tail[i]) || !LIMIT.some(r => r.test(tail[i]))) continue;
    return tail.slice(i + 1).some(l => ANSWER.test(l)) ? null : tail.slice(i);
  }
  return null;
}

/** Whether the bottom of a Claude screen says the account is out right now. */
export function screenHitLimit(screen: string, lines = 14): boolean {
  return limitMessage(screen, lines) !== null;
}

/** How long an account counts as out when its screen gives no reset time. */
export const DEFAULT_OUT_MS = 5 * 60 * 60_000;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86_400_000;

/**
 * When the account of a limit screen can go on again: "resets 3pm", "resets 3:30pm (Europe/Amsterdam)",
 * "resets Dec 20, 9am", "reset at 15:00". Local time; null when the screen gives none. `hitAt` is when the
 * limit was hit, not when the screen is read: a time of day is the first one after that moment, and a date
 * that lies before it is a reset that has passed already (the caller sees a time in the past), unless the
 * year turned in between.
 */
export function limitResetAt(screen: string, hitAt = new Date()): number | null {
  // The time belongs to the limit message; without one (a screen that only says when) the bottom of the screen is read.
  const text = (limitMessage(screen) ?? screen.split('\n').filter(l => l.trim()).slice(-14)).join('\n');
  const pattern = /\bresets?\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/gi;
  // Not every "reset" is a time ("reset 2 files"): the first one that is counts.
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    let h = Number(m[3]);
    const min = m[4] ? Number(m[4]) : 0;
    const ap = m[5]?.toLowerCase();
    if (ap) { if (h < 1 || h > 12) continue; h = h % 12 + (ap === 'pm' ? 12 : 0); }
    if (h > 23 || min > 59 || (!ap && !m[4])) continue;     // a bare number is no time
    if (m[1]) {
      const month = MONTHS.indexOf(m[1].toLowerCase());
      if (month < 0) continue;
      const at = new Date(hitAt.getFullYear(), month, Number(m[2]), h, min);
      if (hitAt.getTime() - at.getTime() > 180 * DAY_MS) at.setFullYear(at.getFullYear() + 1);
      return at.getTime();
    }
    const at = new Date(hitAt.getFullYear(), hitAt.getMonth(), hitAt.getDate(), h, min);
    if (at.getTime() <= hitAt.getTime()) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  return null;
}

/**
 * The account a chat goes on with when its own is out: the next one in the project's rotation (its standard
 * account, then its reserves, round again) that still exists and is not out itself. Null = none free (it waits).
 */
export function rotationTarget(current: string, rotation: string[], accounts: Starter[], outUntil: Record<string, number>, now = Date.now()): string | null {
  const ring = rotation.filter((a, i) => rotation.indexOf(a) === i && accounts.some(s => s.name === a));
  const from = ring.indexOf(current);
  for (let i = 1; i <= ring.length; i++) {
    const a = ring[(from + i) % ring.length];
    if (a !== current && !((outUntil[a] ?? 0) > now)) return a;
  }
  return null;
}

/** The folder name of a new account: ~/.claude-<slug>. Null when the name has no letters or digits. */
export function accountSlug(name: string): string | null {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? slug : null;
}

/**
 * The starter of an account that lives in its own config dir; no shell function needed. On Windows the session's
 * shell is PowerShell: the variables are set there first (an empty one is removed), then Claude Code as installed.
 */
export function accountStarter(name: string, configDir: string, win = IS_WIN): Starter {
  if (win) {
    const ps = `$env:CLAUDE_CONFIG_DIR=${shellQuote(configDir, true)}; $env:CLAUDE_CODE_OAUTH_TOKEN=''; claude --dangerously-skip-permissions`;
    return { name, kind: 'claude', start: ps, resume: `${ps} --resume {id}` };
  }
  const base = `CLAUDE_CONFIG_DIR=${quote(configDir)} CLAUDE_CODE_OAUTH_TOKEN= claude --dangerously-skip-permissions`;
  return { name, kind: 'claude', start: base, resume: `${base} --resume {id}` };
}

const quote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;

/** What every account shares with ~/.claude: the chats, history, skills, plugins and commands. Login stays its own. */
export const SHARED = ['backups', 'commands', 'file-history', 'history.jsonl', 'paste-cache', 'plans', 'plugins', 'projects', 'settings.local.json', 'skills', 'tasks', 'teams', 'todos'];

/** What Claude Code keeps per account while it runs: never shared, never copied. */
const RUNTIME = new Set(['cache', 'debug', 'sessions', 'session-env', 'shell-snapshots', 'telemetry', 'state', 'chrome', 'ide', 'jobs',
  'feedback', 'uploads', 'daemon', 'downloads', 'bridge-spawn', 'rm-guard', 'statsig']);

/** The settings an account keeps as its own copy, so a change there does not touch the other accounts. */
const OWN_FILES = ['settings.json', 'CLAUDE.md', 'keybindings.json'];

/**
 * The config dir a launcher uses: CLAUDE_CONFIG_DIR in its command (or in the shell function it calls, given as
 * `text`); without one Claude uses ~/.claude.
 */
export function configDirFromText(text: string, home: string): string {
  // Quoted (a folder with a space in it, as home folders on Windows often have) or bare.
  const m = /CLAUDE_CONFIG_DIR\s*=\s*(?:'([^']*)'|"([^"]*)"|([^"'\s;]+))/.exec(text);
  const value = m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
  if (!value) return path.join(home, '.claude');
  return value.replace(/^(\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME|~)(?=[\\/]|$)/i, home);
}

/** Who the account is and what it only caches: a new account never takes these over (it logs in itself). */
const NOT_TAKEN = /oauth|account|userid|machineid|cache|passes|grove|metrics|numstartups|firststart|firsttoken|tips|usage|survey|remotecontrol|bridge|clientdata|modelaccess|additionalmodel|penguin|privacy|upsell|lastshown|notificationsseen|agentlastused|feedback|changelog|releasenotes|closedissues|experiment|featureflags|growthbook|streak|impressions/i;

/** Per folder: only what the owner decided (trust, allowed tools, MCP choices), not the numbers of the last run. */
const PROJECT_KEYS = ['allowedTools', 'hasTrustDialogAccepted', 'mcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'mcpContextUris',
  'hasClaudeMdExternalIncludesApproved', 'hasClaudeMdExternalIncludesWarningShown', 'hasCompletedProjectOnboarding', 'projectOnboardingSeenCount', 'ignorePatterns'];

/** The part of an account's .claude.json a new account takes over: MCP servers, trusted folders, onboarding and preferences. */
export function takeOverState(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (NOT_TAKEN.test(k)) continue;
    if (k === 'projects' && v && typeof v === 'object') {
      const projects: Record<string, unknown> = {};
      for (const [folder, p] of Object.entries(v as Record<string, Record<string, unknown>>)) {
        if (!p || typeof p !== 'object') continue;
        const kept: Record<string, unknown> = {};
        for (const key of PROJECT_KEYS) if (key in p) kept[key] = p[key];
        projects[folder] = kept;
      }
      out.projects = projects;
    } else out[k] = v;
  }
  return out;
}

/**
 * A link to what another account uses as well. Windows asks special rights for a symbolic link: there a folder
 * is linked as a junction (no rights needed), and a file as a hard link, or copied when that cannot be either.
 */
export function link(target: string, dest: string, win = IS_WIN): void {
  if (!win) { fs.symlinkSync(target, dest); return; }
  let isDir = true;
  try { isDir = fs.statSync(target).isDirectory(); } catch { /* points at nothing yet: Claude makes folders there */ }
  if (isDir) { fs.symlinkSync(target, dest, 'junction'); return; }
  try { fs.symlinkSync(target, dest, 'file'); }
  catch { try { fs.linkSync(target, dest); } catch { fs.copyFileSync(target, dest); } }
}

/**
 * Makes the config dir of a new account as a copy of `source` (the account it takes its settings from):
 * what the source links to, the new one links to as well (the shared chats, skills, plugins); the source's own
 * folders of settings (brand kits, checklists) are linked to the source; its settings files are copied; of its
 * state only what the owner chose. Login, caches and runtime stay the new account's own. Throws when the dir exists.
 */
export function makeAccountDir(home: string, slug: string, source = path.join(home, '.claude'), win = IS_WIN): string {
  const dir = path.join(home, `.claude-${slug}`);
  if (fs.existsSync(dir)) throw new Error(`De map ${dir} bestaat al.`);
  const base = path.join(home, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  const linked = new Set<string>();
  let names: string[] = [];
  try { names = fs.readdirSync(source); } catch { /* no source: only the shared links */ }
  for (const name of names) {
    if (name.startsWith('.') || RUNTIME.has(name) || OWN_FILES.includes(name)) continue;
    const from = path.join(source, name);
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) link(win ? path.resolve(path.dirname(from), fs.readlinkSync(from)) : fs.readlinkSync(from), path.join(dir, name), win);
    else if (st.isDirectory()) link(from, path.join(dir, name), win);
    else continue;
    linked.add(name);
  }
  for (const name of SHARED) {
    const target = path.join(base, name);
    if (!linked.has(name) && fs.existsSync(target)) link(target, path.join(dir, name), win);
  }
  for (const name of OWN_FILES) {
    const from = path.join(source, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, name));
  }
  try {
    const state = JSON.parse(fs.readFileSync(stateFileOf(source, home), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(takeOverState(state), null, 2), { mode: 0o600 });
  } catch { /* no state to take over: Claude asks its first questions itself */ }
  return dir;
}

/**
 * The state file of an account: .claude.json in its config dir. ~/.claude itself keeps it one folder up
 * (~/.claude.json), unless Claude was pointed at that folder by name: then it is inside. Of the two, the one
 * Claude wrote last is the live one.
 */
export function stateFileOf(configDir: string, home: string): string {
  const inside = path.join(configDir, '.claude.json');
  const spelled = (f: string): string => (process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f));
  if (spelled(configDir) !== spelled(path.join(home, '.claude'))) return inside;
  const above = path.join(home, '.claude.json');
  const written = (f: string): number => { try { return fs.statSync(f).mtimeMs; } catch { return -1; } };
  return written(inside) > written(above) ? inside : above;
}

/**
 * Marks a folder as trusted in an account's state, so Claude does not ask it again when a chat moves to that
 * account (the owner trusted it with the other one). Only an existing state file is changed, written whole
 * at once; false when nothing was written. On Windows the folder is found however Claude Code spelled it
 * (slashes either way, any case), and a folder it does not know yet is left to Claude's own question.
 */
export function trustFolder(stateFile: string, folder: string, win = IS_WIN): boolean {
  let state: Record<string, unknown>;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>; } catch { return false; }
  if (!state || typeof state !== 'object') return false;
  const projects = (state.projects && typeof state.projects === 'object' ? state.projects : {}) as Record<string, Record<string, unknown>>;
  if (win) {
    const same = (a: string): string => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const known = Object.keys(projects).find(k => same(k) === same(folder));
    if (!known) return false;
    folder = known;
  }
  const p = projects[folder] && typeof projects[folder] === 'object' ? projects[folder] : {};
  if (p.hasTrustDialogAccepted === true) return false;
  projects[folder] = { ...p, hasTrustDialogAccepted: true };
  state.projects = projects;
  const tmp = `${stateFile}.werkplek-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
  return true;
}
