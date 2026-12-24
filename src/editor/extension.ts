import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { claudeLivePid, claudeTail, claudeTitle } from '../core/claude';
import { codexSessionsDir, codexState } from '../core/codex';
import { Group, Session, Sheet, Task, Win } from '../core/model';
import { LOOP_TAIL_BYTES, Proc, SLEEP_AFTER_MINUTES, busySessions, loopPending, parsePs, processList, quietLongEnough } from '../core/sleep';
import { QuitChoice, quit, routeGroup } from '../core/quit';
import { DEFAULT_STARTERS, FALLBACK_STARTER, Starter, accounts, chooseStarter, installHooks, shellQuote, todoContext } from '../core/starters';
import { DEFAULT_OUT_MS, limitResetAt, rotationTarget, screenHitLimit } from '../core/limits';
import { readScreen } from '../core/accountswitch';
import { applyTitle } from '../core/names';
import { boardLayout, moveSession, saveFront, saveScreenShares, saveWidths, screenShares, splitSession } from '../core/board';
import { ensureSheets, joinSheet, moveGroup, newSheet, pruneSheets, setWin, sheetsFor, splitSheet } from '../core/sheets';
import { buildOthers } from '../core/search';
import { applyTodoist, buildOverview } from '../core/status';
import { Store, dataDir, isGroupId } from '../core/store';
import { Host, Tmux } from '../core/tmux';
import { PtyHost, hostAddress } from '../core/ptyhost';
import { HAS_TODOIST, HAS_VANDAAG, hostKind } from '../core/platform';
import { editorPty } from '../core/views';
import { TaskSource, Todoist, demoSource, readToken } from '../core/todoist';
import { Vandaag, VandaagAction, VandaagExtra, vandaagDir } from '../core/vandaag';
import { Prompts, editorPrompts, registerCommands } from './commands';
import { Board, BoardMessage, BoardState } from './board';
import { addPoint } from '../core/score';
import { Runner } from './runner';
import { Setup } from './setup';
import { Shown, groupInUri, here, openFolderWindow, showGroup, showSheet } from './windows';

const NOTICE = {
  offline: 'Todoist niet bereikbaar',
  unauthorized: 'Todoist-token ontbreekt of werkt niet',
  'no-token': 'Todoist-token ontbreekt of werkt niet',
} as const;

/** What `activate` returns: the running Werkplek of this window (also what the editor tests drive). */
export interface Werkplek {
  store: Store;
  tmux: Host;
  runner: Runner;
  board: Board;
  setup: Setup;
  demo: boolean;
  folder: string | null;
  starters(): Starter[];
  /** The process that holds this session's conversation outside its tmux session right now, or null. */
  liveElsewhere(s: Session): number | null;
  refresh(): Promise<void>;
  refreshTodoist(): Promise<void>;
  /** Ticks a todo off in Todoist. Null when it worked, else what to tell the owner. */
  closeTodo(id: string): Promise<string | null>;
  /** Every open todo in Todoist (to hang a task on); null when Todoist cannot be read or the source has no such list. */
  openTodos(): Promise<Task[] | null>;
  /** Something was finished: it counts for today's score and the board throws a party. */
  celebrate(kind: 'task' | 'todo', id: string, title: string): void;
  /** Vandaag as the editor sees it: its timers, and the requests it is sent. */
  vandaag: Vandaag;
  lastState(): BoardState;
  /** How often a new state was made for the board. */
  postCount(): number;
  handleMessage(m: BoardMessage): Promise<void>;
  /** Starts every session of every open group that is not running, asleep (core/sleep.ts): nothing is resumed until the owner types. */
  resumeAll(): Promise<void>;
  /**
   * Puts these sessions to sleep, when they may: not running, no work of their own going in the background,
   * no /loop waiting. How many fell asleep, and how many stayed awake because they were busy.
   */
  sleep(keys: string[]): Promise<{ slept: number; busy: number }>;
  /** One look whether sessions have been quiet long enough to fall asleep (every minute by itself). */
  sleepQuiet(now?: number): Promise<number>;
  /** Sessions whose account is being switched right now: one switch at a time, and they do not fall asleep meanwhile. */
  switching: Set<string>;
  /** Every process on this machine (pid, parent, command line), or null when that could not be read. */
  processes(): Promise<Proc[] | null>;
  /** Today's tasks as last read, or null when Todoist could not be read. */
  tasks(): Task[] | null;
  /** Shows a group in the window it belongs to. */
  showGroup(groupId: string, focusKey?: string | null): Promise<Shown>;
  /** Shows a sheet in the window it belongs to. */
  showSheet(sheetId: string): Promise<Shown>;
  /** Shows one session: its sheet opens and its tab gets the keyboard. */
  showSession(key: string): Promise<Shown>;
  /** The sheets that belong in this window: those of its folder and those without one. */
  sheetsHere(): Sheet[];
  /** After a task moved, closed or got a session: empty sheets go and the board redraws. */
  settle(focusKey?: string | null): Promise<void>;
  /** Puts a task on a sheet (null = a new one), before another task or at the end; every window that shows one of the two sheets follows. */
  moveTask(id: string, sheetId: string | null, before: string | null, win?: Win): Promise<void>;
  /** The address Vandaag opens: vscode://samyfarahat.werkplek/open?groep=<id>. */
  handleUri(uri: vscode.Uri): Promise<Shown>;
  /** Tests only: how another window is opened, and what Cmd+Q asks and does. */
  setOpenFolder(f: ((folder: string) => Promise<void>) | null): void;
  setQuit(q: { ask: (running: number) => Promise<QuitChoice>; exit: () => void } | null): void;
  /** Tests only: other answers to the commands' questions, other starters; null puts the normal ones back. */
  setPrompts(p: Prompts | null): void;
  setStarters(s: Starter[] | null): void;
  /** Tests only: which conversations still run in another terminal; null puts the real look back. */
  setLiveElsewhere(f: ((s: Session) => number | null) | null): void;
  /** Sessions take the name their agent gave the conversation; `force` looks now instead of at most every 15 s. */
  followTitles(force?: boolean): void;
  /** Tests only: the title of a session's conversation; null puts the real look back. */
  setTitles(f: ((s: Session) => string | null) | null): void;
  /** Tests only: another task source; null puts the normal one back. */
  setSource(source: TaskSource | null): void;
  /** How long Vandaag gets to take a request before the owner hears it is not running (tests make it short). */
  setPatience(ms: number | null): void;
}

let current: Werkplek | undefined;

export async function activate(ctx: vscode.ExtensionContext): Promise<Werkplek> {
  if (current) return current;
  const demo = process.env.WERKPLEK_DEMO === '1';
  const store = new Store(dataDir());
  const resourcesDir = path.join(ctx.extensionPath, 'resources');
  const hooks = installHooks(store.dir, resourcesDir);
  // Limit marks nobody took up (a project without a reserve): after a day they say nothing any more.
  try { store.dropOldLimitMarks(); } catch { /* the next start */ }
  const tmux: Host = hostKind() === 'pty'
    ? new PtyHost({ address: process.env.WERKPLEK_HOST_ADDRESS || hostAddress(store.dir), script: hooks.hostScript, appRoot: vscode.env.appRoot })
    : new Tmux({ server: process.env.WERKPLEK_TMUX_SERVER || 'werkplek', config: hooks.tmuxConfig, spawn: editorPty(vscode.env.appRoot) });
  /** Todoist and Vandaag exist on the owner's Mac only; the demo and the tests bring their own list. */
  const todosOn = HAS_TODOIST || demo;
  void vscode.commands.executeCommand('setContext', 'werkplek.todos', todosOn);
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;

  const fakeAgent = path.join(ctx.extensionPath, 'test', 'fixtures', 'fake-agent.sh');
  let starterOverride: Starter[] | null = null;
  let prompts: Prompts = editorPrompts;
  let openFolder: (folder: string) => Thenable<void> | Promise<void> = openFolderWindow;
  const askQuit = async (running: number): Promise<QuitChoice> => {
    const pick = await vscode.window.showWarningMessage('Er zijn nog agents actief',
      { modal: true, detail: `${running === 1 ? '1 agent is' : `${running} agents zijn`} nog bezig. Wil je dat die in de achtergrond door blijven gaan?` },
      { title: 'Laat doorwerken' }, { title: 'Stop agents' }, { title: 'Annuleren', isCloseAffordance: true });
    return pick?.title === 'Laat doorwerken' ? 'continue' : pick?.title === 'Stop agents' ? 'stop' : 'cancel';
  };
  const realQuit = { ask: askQuit, exit: (): void => { void vscode.commands.executeCommand('workbench.action.quit'); } };
  let quitWith: { ask: (running: number) => Promise<QuitChoice>; exit: () => void } = realQuit;
  const starters = (): Starter[] => {
    if (starterOverride) return starterOverride;
    if (demo) return [{ name: 'Nep-agent', kind: 'claude', start: shellQuote(fakeAgent), resume: shellQuote(fakeAgent) }, { name: 'Shell', kind: 'shell', start: '', resume: '' }];
    const own = vscode.workspace.getConfiguration('werkplek').get<Partial<Starter>[]>('starters') ?? [];
    const valid = own.filter((s): s is Starter => !!s && typeof s.name === 'string' && typeof s.start === 'string' && ['claude', 'codex', 'shell'].includes(String(s.kind)))
      .map(s => ({ ...s, resume: typeof s.resume === 'string' ? s.resume : '' }));
    return valid.length ? valid : DEFAULT_STARTERS;
  };

  const realLive = (s: Session): number | null => (s.kind === 'claude' && s.agentId ? claudeLivePid(s.agentId) : null);
  let liveElsewhere = realLive;
  const runner = new Runner({
    store, tmux, starters, hooks, liveElsewhere: s => liveElsewhere(s),
    // A session of a task that hangs on a todo knows that todo from its start (title and description; the title of the task when Todoist is not read).
    context: g => { if (!g.todoId) return null; const t = tasks?.find(x => x.id === g.todoId); return todoContext(t?.title || g.name, t?.description); },
  });
  const board = new Board({ ctx, store, tmux, runner, folder, onMessage: (m, win) => handleMessage(m, win) });

  const realTitle = (s: Session): string | null => (s.kind === 'claude' && s.agentId ? claudeTitle(s.agentId, { cwd: s.cwd }) : null);
  let titleOf = realTitle;
  let titlesAt = 0;
  /**
   * A session is called what its agent called the conversation (Claude Code's own title, or the owner's
   * /rename), as soon as there is one. Read from the agent's files; nothing is ever typed into a session.
   */
  const followTitles = (force = false): void => {
    if (!force && Date.now() - titlesAt < 15_000) return;
    titlesAt = Date.now();
    for (const listed of store.groups()) {
      if (listed.closed) continue;
      for (const s of listed.sessions) {
        try {
          const title = titleOf(s);
          const now = title ? store.group(listed.id) : null;
          if (!title || !now || !applyTitle(JSON.parse(JSON.stringify(now)) as typeof now, s.key, title)) continue;
          const after = store.updateGroup(listed.id, x => { applyTitle(x, s.key, title); });
          // A sheet that was named after this task keeps carrying its name.
          const sheet = after.sheetId ? store.sheet(after.sheetId) : null;
          if (sheet && after.name !== now.name && sheet.name === now.name) store.updateSheet(sheet.id, x => { x.name = after.name; });
        } catch { /* an agent's files are its own: unreadable means no name yet */ }
      }
    }
  };
  const setup = new Setup(ctx.globalState);
  /**
   * Agents that were stopped (or lost to a restart of the Mac) come back, one after the other: asleep, so
   * that opening the editor costs no memory. Enter in a session's window wakes it.
   */
  const resumeAll = async (): Promise<void> => {
    for (const g of store.groups()) {
      if (g.closed) continue;
      for (const s of g.sessions) await runner.ensureRunning(g, s, true, 'asleep');
    }
  };

  /** How long an agent may wait untouched before it falls asleep; 0 = never by itself (setting werkplek.sleepAfterMinutes). */
  const sleepAfterMs = (): number => {
    const m = vscode.workspace.getConfiguration('werkplek').get<number>('sleepAfterMinutes');
    return (typeof m === 'number' && Number.isFinite(m) && m >= 0 ? m : SLEEP_AFTER_MINUTES) * 60_000;
  };
  /** Every process on this machine, or null when that could not be read (then nothing falls asleep). */
  const processes = (): Promise<Proc[] | null> => new Promise(resolve => {
    const { file, args } = processList();
    // Windows asks PowerShell, which takes a second or two to come up.
    execFile(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 20_000, windowsHide: true }, (err, out) => resolve(err ? null : parsePs(String(out))));
  });
  /** A Claude conversation whose /loop waits for its next turn: that turn lives in its process, so it must keep running. */
  const looping = (s: Session): boolean => {
    if (s.kind !== 'claude' || !s.agentId) return false;
    const tail = claudeTail(s.agentId, LOOP_TAIL_BYTES, { cwd: s.cwd });
    return !!tail && loopPending(tail.text, Date.now());
  };
  const sleepSessions = async (list: { g: Group; s: Session }[]): Promise<{ slept: number; busy: number }> => {
    if (!list.length) return { slept: 0, busy: 0 };
    const procs = await processes();
    if (!procs) return { slept: 0, busy: list.length };
    let panes: Map<string, number>;
    // Without the processes of the sessions nobody can be called idle: nothing falls asleep on a guess.
    try { panes = await tmux.panePids(); } catch { return { slept: 0, busy: list.length }; }
    const busy = busySessions(procs, panes);
    let slept = 0;
    let kept = 0;
    for (const { g, s } of list) {
      if (busy.has(s.key) || looping(s)) { kept++; continue; }
      try { if (await runner.sleep(g, s)) slept++; } catch { /* stays awake; the next look tries again */ }
    }
    return { slept, busy: kept };
  };
  const openSessions = (): { g: Group; s: Session }[] => store.groups().filter(g => !g.closed).flatMap(g => g.sessions.map(s => ({ g, s })));
  const sleep = async (keys: string[]): Promise<{ slept: number; busy: number }> => {
    const alive = await tmux.alive();
    const asleep = store.asleep();
    const reports = store.reports();
    const list = openSessions().filter(({ s }) => keys.includes(s.key) && s.kind !== 'shell' && alive.has(s.key) && !asleep.has(s.key) && !switching.has(s.key));
    const running = list.filter(({ s }) => reports.get(s.key)?.status === 'running').length;
    const result = await sleepSessions(list.filter(({ s }) => reports.get(s.key)?.status !== 'running'));
    if (result.slept) await refresh();
    return { slept: result.slept, busy: result.busy + running };
  };
  let looking = false;
  const switching = new Set<string>();
  const sleepQuiet = async (now = Date.now()): Promise<number> => {
    const afterMs = sleepAfterMs();
    if (looking || afterMs <= 0) return 0;
    looking = true;
    try {
      const alive = await tmux.alive();
      const asleep = store.asleep();
      const reports = store.reports();
      // A chat that waits for a free account (see checkLimits, in whichever window) stays awake: asleep it would never be looked at again.
      const waits = store.waitingForAccount();
      const quiet = openSessions().filter(({ s }) => !waits.has(s.key) && !switching.has(s.key) && quietLongEnough({
        session: s, alive: alive.has(s.key), asleep: asleep.has(s.key), report: reports.get(s.key), wokeAt: store.wokeAt(s.key), typedAt: store.typedAt(s.key),
      }, now, afterMs));
      const { slept } = await sleepSessions(quiet);
      if (slept) await refresh();
      return slept;
    } finally { looking = false; }
  };

  // Where today's tasks come from. The token stays in memory.
  let override: TaskSource | null = null;
  let todoist: Todoist | null = null;
  let tokenAskedAt = 0;
  const source = async (): Promise<TaskSource | null> => {
    if (override) return override;
    if (!todosOn) return null;
    if (demo) return demoSource(path.join(ctx.extensionPath, 'test', 'fixtures', 'tasks.json'));
    // No token (or a refused keychain question): do not ask the keychain again on every refresh.
    if (!todoist && Date.now() - tokenAskedAt > 10 * 60_000) {
      tokenAskedAt = Date.now();
      const token = await readToken();
      if (token) todoist = new Todoist(token);
    }
    return todoist;
  };

  let tasks: Task[] | null = null;
  let notice: string | null = null;
  let posts = 0;
  let lastPosted = '';
  let state: BoardState = { type: 'state', sheets: [], fresh: [], todos: [], elsewhere: [], closed: [], timers: [], activeSheet: null, activeKey: null, notice: null, barOn: true, widths: {}, screens: {}, front: {}, font: termFont(), sound: true, win: 'main', secondOpen: false, todosOn: true, account: { standard: '', backups: [], out: {} } };
  /** The sheets of this folder at the last refresh: a new one made from the second window goes there. */
  let known: Set<string> | null = null;
  const barWanted = (): boolean => vscode.workspace.getConfiguration('werkplek').get<boolean>('sheetBar') !== false;
  const soundWanted = (): boolean => vscode.workspace.getConfiguration('werkplek').get<boolean>('sound') !== false;
  const celebrate = (kind: 'task' | 'todo', id: string, title: string): void => {
    try {
      const { score, gained, levelUp } = addPoint(store, new Date(), kind);
      board.celebrate({ kind, id, title, count: score.count, combo: score.combo, gained, xp: score.xp, level: score.level, levelXp: score.levelXp, nextXp: score.nextXp, levelUp });
    } catch { /* a party that cannot be kept is skipped, the work is done all the same */ }
  };

  /** Reads disk and tmux, and tells the board. Cheap; runs on every change. */
  let refreshing: Promise<void> | null = null;
  let again = false;
  const refresh = (): Promise<void> => {
    if (refreshing) { again = true; return refreshing; }
    refreshing = (async () => {
      do {
        again = false;
        const alive = await tmux.alive();
        followCodex(alive, await codexStarts(alive));
        const reports = store.reports();
        const asleep = store.asleep();
        // An agent can get a new conversation id (/clear): the report carries the current one.
        for (const g of store.groups()) {
          if (g.closed) continue;
          const stale = g.sessions.filter(s => { const r = reports.get(s.key); return !!r && !!r.agentId && r.agentId !== s.agentId; });
          // One group that cannot be written must not blank the sidebar for all the others.
          try { if (stale.length) store.updateGroup(g.id, x => { for (const s of x.sessions) { const r = reports.get(s.key); if (r && r.agentId) s.agentId = r.agentId; } }); } catch { /* next refresh */ }
        }
        followTitles();
        // A group from before the sheets (or made by an older window) gets a sheet of its own.
        // A sheet that lost its last task goes (not the open one, and not one that was only just made).
        try { ensureSheets(store); pruneSheets(store, new Date(), board.waiting()); } catch { /* next refresh */ }
        // Projects are never mixed: this window lists the sheets of its own folder only.
        // A sheet that was made while the owner worked in the second window stands there.
        const secondOpen = board.isOpen('2');
        // A second window that is closed shows nothing: its last sheet, once empty, may be cleaned up like any other.
        if (!secondOpen) {
          const last = store.activeSheet(folder, '2');
          if (last && !store.groups().some(x => !x.closed && x.sheetId === last)) { try { store.setActiveSheet(folder, null, '2'); } catch { /* next refresh */ } }
        }
        const before = known;
        known = new Set(store.sheets().filter(s => here(s.folder, folder)).map(s => s.id));
        if (before && secondOpen && board.lastWindow() === '2') {
          for (const id of known) if (!before.has(id) && store.sheet(id)?.win !== '2') { try { setWin(store, id, '2'); } catch { /* next refresh */ } }
        }
        const allSheets = store.sheets();
        const mine = allSheets.filter(s => here(s.folder, folder));
        const groups = store.groups();
        const account = { standard: chooseStarter(starters(), { project: store.projectAccount(folder), global: vscode.workspace.getConfiguration('werkplek').get<string>('defaultStarter') || FALLBACK_STARTER }).starter.name, backups: store.projectBackups(folder), out: store.accountsOut() };
        const common = { account, timers: vandaagOn ? vandaag.timers() : [], todosOn, activeKey: board.focusedKey(), notice: notice ?? (runner.lastNotice() || null), barOn: barWanted(), font: termFont(), sound: soundWanted(), secondOpen };
        for (const win of ['main', '2'] as const) {
          if (win === '2' && !secondOpen) continue;
          const overview = buildOverview({ sheets: sheetsFor(mine, win, secondOpen), groups, reports, alive, tasks, asleep });
          const others = buildOthers({ sheets: allSheets, groups, shown: new Set(overview.sheets.map(s => s.id)), tasks });
          const widths: Record<string, Record<string, number>> = {};
          const front: Record<string, string> = {};
          const screens: Record<string, Record<string, number>> = {};
          for (const sv of overview.sheets) {
            const l = boardLayout(store, sv.id); widths[sv.id] = l.widths; Object.assign(front, l.front);
            if (sv.screen && !(sv.screen in screens)) { const sh = screenShares(store, sv.screen); if (sh) screens[sv.screen] = sh; }
          }
          const made: BoardState = {
            type: 'state', sheets: overview.sheets, fresh: overview.fresh, todos: overview.todos, elsewhere: others.elsewhere, closed: others.closed,
            activeSheet: board.active(win), widths, screens, front, win, ...common,
          };
          if (win === '2') { board.post(made, '2'); continue; }
          state = made;
          // Every tool call of every agent lands here: only a state that differs is sent and redrawn.
          const encoded = JSON.stringify(state);
          if (encoded !== lastPosted) { lastPosted = encoded; posts++; board.post(state); }
        }
        // Another window (or Vandaag) asked this window to show a task or a sheet.
        const asked = store.takeRequest(folder);
        if (asked?.groupId) { await showGroup(asked.groupId, { store, layout: board, windowFolder: folder, openFolder: () => Promise.resolve() }); again = true; }
        else if (asked?.sheetId && store.sheet(asked.sheetId)) { await board.show(asked.sheetId); again = true; }
        // A task was moved onto or off a sheet of this window, from another window: the board redraws from the state.
        else if (asked?.sync) again = true;
      } while (again);
    })().finally(() => { refreshing = null; });
    return refreshing;
  };

  /** When the living Codex sessions that have no hook report started (empty when there are none: then tmux is not asked). */
  const codexStarts = async (alive: Set<string>): Promise<Map<string, number>> => {
    const reports = store.reports();
    const need = store.groups().some(g => !g.closed && g.sessions.some(s => s.kind === 'codex' && alive.has(s.key) && (!reports.get(s.key)?.agentId || reports.get(s.key)?.fromFile)));
    return need ? tmux.created() : new Map();
  };

  /**
   * Codex whose hooks are not trusted (yet) reports nothing. Its own session file then tells which
   * conversation it is and whether a turn runs, so the conversation is not lost on a resume.
   */
  const followCodex = (alive: Set<string>, created: Map<string, number>): void => {
    if (!created.size) return;
    const reports = store.reports();
    const asleep = store.asleep();
    const groups = store.groups().filter(g => !g.closed);
    const claimed = new Set(groups.flatMap(g => g.sessions).filter(s => s.kind === 'codex' && s.agentId).map(s => s.agentId as string));
    for (const g of groups) for (const s of g.sessions) {
      const startedAt = created.get(s.key);
      if (s.kind !== 'codex' || !alive.has(s.key) || asleep.has(s.key) || startedAt === undefined) continue;
      const hooked = reports.get(s.key);
      if (hooked?.agentId && !hooked.fromFile) continue;      // a hook reported: hooks work, they lead
      try {
        const found = codexState({ sessionsDir: codexSessionsDir(), cwd: s.cwd, startedAt: new Date(startedAt * 1000), claimed, agentId: s.agentId });
        if (!found) continue;
        claimed.add(found.agentId);
        if (!hooked || hooked.status !== found.status || hooked.agentId !== found.agentId || hooked.used !== found.used) store.writeReport({ key: s.key, ...found, fromFile: true });
      } catch { /* Codex's files are its own: unreadable means no fallback, nothing more */ }
    }
  };

  const vandaagOn = HAS_VANDAAG || demo;
  const vandaag = new Vandaag(vandaagDir());
  /** How long Vandaag gets to take a request; replaced in tests. */
  let patience = 3000;
  /** Asks Vandaag something. `missed` is told to the owner when Vandaag does not take it (it is not running). */
  const askVandaag = (action: VandaagAction, taskId?: string, missed?: string, extra?: VandaagExtra): void => {
    if (!vandaagOn) return;
    let file: string;
    try { file = vandaag.ask(action, taskId, extra); } catch { if (missed) void vscode.window.showWarningMessage(missed); return; }
    setTimeout(() => { if (vandaag.withdraw(file) && missed) void vscode.window.showWarningMessage(missed); }, patience);
  };
  const addTodo = async (title: string): Promise<void> => {
    const name = title.trim();
    if (!name) return;
    const src = await source();
    const result = !src ? ({ ok: false, reason: 'no-token' } as const) : src.add ? await src.add(name) : ({ ok: true } as const);
    if (!result.ok) {
      if (result.reason === 'unauthorized') todoist = null;
      void vscode.window.showWarningMessage(`"${name}" is niet aangemaakt: ${NOTICE[result.reason]}.`);
      return;
    }
    askVandaag('refresh');
    await refreshTodoist();
  };

  const closedHere = new Map<string, number>();
  const closeTodo = async (id: string): Promise<string | null> => {
    const src = await source();
    if (!src) return NOTICE['no-token'];
    if (src.close) {
      const result = await src.close(id);
      if (!result.ok) { if (result.reason === 'unauthorized') todoist = null; return NOTICE[result.reason]; }
    }
    closedHere.set(id, Date.now());
    if (tasks) tasks = tasks.filter(t => t.id !== id);
    askVandaag('refresh');      // its list follows at once; a timer on this todo ends there
    return null;
  };

  const openTodos = async (): Promise<Task[] | null> => {
    const src = await source();
    if (!src?.open) return null;
    const result = await src.open();
    if (result.ok) return result.tasks;
    if (result.reason === 'unauthorized') todoist = null;
    return null;
  };

  /** Reads Todoist (or the demo list). A failed read changes nothing in any group. */
  const refreshTodoist = async (): Promise<void> => {
    const src = await source();
    // Without Todoist (Windows) there is no list of today, and nothing to tell about it.
    if (!src && !todosOn) { tasks = []; notice = null; await refresh(); return; }
    const result = src ? await src.today() : ({ ok: false, reason: 'no-token' } as const);
    if (result.ok) {
      // A todo that was just ticked off here may still be in the answer for a moment.
      for (const [id, at] of closedHere) if (Date.now() - at > 120_000) closedHere.delete(id);
      tasks = result.tasks.filter(t => !closedHere.has(t.id));
      notice = null;
      const now = new Date().toISOString();
      for (const g of store.groups()) {
        if (g.closed) continue;
        const change = applyTodoist(g, result.tasks, result.tickedOffToday, now);
        if (change) store.updateGroup(g.id, x => { Object.assign(x, change); });
      }
    } else {
      tasks = null;
      notice = NOTICE[result.reason];
      if (result.reason === 'unauthorized') todoist = null;     // read the token again next time
    }
    await refresh();
  };

  /** Where a new task from the board goes: that sheet, or (null) a new sheet named after the task. */
  const aimAt = (sheetId: string | null, win: Win): void => {
    if (sheetId === null) store.setActiveSheet(folder, null, win);
    else if (store.sheet(sheetId)) store.setActiveSheet(folder, sheetId, win);
  };

  /** What a page asked; `win` is the window of that page: what it makes stands there. */
  async function handleMessage(m: BoardMessage, win: Win = 'main'): Promise<void> {
    try {
      switch (m.type) {
        case 'openGroup': await current?.showGroup(m.id); break;
        case 'openSession': await current?.showSession(m.key); break;
        case 'reopenSession': {
          // Found by the search among the closed tasks: the task opens again with all its sessions, this one in front.
          const g = isGroupId(m.id) ? store.group(m.id) : null;
          if (!g || !g.sessions.some(s => s.key === m.key)) break;
          if (g.closed) store.updateGroup(g.id, x => { x.closed = false; x.closedAt = null; });
          await current?.showGroup(g.id, m.key);
          break;
        }
        case 'moveGroup': await current?.moveTask(m.id, m.sheetId, m.before, win); break;
        case 'moveSheet':
          // A sheet dropped on another one: the two share a screen, each stays a sheet of its own.
          if (typeof m.id === 'string' && typeof m.sheetId === 'string' && joinSheet(store, m.id, m.sheetId, m.side === 'left' ? 'left' : 'right')) {
            // A screen stands in one window: the one of the sheet it was dropped on.
            setWin(store, m.sheetId, store.sheet(m.sheetId)?.win === '2' ? '2' : 'main');
            await current?.settle();
            await current?.showSheet(m.id);
          }
          break;
        case 'splitSheet':
          if (typeof m.id === 'string' && splitSheet(store, m.id)) { await current?.settle(); await current?.showSheet(m.id); }
          break;
        case 'moveSession': if (moveSession(store, m.key, m.groupId, Number(m.index) || 0)) { await current?.settle(); await current?.showSession(m.key); } break;
        case 'splitSession': {
          // On "+ Werkblad" (no sheet): a new sheet named after the session.
          const name = store.groups().flatMap(g => g.closed ? [] : g.sessions).find(s => s.key === m.key)?.name ?? 'Werkblad';
          const sheetId = m.sheetId ?? newSheet(store, name, folder).id;
          if (!m.sheetId && win === '2') setWin(store, sheetId, '2');
          splitSession(store, m.key, sheetId, m.before, folder);
          await current?.settle();
          await current?.showSession(m.key);
          break;
        }
        case 'newSheet': await vscode.commands.executeCommand('werkplek.newSheet', { win }); break;
        case 'openSecondWindow': await vscode.commands.executeCommand('werkplek.openSecondWindow'); break;
        case 'accountMenu': await vscode.commands.executeCommand('werkplek.accountMenu', { win }); break;
        case 'toWindow':
          // A sheet dragged in from the other window (or sent there): it stands in this one now.
          if (typeof m.id === 'string') await vscode.commands.executeCommand(m.win === '2' ? 'werkplek.openInNewWindow' : 'werkplek.toMainWindow', { id: m.id });
          break;
        case 'addSession':
          if (m.by === 'key') await vscode.commands.executeCommand('werkplek.addSessionHere');
          else if (typeof m.id === 'string') await vscode.commands.executeCommand('werkplek.addSession', { id: m.id });
          break;
        case 'startTask': {
          // A click in the list (no place chosen by dragging): the owner says where it starts.
          if (m.ask === true) { await vscode.commands.executeCommand('werkplek.startTask', { id: m.id, choose: true, win }); break; }
          aimAt(m.sheetId, win);
          await vscode.commands.executeCommand('werkplek.startTask', { id: m.id, win });
          const g = store.groups().find(x => !x.closed && x.todoId === m.id);
          if (g && m.before && g.sheetId) { moveGroup(store, g.id, g.sheetId, m.before, folder); await current?.settle(); }
          break;
        }
        case 'closeGroup': await vscode.commands.executeCommand('werkplek.closeGroup', { id: m.id }); break;
        case 'closeSession':
          if (m.by === 'key') await vscode.commands.executeCommand('werkplek.closeActiveSession');
          else if (typeof m.key === 'string') await vscode.commands.executeCommand('werkplek.stopSession', { key: m.key });
          break;
        case 'finishTask': if (typeof m.id === 'string') await vscode.commands.executeCommand('werkplek.finishTask', { id: m.id, step: 'ask' }); break;
        case 'finishNow': if (typeof m.id === 'string') await vscode.commands.executeCommand('werkplek.finishTask', { id: m.id, step: 'do' }); break;
        case 'toggleSide': await vscode.commands.executeCommand('werkplek.toggleSide'); break;
        case 'addTodo': if (typeof m.title === 'string') await addTodo(m.title); break;
        case 'scored': if (typeof m.id === 'string') celebrate(m.kind === 'task' ? 'task' : 'todo', m.id, typeof m.title === 'string' ? m.title : ''); break;
        case 'tickTodo': {
          if (typeof m.id !== 'string') break;
          const failed = await closeTodo(m.id);
          if (failed) void vscode.window.showWarningMessage(`De todo is niet afgevinkt: ${failed}.`);
          await refresh();
          break;
        }
        case 'timer':
          if (typeof m.id === 'string' && ['start', 'pause', 'resume', 'stop'].includes(m.action)) askVandaag(m.action, m.id, 'Vandaag draait niet, dus de timer is niet aangepast. Open Vandaag en probeer het opnieuw.');
          break;
        case 'looseTimer': {
          // A timer for no todo: started with minutes (none = a stopwatch), or pointed at by its own id.
          const missed = 'Vandaag draait niet, dus de losse timer is niet aangepast. Open Vandaag en probeer het opnieuw.';
          if (m.action === 'start') askVandaag('startFree', undefined, missed, typeof m.minutes === 'number' && m.minutes > 0 ? { minutes: Math.round(m.minutes) } : {});
          else if (typeof m.id === 'string' && ['pause', 'resume', 'stop'].includes(m.action)) askVandaag(m.action, undefined, missed, { sessionId: m.id });
          break;
        }
        case 'unmarkDone': if (typeof m.id === 'string') await vscode.commands.executeCommand('werkplek.unmarkDone', { id: m.id }); break;
        case 'renameGroup': await vscode.commands.executeCommand('werkplek.rename', { id: m.id }); break;
        case 'linkTodo': if (typeof m.id === 'string') await vscode.commands.executeCommand('werkplek.linkTodo', { id: m.id }); break;
        case 'renameSession': await vscode.commands.executeCommand('werkplek.rename', { key: m.key }); break;
        case 'renameSheet': await vscode.commands.executeCommand('werkplek.renameSheet', { id: m.id }); break;
        case 'closeSheet': await vscode.commands.executeCommand('werkplek.closeSheet', { id: m.id }); break;
        case 'newGroup': aimAt(m.sheetId, win); await vscode.commands.executeCommand('werkplek.newGroup', { win }); break;
        case 'front': saveFront(store, m.groupId, m.key); break;
        case 'widths': saveWidths(store, m.sheetId, m.widths ?? {}); break;
        case 'screenWidths': if (typeof m.screen === 'string') saveScreenShares(store, m.screen, m.widths ?? {}); break;
        default: break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`Werkplek: ${(e as Error).message}`);
    }
    await refresh();
  }

  let lastTodoist = 0;
  const todoistSoon = (): void => {
    if (Date.now() - lastTodoist < 10_000) return;
    lastTodoist = Date.now();
    void refreshTodoist();
  };
  /**
   * Chats of this project whose account hit its limit go on with the next free account of the project's rotation
   * (its standard account, then its reserves, round again); only when a reserve is set. The hook marks a limit
   * (report.sh: <key>.limit); the screen is the back-up for a turn the hook missed. An account that is out stays
   * out until the reset time its screen gave (else five hours). With every account out a chat waits, and goes on
   * by itself as soon as one is free again.
   */
  let checkingLimits = false;
  const limitShown = new Map<string, boolean>();
  const clock = (t: number): string => new Date(t).toLocaleString('nl-NL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const checkLimits = async (): Promise<void> => {
    if (demo || checkingLimits) return;
    const backups = store.projectBackups(folder);
    if (!backups.length) {
      // No reserve (any more): nothing waits for one. A wait left on disk would keep its chat awake for good.
      const left = store.waitingForAccount();
      if (left.size) {
        const mine = new Set(store.sheets().filter(sh => here(sh.folder, folder)).map(sh => sh.id));
        for (const g of store.groups()) if (!g.closed && g.sheetId && mine.has(g.sheetId)) for (const s of g.sessions) if (left.has(s.key)) store.setWaitingForAccount(s.key, false);
      }
      return;
    }
    checkingLimits = true;
    try {
      const standard = chooseStarter(starters(), { project: store.projectAccount(folder), global: vscode.workspace.getConfiguration('werkplek').get<string>('defaultStarter') || FALLBACK_STARTER }).starter.name;
      const rotation = [standard, ...backups];
      const mine = new Set(store.sheets().filter(sh => here(sh.folder, folder)).map(sh => sh.id));
      let alive = await tmux.alive();
      let asleep = store.asleep();
      let reports = store.reports();
      const all = accounts(starters());
      let waits = store.waitingForAccount();
      for (const g of store.groups()) {
        if (g.closed || !g.sheetId || !mine.has(g.sheetId)) continue;
        for (const s of g.sessions) {
          if (s.kind !== 'claude' || !alive.has(s.key) || asleep.has(s.key)) continue;
          const markedAt = store.limitMarkedAt(s.key);
          // A mark is newer than what was read before the loop: the hook writes it just before the report.
          if (markedAt !== null) reports = store.reports();
          const running = reports.get(s.key)?.status === 'running';
          const screen = running ? '' : await tmux.capture(s.key);
          const shows = !running && screenHitLimit(screen);
          const before = limitShown.get(s.key);
          // The screen counts only when the message comes up while this window looks: a resumed chat can show an old one.
          // A look while it runs says nothing: the message of before may still stand there when its turn ends.
          if (!running) limitShown.set(s.key, shows);
          // A mark counts once the chat stands still (a chat that runs went on by itself; its hook drops the mark).
          const hit = (markedAt !== null && !running) || (shows && before === false);
          if (hit) {
            // Counted from when the limit was hit: a mark nobody took up (no reserve then, a window that was closed) may be days old.
            const at = markedAt ?? Date.now();
            const until = limitResetAt(screen, new Date(at)) ?? store.accountsOut()[s.starter] ?? at + DEFAULT_OUT_MS;
            if (until <= Date.now()) { store.clearLimitMark(s.key); continue; }       // that limit is over: nothing to move
            store.markAccountOut(s.starter, until);
          } else if (!waits.has(s.key)) continue;
          else if (running || !shows) { store.setWaitingForAccount(s.key, false); continue; }   // the owner went on with it himself
          const out = store.accountsOut();
          if (!hit && out[s.starter] === undefined) {
            // Waited for its own account, which is free again: it goes on where it is. Only in an input line:
            // a menu of Claude (what to do at a limit) is closed first, and the words come at the next look.
            if (readScreen(screen) !== 'ready') { await tmux.press(s.key, 'Escape'); continue; }
            store.setWaitingForAccount(s.key, false);
            await tmux.type(s.key, 'ga verder');
            continue;
          }
          const to = rotationTarget(s.starter, rotation, all, out);
          if (!to) {
            store.clearLimitMark(s.key);
            if (!waits.has(s.key)) {
              store.setWaitingForAccount(s.key, true);
              const free = Math.min(...rotation.map(a => out[a] ?? Infinity));
              void vscode.window.showWarningMessage(`"${s.name}": alle accounts zitten aan hun limiet (${rotation.join(', ')}). Hij gaat vanzelf verder${Number.isFinite(free) ? ` rond ${clock(free)}` : ''}.`);
            }
            continue;
          }
          if (switching.has(s.key) || !store.claimLimit(s.key)) continue;      // the owner switches it now, or another window is on it
          store.setWaitingForAccount(s.key, false);
          try { await vscode.commands.executeCommand('werkplek.autoSwitch', { key: s.key, to }); }
          finally { store.releaseLimit(s.key); }
          // A switch takes up to a minute and a half: what was read before it is old by now.
          alive = await tmux.alive();
          asleep = store.asleep();
          reports = store.reports();
          waits = store.waitingForAccount();
        }
      }
    } catch { /* next look */ } finally { checkingLimits = false; }
  };
  const limitLook = demo ? undefined : setInterval(() => { void checkLimits(); }, 15_000);

  const everyMinute = setInterval(todoistSoon, 60_000);
  const liveness = setInterval(() => { if (vscode.window.state.focused) void refresh(); }, 15_000);
  // Agents that waited untouched long enough fall asleep, in every window alike (a session sleeps once: see Store.markAsleep).
  const sleepy = demo ? undefined : setInterval(() => { void sleepQuiet(); }, 60_000);
  const watcher = store.watch(() => { void refresh(); if (store.anyLimit()) void checkLimits(); });
  const vandaagWatcher = vandaagOn ? vandaag.watch(() => { void refresh(); }) : { dispose: () => undefined };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('werkplek.toggleView', async () => {
      await vscode.workspace.getConfiguration('werkplek').update('sheetBar', !barWanted(), vscode.ConfigurationTarget.Global);
      await refresh();
    }),
    vscode.commands.registerCommand('werkplek.open', () => { openBoard(true); }),
    vscode.commands.registerCommand('werkplek.noop', () => { /* a key the terminal on the board keeps for itself */ }),
    vscode.workspace.onDidChangeConfiguration(e => {
      const font = e.affectsConfiguration('terminal.integrated') || e.affectsConfiguration('editor.fontFamily');
      if (font) board.setFont(termFont());        // the terminals that are open take the new font at once
      if (font || e.affectsConfiguration('werkplek')) void refresh();
    }),
    vscode.commands.registerCommand('werkplek.refresh', () => refreshTodoist()),
    vscode.commands.registerCommand('werkplek.setup', async () => { await setup.apply(); void vscode.window.showInformationMessage('De editor is ingericht als werkplek. Terugdraaien kan met "Werkplek: Inrichting terugdraaien".'); }),
    vscode.commands.registerCommand('werkplek.undoSetup', async () => { void vscode.window.showInformationMessage((await setup.undo()) ? 'De oude instellingen staan terug.' : 'Er viel niets terug te draaien.'); }),
    vscode.commands.registerCommand('werkplek.quit', () => quit({ store, tmux, ask: n => quitWith.ask(n), exit: () => quitWith.exit() })),
    vscode.window.registerUriHandler({ handleUri: uri => { void current?.handleUri(uri); } }),
    board.onDidChange(() => { void refresh(); }),
    vscode.window.onDidChangeWindowState(s => { if (s.focused) todoistSoon(); }),
    { dispose: () => { clearInterval(everyMinute); clearInterval(liveness); if (limitLook) clearInterval(limitLook); if (sleepy) clearInterval(sleepy); watcher.dispose(); vandaagWatcher.dispose(); current = undefined; } },
  );

  current = {
    store, tmux, runner, board, setup, demo, folder, starters, refresh, refreshTodoist, closeTodo, openTodos, celebrate, vandaag, resumeAll, sleep, sleepQuiet, switching, processes,
    lastState: () => state, postCount: () => posts, handleMessage,
    liveElsewhere: x => liveElsewhere(x),
    tasks: () => tasks,
    showGroup: (id, focusKey) => { runner.clearMessages(); return showGroup(id, { store, layout: board, windowFolder: folder, openFolder, focusKey }); },
    showSheet: id => { runner.clearMessages(); return showSheet(id, { store, layout: board, windowFolder: folder, openFolder }); },
    showSession: async key => {
      const g = store.groups().find(x => !x.closed && x.sessions.some(s => s.key === key));
      return g ? current!.showGroup(g.id, key) : 'missing';
    },
    sheetsHere: () => store.sheets().filter(s => here(s.folder, folder)),
    moveTask: async (id, sheetId, before, win = 'main') => {
      const was = store.group(id);
      const from = was?.sheetId ? store.sheet(was.sheetId) : null;
      const to = moveGroup(store, id, sheetId, before, folder);
      if (to && sheetId === null && win === '2') setWin(store, to.id, '2');      // a sheet of its own, in the window it was dropped in
      // A sheet of another window: that window must let go of the task, or take it in.
      const others = [...new Set([from, to].filter(s => s && s.folder !== null && routeGroup(s, folder) === 'other').map(s => s!.folder))];
      for (const f of others) store.postRequest(f, { sync: true });
      await current!.settle();
      // A tab that the other window still showed could not open here yet: look once more when it has let go.
      if (others.length) setTimeout(() => { void current?.settle(); }, 2000);
    },
    settle: async focusKey => {
      // A sheet that lost its last task goes, unless it is the one in view.
      try { pruneSheets(store, new Date(), board.waiting()); } catch { /* next time */ }
      await refresh();
      if (focusKey) await current?.showSession(focusKey);
    },
    handleUri: async uri => {
      const id = groupInUri(uri);
      const shown = id ? await current!.showGroup(id) : 'missing';
      if (shown === 'missing') void vscode.window.showInformationMessage('Deze groep bestaat niet meer.');
      await refresh();
      return shown;
    },
    setOpenFolder: f => { openFolder = f ?? openFolderWindow; },
    setQuit: q => { quitWith = q ?? realQuit; },
    setSource: s => { override = s; },
    setPatience: ms => { patience = ms ?? 3000; },
    setPrompts: p => { prompts = p ?? editorPrompts; },
    setStarters: s => { starterOverride = s; },
    setLiveElsewhere: f => { liveElsewhere = f ?? realLive; },
    followTitles,
    setTitles: f => { titleOf = f ?? realTitle; },
  };
  registerCommands(ctx, current, () => prompts);
  lastTodoist = Date.now();
  // First what is on disk, at once; Todoist (keychain, network) may take its time or fail.
  await refresh();
  if (demo) await refreshTodoist(); else void refreshTodoist();
  // Cmd+Q is ours only once the Werkplek really runs: a failed start must not leave the editor without a way to quit.
  void vscode.commands.executeCommand('setContext', 'werkplek.active', true);
  if (!demo) {
    // Only the first window asks the new question: a marker on disk that one window gets.
    const claim = (name: string): boolean => {
      try { fs.closeSync(fs.openSync(path.join(store.dir, `${name}.asked`), 'wx')); return true; } catch { return false; }
    };
    void setup.offer(undefined, claim);
  }
  // The board is the window: it opens by itself (after a reload the editor brings it back on its own).
  // A window without a folder is the start screen with the recent projects: no board over it.
  if (folder || demo) setTimeout(() => { if (!board.isOpen()) openBoard(false); else clearChrome(); }, demo ? 200 : 1500);
  // Everything resumes by itself when the editor opens.
  void resumeAll().then(() => refresh());
  return current;

  /** Opens the board and moves the editor's own side bars and panel out of view in this window. */
  function openBoard(takeFocus: boolean): void {
    board.open(takeFocus);
    clearChrome();
  }
}

/** The side bar, the panel and the chat on the right are out of view in a Werkplek window (one click away to bring back). */
function clearChrome(): void {
  for (const c of ['workbench.action.closeSidebar', 'workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar']) void vscode.commands.executeCommand(c);
}

/** The terminal font of the editor, for the board's terminals. */
function termFont(): BoardState['font'] {
  const t = vscode.workspace.getConfiguration('terminal.integrated');
  const e = vscode.workspace.getConfiguration('editor');
  const family = t.get<string>('fontFamily') || e.get<string>('fontFamily') || 'Menlo, Consolas, monospace';
  const size = t.get<number>('fontSize') || 13;
  const lineHeight = t.get<number>('lineHeight') || 1.2;
  return { family, size, lineHeight: lineHeight < 1 ? 1.2 : lineHeight };
}

export function deactivate(): void { /* sessions live in tmux: nothing to stop */ }
