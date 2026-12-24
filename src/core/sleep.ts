import type { Report, Session } from './model';

/**
 * A session that sleeps: its agent's process is stopped (it holds no memory), resources/sleep.sh keeps its
 * place in tmux, so its window on the board stays open. Enter in that window wakes it: the conversation
 * goes on, with what was typed as the first message.
 */

/** How long an agent may wait on the owner, untouched, before it falls asleep (setting werkplek.sleepAfterMinutes). */
export const SLEEP_AFTER_MINUTES = 90;

export interface Candidate {
  session: Session;
  alive: boolean;
  asleep: boolean;
  report: Report | undefined;
  /** When it last woke up (ms), or null. */
  wokeAt: number | null;
  /** When the owner last typed in its terminal (ms), or null. */
  typedAt: number | null;
}

/**
 * Whether a session has been quiet long enough to fall asleep: an agent (never a shell) that runs, does
 * not sleep already, waits on the owner, and has waited untouched for `afterMs`. Whether work still runs
 * in the background is asked after this (that costs a look at the processes).
 */
export function quietLongEnough(c: Candidate, now: number, afterMs: number): boolean {
  if (!(afterMs > 0) || c.session.kind === 'shell' || !c.alive || c.asleep) return false;
  if (!c.report || c.report.status !== 'waiting') return false;
  const since = Date.parse(c.report.since);
  if (!Number.isFinite(since)) return false;
  return now - Math.max(since, c.wokeAt ?? 0, c.typedAt ?? 0) >= afterMs;
}

export interface Proc { pid: number; ppid: number; command: string; }

/**
 * How every process of this machine is listed, as "pid ppid command" per line: ps on a Mac; on Windows
 * PowerShell asks the system (a process without a readable command line gives its name).
 */
export function processList(win = process.platform === 'win32'): { file: string; args: string[] } {
  if (win) {
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      "Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CommandLine) { $_.CommandLine } else { $_.Name }; '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ($c -replace '\\s+', ' ') }"] };
  }
  return { file: '/bin/ps', args: ['-axww', '-o', 'pid=,ppid=,command='] };
}

/** The output of `ps -axo pid=,ppid=,command=` as rows. */
export function parsePs(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return procs;
}

/**
 * A command the agent runs for its work: Claude Code's Bash tool (also one in the background, or a Monitor)
 * runs every command through a shell that sources its snapshot; Codex runs them through `<shell> -lc`.
 * MCP servers, caffeinate and Claude's own quick git looks do not count.
 */
const WORK = /[\\/]shell-snapshots[\\/]snapshot-|(?:^|[\\/])(?:ba|z)?sh(?:\.exe)?"? -lc /;

/** The sessions whose agent still has work going: a command of its own runs somewhere under its process. */
export function busySessions(procs: Proc[], panes: Map<string, number>): Set<string> {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) {
    const list = kids.get(p.ppid);
    if (list) list.push(p); else kids.set(p.ppid, [p]);
  }
  const busy = new Set<string>();
  for (const [key, root] of panes) {
    const stack = [...(kids.get(root) ?? [])];
    const seen = new Set<number>([root]);
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      if (WORK.test(p.command)) { busy.add(key); break; }
      stack.push(...(kids.get(p.pid) ?? []));
    }
  }
  return busy;
}

/** Every process under `root` (its children, theirs, and so on). */
export function descendants(procs: Proc[], root: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const stack = [root];
  while (stack.length) {
    const at = stack.pop()!;
    for (const p of procs) {
      if (p.ppid !== at || seen.has(p.pid)) continue;
      seen.add(p.pid);
      out.push(p.pid);
      stack.push(p.pid);
    }
  }
  return out;
}

/** How far back in a conversation a loop is looked for. */
export const LOOP_TAIL_BYTES = 1024 * 1024;
/** A scheduled turn counts as still coming until this long after its time (it may start a little late). */
const LOOP_GRACE_MS = 10 * 60_000;
/** A cron of a session ends by itself after a week. */
const CRON_MAX_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether a Claude conversation waits for a turn of its own (/loop): that turn is kept in the agent's process
 * (ScheduleWakeup, CronCreate), not in a command, so stopping the process would end the loop. `tail` is the
 * end of its conversation file. Only real calls count (the file also lists every tool's description), and a
 * ScheduleWakeup only until its time has come: a loop that did not schedule again is over.
 */
export function loopPending(tail: string, now: number): boolean {
  let wakeAt: number | null = null;
  let cronAt: number | null = null;
  let crons = 0;        // crons made and not deleted: deleting one of two leaves the other waiting
  for (const line of tail.split('\n')) {
    if (!line.includes('"type":"tool_use"') || !/"name":"(?:ScheduleWakeup|CronCreate|CronDelete)"/.test(line)) continue;
    let entry: { timestamp?: unknown; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }       // the first line of a tail is cut off
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    const content = Array.isArray(entry.message?.content) ? entry.message.content as { type?: unknown; name?: unknown; input?: Record<string, unknown> }[] : [];
    for (const c of content) {
      if (!c || c.type !== 'tool_use') continue;
      if (c.name === 'ScheduleWakeup') wakeAt = c.input?.stop === true ? null : at + Number(c.input?.delaySeconds ?? 0) * 1000;
      else if (c.name === 'CronCreate') { crons++; cronAt = at; }
      else if (c.name === 'CronDelete') { crons = Math.max(0, crons - 1); if (crons === 0) cronAt = null; }
    }
  }
  if (wakeAt !== null && Number.isFinite(wakeAt) && now < wakeAt + LOOP_GRACE_MS) return true;
  return cronAt !== null && Number.isFinite(cronAt) && now - cronAt < CRON_MAX_MS;
}
