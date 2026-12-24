import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Group, Session, Sheet, Win } from '../core/model';
import { boardLayout } from '../core/board';
import { groupsOn, homeSheet, lastPlace, screenOf, setWin, sheetColor, sheetsFor, splitSheet } from '../core/sheets';
import { FALLBACK_STARTER, Starter, accounts, chooseStarter } from '../core/starters';
import { IS_WIN, hostKind } from '../core/platform';
import { descendants } from '../core/sleep';
import { accountSlug, accountStarter, configDirFromText, makeAccountDir, stateFileOf, trustFolder } from '../core/limits';
import { newId } from '../core/store';
import { keysFor, readScreen } from '../core/accountswitch';
import { claudeSessionOfPid } from '../core/claude';
import type { Werkplek } from './extension';

/** Every question a command can ask. The editor tests answer these themselves. */
export interface Prompts {
  pick<T extends { label: string }>(items: T[], placeholder: string): Promise<T | undefined>;
  input(prompt: string, value?: string): Promise<string | undefined>;
  /** A modal with one action button and "Annuleren". */
  confirm(message: string, action: string, detail?: string): Promise<boolean>;
  /** A modal with several action buttons and "Annuleren": the one chosen, undefined for Annuleren. */
  choose?(message: string, detail: string, options: string[]): Promise<string | undefined>;
  folder(fallback: string): Promise<string | undefined>;
}

export const editorPrompts: Prompts = {
  pick: (items, placeHolder) => Promise.resolve(vscode.window.showQuickPick(items, { placeHolder })),
  input: (prompt, value) => Promise.resolve(vscode.window.showInputBox({ prompt, value })),
  confirm: async (message, action, detail) =>
    (await vscode.window.showWarningMessage(message, { modal: true, detail }, { title: action }, { title: 'Annuleren', isCloseAffordance: true }))?.title === action,
  choose: async (message, detail, options) => {
    const items: vscode.MessageItem[] = [...options.map(title => ({ title })), { title: 'Annuleren', isCloseAffordance: true }];
    const choice = (await vscode.window.showWarningMessage(message, { modal: true, detail }, ...items))?.title;
    return choice && options.includes(choice) ? choice : undefined;
  },
  folder: async fallback => {
    const other = { label: 'Andere map…', description: '' };
    const here = { label: path.basename(fallback) || fallback, description: fallback };
    const choice = await vscode.window.showQuickPick([here, other], { placeHolder: 'In welke map start de sessie?' });
    if (!choice) return undefined;
    if (choice !== other) return fallback;
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: vscode.Uri.file(fallback), openLabel: 'Kies map' });
    return picked?.[0]?.fsPath;
  },
};

/** What a command gets from a sidebar click or a context menu: a group or sheet id, or a session key. */
type Target = { id?: string; key?: string; groupId?: string; choose?: boolean; step?: 'ask' | 'do'; nr?: number; win?: Win; to?: string } | undefined;

const PLAIN_ID = /^[A-Za-z0-9._-]+$/;

/** When an account that is out can go on again: "wo 15:00". */
const until = (t: number): string => new Date(t).toLocaleString('nl-NL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** Whether a process still lives. */
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

export function registerCommands(ctx: vscode.ExtensionContext, w: Werkplek, prompts: () => Prompts): void {
  const openGroups = (): Group[] => w.store.groups().filter(g => !g.closed);

  /** The group a command is about: the one clicked, or one chosen from the list. */
  async function groupOf(target: Target, placeholder: string): Promise<Group | undefined> {
    const id = target?.id ?? target?.groupId;
    if (id) return w.store.group(id) ?? undefined;
    const choice = await prompts().pick(openGroups().map(g => ({ label: g.name, id: g.id })), placeholder);
    return choice ? w.store.group(choice.id) ?? undefined : undefined;
  }

  const uniqueName = (g: Group, wanted: string): string => {
    const taken = new Set(g.sessions.map(s => s.name));
    if (!taken.has(wanted)) return wanted;
    for (let n = 2; ; n++) if (!taken.has(`${wanted} ${n}`)) return `${wanted} ${n}`;
  };

  const globalStarter = (): string => vscode.workspace.getConfiguration('werkplek').get<string>('defaultStarter') || FALLBACK_STARTER;
  /** What decides the account of a new session on this sheet: the sheet, else the project (this window's folder), else the owner's default. */
  const standardFor = (sheetId: string | null) => ({
    sheet: sheetId ? w.store.sheet(sheetId)?.account ?? null : null, project: w.store.projectAccount(w.folder), global: globalStarter(),
  });
  const FROM = { sheet: 'standaard van dit werkblad', project: 'standaard van dit project', global: 'standaard' } as const;

  /**
   * Adds a session to the group. Without `ask` it starts at once with the default starter (Claude 2
   * unless the owner set another) in the folder the group last used; with `ask` the owner chooses
   * starter and folder. Undefined = the owner cancelled.
   */
  async function addSessionTo(groupId: string, ask: boolean, only?: (s: Starter) => boolean, agentId?: string): Promise<Session | undefined> {
    const before = w.store.group(groupId);
    if (!before) return undefined;
    const fallback = before.sessions[before.sessions.length - 1]?.cwd || w.folder || os.homedir();
    const usable = w.starters().filter(s => !only || only(s));
    const chosen = chooseStarter(usable, standardFor(before.sheetId));
    let starter: { starter: Starter } | undefined;
    let cwd: string | undefined = fallback;
    if (ask) {
      // The one a plus would take stands first, so Enter keeps it.
      const ordered = [chosen.starter, ...usable.filter(s => s !== chosen.starter)];
      starter = await prompts().pick(ordered.map(s => ({ label: s.name, description: s === chosen.starter ? FROM[chosen.from] : undefined, starter: s })), 'Waarmee start de sessie?');
      if (!starter) return undefined;
      cwd = await prompts().folder(fallback);
      if (!cwd) return undefined;
    } else {
      starter = { starter: chosen.starter };
    }
    const chosenCwd = cwd;
    let session: Session | undefined;
    w.store.updateGroup(groupId, g => {
      const st = starter.starter;
      session = {
        key: newId('s'), starter: st.name, kind: st.kind, cwd: chosenCwd, name: uniqueName(g, st.name), stopped: false, autoName: null,
        agentId: agentId ?? (st.kind === 'claude' ? crypto.randomUUID() : null),
      };
      g.sessions.push(session);
    });
    return session;
  }

  /**
   * A chat goes on with another account: its process stops and the same conversation is resumed with the
   * other one (the accounts share their conversations). `auto`: after a limit, without questions, and the
   * agent is told to go on. True when the chat runs with the other account.
   */
  async function switchAccount(key: string, to: string, auto: boolean): Promise<boolean> {
    // One switch at a time per chat: the owner's and the one of a limit would stop each other's process.
    if (w.switching.has(key)) return false;
    const group = openGroups().find(g => g.sessions.some(s => s.key === key));
    const session = group?.sessions.find(s => s.key === key);
    if (!group || !session || session.kind !== 'claude' || session.starter === to) return false;
    w.switching.add(key);
    // The terminal on the page waits for the new process (it is told when to open again; no reload needed).
    w.board.holdViews(key, `Wisselt naar ${to}…`);
    try { return await switchTo(group, session); } finally { w.switching.delete(key); w.board.releaseViews(key); }

    async function switchTo(group: Group, session: Session): Promise<boolean> {
      const old = session.starter;
      const pause = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
      const stopAndWait = async (): Promise<void> => {
        const pid = await w.tmux.panePid(key);
        await w.tmux.stop(key);
        // Its process needs a moment to go; until then the conversation still counts as running elsewhere.
        for (let i = 0; i < 50; i++) {
          if (!(pid && pidAlive(pid)) && (!session.agentId || w.liveElsewhere(session) === null)) break;
          await pause(100);
        }
      };
      const setStarter = (name: string, rename: boolean): void => { w.store.updateGroup(group.id, g => {
        const s = g.sessions.find(x => x.key === key);
        if (!s) return;
        const was = s.starter;
        s.starter = name;
        if (rename && (s.name === was || s.name.startsWith(`${was} `) && /^\d+$/.test(s.name.slice(was.length + 1)))) s.name = uniqueName(g, name);   // a name that only said the account follows it
      }); };
      /** The chat as it is now; null once it (or its task, or its sheet) was closed: then nothing of it is started again. */
      const current = (): { g: Group; s: Session } | null => {
        const g = w.store.group(group.id);
        const s = g && !g.closed ? g.sessions.find(x => x.key === key) : undefined;
        return g && s ? { g, s } : null;
      };
      const start = async (quiet: boolean): Promise<boolean> => {
        const c = current();
        return !!c && w.runner.ensureRunning(c.g, c.s, quiet);
      };
      // The folder was trusted with the other account: the new one does not ask it again.
      const starter = w.starters().find(x => x.name === to);
      if (starter) { try { trustFolder(stateFileOf(await configDirOf(starter), os.homedir()), session.cwd); } catch { /* Claude asks it; the question is answered below */ } }
      await stopAndWait();
      setStarter(to, true);
      const pair = `${old}→${to}`;
      const always = (): string[] => ctx.globalState.get<string[]>('werkplek.copyAlways', []);
      const title = auto ? `"${session.name}": ${old} zit aan zijn limiet, verder met ${to}…` : `"${session.name}" wisselt naar ${to}…`;
      // It takes a while (Claude reads the whole conversation again): the terminal shows it, the status bar says it is busy.
      let copied = false;
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, async () => {
        if (!current()) return 'gone' as const;
        if (!(await start(true))) return current() ? 'failed' as const : 'gone' as const;
        w.board.releaseViews(key);         // the terminal opens on the new process: Claude's questions show while they are answered
        // By itself (a limit) nothing jumps and the keyboard stays where the owner types: its terminal opened again by itself.
        if (!auto) await w.showGroup(group.id, key);
        // Each question is answered again when the keys got lost (at most three times), never faster than every 2.5 s.
        const answered = new Map<string, { n: number; at: number }>();
        let questions = 0;
        let until = Date.now() + 90_000;
        while (Date.now() < until) {
          let text = await w.tmux.capture(key);
          const screen = readScreen(text);
          if (screen === 'ready') return 'ready' as const;
          questions = screen === 'question' ? questions + 1 : 0;
          if (questions >= 4) return 'question' as const;     // a question of Claude that only the owner can answer
          if (screen === 'trust' || screen === 'otherAccount' || screen === 'copyConfirm') {
            const last = answered.get(screen) ?? { n: 0, at: 0 };
            if (last.n < 3 && Date.now() - last.at > 2500) {
              if (screen === 'otherAccount' && last.n === 0 && !auto && !always().includes(pair)) {
                const answer = await askCopy(session.name, old, to);
                until = Date.now() + 90_000;        // the time it took to decide does not count
                if (answer === 'no') return 'declined' as const;
                if (answer === 'always') await ctx.globalState.update('werkplek.copyAlways', [...always(), pair]);
                // Meanwhile the owner may have answered in the terminal itself: look again before pressing.
                text = await w.tmux.capture(key);
                if (readScreen(text) !== 'otherAccount') continue;
              }
              if (screen === 'otherAccount') copied = true;
              answered.set(screen, { n: last.n + 1, at: Date.now() });
              await w.tmux.press(key, ...keysFor(screen, text));
            }
          } else if (!(await w.tmux.alive()).has(key)) return current() ? 'failed' as const : 'gone' as const;       // closed meanwhile: its process was stopped on purpose
          await pause(300);
        }
        return 'slow' as const;
      });
      if (result === 'declined' || result === 'failed') {
        // Back to the account it had, the same conversation.
        w.board.holdViews(key, `Terug naar ${old}…`);
        const why = result === 'failed' ? (w.runner.lastError() || w.runner.lastNotice()) : '';
        await stopAndWait();
        setStarter(old, true);
        if (!current()) return false;         // closed meanwhile: nothing to bring back
        const back = await start(true);
        w.board.releaseViews(key);
        await w.showGroup(group.id, key);
        if (result === 'failed') void vscode.window.showErrorMessage(`"${session.name}" kwam niet op met ${to}${why ? ` (${why})` : ''}. ${back ? `Hij gaat verder met ${old}.` : 'Klik op de tab om hem weer te starten.'}`);
        return false;
      }
      if (result === 'gone') return false;
      if (result === 'question') { void vscode.window.showWarningMessage(`"${session.name}": Claude vraagt iets bij ${to}. Beantwoord het in de tab.`); return false; }
      if (result === 'slow') { void vscode.window.showWarningMessage(`"${session.name}" is na anderhalve minuut nog niet klaar met ${to}. Kijk in de tab of Claude iets vraagt.`); return false; }
      // A copy has its own conversation id: from now on the session resumes that one. (It can take a moment to show.)
      const pid = await w.tmux.panePid(key);
      // Under tmux the session's process is the agent itself; under the session host (Windows) the agent runs below the shell of the session.
      const pids = pid ? [pid, ...(hostKind() === 'pty' ? descendants((await w.processes()) ?? [], pid) : [])] : [];
      for (let i = 0; pids.length && i < (copied ? 40 : 20); i++) {
        const id = pids.map(p => claudeSessionOfPid(p)).find(x => !!x) ?? null;
        if (id && id !== session.agentId) {
          w.store.updateGroup(group.id, g => { const s = g.sessions.find(x => x.key === key); if (s) s.agentId = id; });
          w.store.markUsed(key, id);
          break;
        }
        if (id && !copied) break;
        await pause(150);
      }
      if (auto) {
        // The resumed conversation is drawn first; only an input line that stands still takes the words.
        for (let i = 0; i < 40 && !(await w.tmux.capture(key)).includes('⏵⏵'); i++) await pause(250);
        await pause(1000);
        if (!current()) return true;
        if (readScreen(await w.tmux.capture(key)) !== 'ready') {
          void vscode.window.showWarningMessage(`"${session.name}" staat op ${to}, maar Claude vraagt iets. Kijk in de tab.`);
          return true;
        }
        await w.tmux.type(key, 'ga verder');
        void vscode.window.showInformationMessage(`"${session.name}" gaat verder met ${to}: ${old} zat aan zijn limiet.`);
      }
      return true;
    }
  }

  /** The Claude chat a command is about: the one clicked, else the one with the keyboard. */
  async function claudeSession(target: Target): Promise<Session | undefined> {
    const key = target?.key ?? w.board.focusedKey();
    const session = key ? openGroups().flatMap(g => g.sessions).find(s => s.key === key) : undefined;
    if (!session) { void vscode.window.showInformationMessage('Klik eerst in de sessie die van account moet wisselen.'); return undefined; }
    if (session.kind !== 'claude') { void vscode.window.showInformationMessage('Alleen een Claude-sessie kan van account wisselen.'); return undefined; }
    return session;
  }

  /** A chat that is busy is only interrupted when the owner says so. */
  async function mayInterrupt(key: string): Promise<boolean> {
    if (w.store.reports().get(key)?.status !== 'running' || !(await w.tmux.alive()).has(key)) return true;
    return prompts().confirm('De sessie is nog bezig.', 'Toch wisselen', 'Wat hij nu doet wordt onderbroken; het gesprek gaat verder met het andere account.');
  }

  /** Whether the copy to another organisation may go ahead: once, always for this pair of accounts, or not. */
  async function askCopy(name: string, old: string, to: string): Promise<'yes' | 'always' | 'no'> {
    const message = `"${name}" kopiëren naar ${to}?`;
    const detail = `Dit gesprek begon bij een andere organisatie. Claude zet het verder als kopie bij ${to}: die organisatie krijgt de geschiedenis (ook de gelezen bestanden) en haar beheerders kunnen die inzien. Het origineel blijft bij ${old}.\n\nDe eerste reactie is daarna trager: Claude leest het gesprek opnieuw, zijn eerdere denkwerk van de andere organisatie kan niet mee.`;
    const p = prompts();
    if (!p.choose) return (await p.confirm(message, 'Kopieer en ga verder', detail)) ? 'yes' : 'no';
    const once = 'Kopieer en ga verder';
    const all = `Altijd kopiëren van ${old} naar ${to}`;
    const choice = await p.choose(message, detail, [once, all]);
    return choice === once ? 'yes' : choice === all ? 'always' : 'no';
  }

  /** The config dir of an account: from its command, or from the shell function it calls (asked of zsh, as a session would). */
  async function configDirOf(st: Starter): Promise<string> {
    const home = os.homedir();
    if (st.start.includes('CLAUDE_CONFIG_DIR=')) return configDirFromText(st.start, home);
    const cmd = st.start.trim().split(/\s+/)[0] ?? '';
    // Windows has no shell functions of the owner to ask: an account without CLAUDE_CONFIG_DIR in its command is ~/.claude.
    if (IS_WIN || !/^[A-Za-z0-9._-]+$/.test(cmd)) return configDirFromText('', home);
    const text = await new Promise<string>(resolve => {
      execFile('/bin/zsh', ['-ilc', `whence -f ${cmd}`], { timeout: 5000, env: { HOME: home, USER: os.userInfo().username, PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin' } },
        (_err, stdout) => resolve(String(stdout ?? '')));
    });
    return configDirFromText(text, home);
  }

  /** The window a command was given in: the page says so (a click, its right-click menu); else the one last worked in. */
  const workWin = (t: Target): Win => (t?.win === '2' || t?.win === 'main' ? t.win : w.board.lastWindow());

  /** A new task comes on the sheet the window shows; without one it gets a sheet of its own (in that window). */
  const newGroup = (name: string, todoId: string | null, win: Win): Group => {
    const sheet = homeSheet(w.store, w.folder, name, win, w.board.isOpen('2'));
    const g: Group = {
      id: newId('g'), todoId, name, color: { ...sheet.color }, folder: sheet.folder, doneMarked: false, tickedOffAt: null,
      closed: false, createdAt: new Date().toISOString(), closedAt: null, sheetId: sheet.id, pos: lastPlace(w.store, sheet.id), autoName: null, sessions: [],
    };
    w.store.createGroup(g);
    return g;
  };

  /** Started by accident: every session is an agent nobody typed in yet. There is nothing to lose, so no question. */
  const untouched = (group: Group): boolean => {
    const reports = w.store.reports();
    return group.sessions.every(s => s.kind !== 'shell' && reports.get(s.key)?.used === false);
  };

  /** A task that hangs on a todo that is still open, and was worked in: closing it asks whether the todo is done too. */
  const asksTick = (group: Group): boolean => !!group.todoId && !group.tickedOffAt && !untouched(group);
  const TICK = 'Afvinken en sluiten', ONLY = 'Alleen sluiten';
  /** Close with or without ticking the todo off; undefined = cancelled. */
  async function askTick(message: string, detail: string): Promise<'tick' | 'close' | undefined> {
    const p = prompts();
    if (p.choose) { const c = await p.choose(message, detail, [TICK, ONLY]); return c === TICK ? 'tick' : c === ONLY ? 'close' : undefined; }
    return (await p.confirm(message, ONLY, detail)) ? 'close' : undefined;      // answers without a choice (older tests): close, the todo stays open
  }

  /**
   * Finishing a task: its todo is ticked off in Todoist, its sessions stop and it closes, done. When Todoist
   * says no nothing is closed (false) and the owner hears why.
   */
  async function finishGroup(group: Group): Promise<boolean> {
    if (group.todoId) {
      const failed = await w.closeTodo(group.todoId);
      if (failed) { void vscode.window.showWarningMessage(`"${group.name}" is niet afgerond: ${failed}. Er is niets gesloten.`); return false; }
    }
    for (const s of group.sessions) w.board.views.detachSession(s.key);
    for (const s of group.sessions) await w.tmux.stop(s.key);
    const now = new Date().toISOString();
    w.store.updateGroup(group.id, g => { g.doneMarked = true; g.closed = true; g.closedAt = now; });
    return true;
  }

  /** Stops the sessions of a group, lets go of their terminals and keeps its record as closed. */
  async function endGroup(group: Group): Promise<void> {
    for (const s of group.sessions) w.board.views.detachSession(s.key);
    for (const s of group.sessions) await w.tmux.stop(s.key);
    w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
  }

  /** The sheet a command is about: the one clicked, or one chosen from the list. */
  async function sheetOf(target: Target, placeholder: string): Promise<Sheet | undefined> {
    if (target?.id) return w.store.sheet(target.id) ?? undefined;
    const choice = await prompts().pick(w.sheetsHere().map(s => ({ label: s.name, id: s.id })), placeholder);
    return choice ? w.store.sheet(choice.id) ?? undefined : undefined;
  }

  async function startTask(target: Target, ask: boolean): Promise<void> {
    const todoId = target?.id;
    const task = w.tasks()?.find(t => t.id === todoId);
    if (!todoId || !task) return;
    const existing = openGroups().find(g => g.todoId === todoId);
    const win = workWin(target);
    if (!existing && target?.choose) {
      // Not begun yet: it never lands on the open sheet by itself. The owner chooses: here, or a sheet of its own.
      const active = w.store.activeSheet(w.folder, win);
      const open = active ? w.store.sheet(active) : null;
      if (open) {
        const where = await prompts().pick([
          { label: `Nieuwe sessie op "${open.name}"`, fresh: false },
          { label: 'Nieuw werkblad', fresh: true },
        ], `Waar start je "${task.title}"?`);
        if (!where) return;
        if (where.fresh) w.store.setActiveSheet(w.folder, null, win);
      }
    }
    const group = existing ?? newGroup(task.title, todoId, win);
    const session = await addSessionTo(group.id, ask);
    if (!session) {
      // Cancelled: a group that was made for this click and has nothing in it goes away again.
      if (!existing) { w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); }); await w.settle(); }
      return;
    }
    await w.showGroup(group.id, session.key);
  }

  /** The task Cmd+T and Cmd+W are about: the one last clicked or typed in, else the one whose session has the keyboard. */
  const selectedGroup = (): Group | undefined => {
    // Only a task that is in view: the one last clicked may stand on a sheet the owner left since, or in the other window.
    const shown = w.board.active(w.board.lastWindow());
    const screen = shown ? new Set(screenOf(w.store, shown).map(s => s.id)).add(shown) : null;
    const inView = (g: Group | null | undefined): g is Group => !!g && !g.closed && (!screen || (!!g.sheetId && screen.has(g.sheetId)));
    const id = w.board.focusedGroup();
    const picked = id ? w.store.group(id) : null;
    if (inView(picked)) return picked;
    const key = w.board.focusedKey();
    const typed = key ? openGroups().find(g => g.sessions.some(s => s.key === key)) : undefined;
    return inView(typed) ? typed : undefined;
  };
  const frontOf = (g: Group): Session | undefined => {
    const front = g.sheetId ? boardLayout(w.store, g.sheetId).front[g.id] : undefined;
    return g.sessions.find(s => s.key === front) ?? g.sessions[0];
  };
  /** One press of a key reaches us twice (from the page and as the editor's shortcut): the second one is dropped. */
  const pressed = new Map<string, number>();
  const once = (k: string): boolean => {
    const now = Date.now();
    if (now - (pressed.get(k) ?? 0) < 250) return false;
    pressed.set(k, now);
    return true;
  };

  const commands: Record<string, (target: Target) => Promise<void>> = {
    /** A task of today gets its group and a first session, at once; "met…" asks starter and folder first. */
    'werkplek.startTask': target => startTask(target, false),
    'werkplek.startTaskWith': target => startTask(target, true),
    'werkplek.addSessionWith': async target => {
      const group = await groupOf(target, 'Bij welke groep komt de sessie?');
      if (!group) return;
      const session = await addSessionTo(group.id, true);
      if (session) await w.showGroup(group.id, session.key);
    },

    'werkplek.addSession': async target => {
      const group = await groupOf(target, 'Bij welke groep komt de sessie?');
      if (!group) return;
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    'werkplek.newGroup': async target => {
      // A session that hangs on nothing: it starts at once, on the open sheet. Its name can be changed afterwards.
      const taken = new Set(openGroups().map(g => g.name));
      let n = 1;
      while (taken.has(`Sessie ${n}`)) n++;
      const group = newGroup(`Sessie ${n}`, null, workWin(target));
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    /** The bar on top keeps tasks without a group behind one button: choose one and it starts. */
    'werkplek.pickTask': async () => {
      const taken = new Set(openGroups().map(g => g.todoId));
      const free = (w.tasks() ?? []).filter(t => !taken.has(t.id));
      if (!free.length) { void vscode.window.showInformationMessage('Er is geen taak van vandaag zonder groep.'); return; }
      const task = await prompts().pick(free.map(t => ({ label: t.title, id: t.id })), 'Welke taak start je?');
      if (task) await startTask({ id: task.id }, false);
    },

    'werkplek.newSheet': async target => {
      const name = (await prompts().input('Naam van het werkblad'))?.trim();
      if (!name) return;
      const sheets = w.store.sheets();
      const sheet: Sheet = {
        id: newId('w'), name, color: sheetColor(sheets), folder: w.folder,
        pos: sheets.reduce((max, s) => Math.max(max, s.pos), -1) + 1, createdAt: new Date().toISOString(), screen: null,
        ...(workWin(target) === '2' ? { win: '2' as const } : {}),     // made in the second window: it stands there
      };
      w.store.createSheet(sheet);
      await w.showSheet(sheet.id);
    },

    /** Which account new sessions on this werkblad get; "standaard" follows the project again. */
    'werkplek.sheetAccount': async target => {
      const sheet = await sheetOf(target, 'Van welk werkblad kies je het account?');
      if (!sheet) return;
      const all = w.starters();
      const below = chooseStarter(all, { project: w.store.projectAccount(w.folder), global: globalStarter() });
      const choice = await prompts().pick([
        { label: `${!sheet.account ? '$(check)' : '$(blank)'} Standaard volgen (${below.starter.name})`, description: !sheet.account ? 'actief' : FROM[below.from], name: null as string | null },
        ...accounts(all).map(a => ({ label: sheet.account === a.name ? `$(check) ${a.name}` : `$(blank) ${a.name}`, description: sheet.account === a.name ? 'actief' : undefined, name: a.name as string | null })),
      ], `Nieuwe sessies op "${sheet.name}" starten met…`);
      if (!choice) return;
      w.store.updateSheet(sheet.id, s => { if (choice.name) s.account = choice.name; else delete s.account; });
    },

    /** Which account new sessions in this project (the folder of this window) get when their werkblad has none. */
    'werkplek.projectAccount': async () => {
      const all = w.starters();
      const now = w.store.projectAccount(w.folder);
      const global = chooseStarter(all, { global: globalStarter() }).starter;
      const project = w.folder ? path.basename(w.folder) : 'algemeen';
      const choice = await prompts().pick([
        { label: `${!now ? '$(check)' : '$(blank)'} Algemene standaard (${global.name})`, description: !now ? 'actief' : 'instelling werkplek.defaultStarter', name: null as string | null },
        ...accounts(all).map(a => ({ label: now === a.name ? `$(check) ${a.name}` : `$(blank) ${a.name}`, description: now === a.name ? 'actief' : undefined, name: a.name as string | null })),
      ], `Nieuwe sessies in project "${project}" starten met…`);
      if (!choice) return;
      w.store.setProjectAccount(w.folder, choice.name);
      await w.refresh();
    },

    /**
     * The reserves of this project: at a limit a chat goes on with the next free one, round again to the standard
     * account once its limit is over. None = it waits.
     */
    'werkplek.projectBackup': async () => {
      const all = w.starters();
      const standard = chooseStarter(all, { project: w.store.projectAccount(w.folder), global: globalStarter() }).starter.name;
      const now = w.store.projectBackups(w.folder);
      const project = w.folder ? path.basename(w.folder) : 'algemeen';
      const out = w.store.accountsOut();
      const items = accounts(all).filter(a => a.name !== standard).map(a => ({ label: a.name, picked: now.includes(a.name), description: out[a.name] ? `aan limiet tot ${until(out[a.name])}` : undefined }));
      const choice = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: `Reserves van "${project}": bij een limiet gaat een chat verder met het volgende vrije account (${standard} → … → ${standard}). Niets aangevinkt = hij wacht.` });
      if (!choice) return;
      w.store.setProjectBackups(w.folder, choice.map(c => c.label));
      await w.refresh();
    },

    /** Adds a Claude account: its own folder (~/.claude-<naam>, sharing chats and skills), a starter, and a session to log in. */
    'werkplek.addAccount': async target => {
      const name = (await prompts().input('Naam van het nieuwe account (zoals het in de Werkplek heet)'))?.trim();
      if (!name) return;
      const all = w.starters();
      if (all.some(s => s.name.toLowerCase() === name.toLowerCase())) { void vscode.window.showErrorMessage(`Er is al een starter "${name}".`); return; }
      const slug = accountSlug(name);
      if (!slug) { void vscode.window.showErrorMessage('Gebruik letters of cijfers in de naam.'); return; }
      // It takes over the settings of the account new sessions here start with (MCP servers, trusted folders, hooks, CLAUDE.md).
      const from = chooseStarter(accounts(all), standardFor(null)).starter;
      const source = await configDirOf(from);
      let dir: string;
      try { dir = makeAccountDir(os.homedir(), slug, source); } catch (e) { void vscode.window.showErrorMessage((e as Error).message); return; }
      const config = vscode.workspace.getConfiguration('werkplek');
      const own = config.inspect<Starter[]>('starters')?.globalValue;
      const list = [...(own?.length ? own : all)];
      const after = list.map(s => s.kind).lastIndexOf('claude');
      list.splice(after + 1, 0, accountStarter(name, dir));
      await config.update('starters', list, vscode.ConfigurationTarget.Global);
      // A session with the new account, to log in once.
      const group = newGroup(`Inloggen ${name}`, null, workWin(target));
      const session = await addSessionTo(group.id, false, s => s.name === name);
      if (session) await w.showGroup(group.id, session.key);
      void vscode.window.showInformationMessage(`Account "${name}" staat klaar met de instellingen van ${from.name}. Typ /login in de nieuwe sessie en log in met dat account.`);
    },

    /** The account button on top: the project's account, its reserve, and a new account. */
    'werkplek.accountMenu': async target => {
      const all = w.starters();
      const standard = chooseStarter(all, { project: w.store.projectAccount(w.folder), global: globalStarter() }).starter.name;
      const backups = w.store.projectBackups(w.folder);
      const out = w.store.accountsOut();
      const state = (a: string): string => out[a] ? ` (op tot ${until(out[a])})` : '';
      const choice = await prompts().pick([
        { label: `$(account) Standaard: ${standard}${state(standard)}`, description: 'nieuwe sessies in dit project', run: 'werkplek.projectAccount' },
        { label: `$(sync) Rotatie bij limiet: ${backups.length ? [standard, ...backups].map(a => a + state(a)).join(' → ') : 'geen reserve'}`, description: 'chats gaan vanzelf verder met het volgende vrije account', run: 'werkplek.projectBackup' },
        { label: '$(add) Account toevoegen…', description: 'nieuw Claude-account met eigen login', run: 'werkplek.addAccount' },
      ], 'Accounts van dit project');
      if (choice) await vscode.commands.executeCommand(choice.run, target);
    },

    /**
     * This chat goes on with another account: its process stops and the same conversation is resumed with
     * the other one (the accounts share their conversations). Only for Claude sessions.
     */
    'werkplek.sessionAccount': async target => {
      const session = await claudeSession(target);
      if (!session) return;
      // Free accounts first; one that is out says until when.
      const out = w.store.accountsOut();
      const until = (a: string): number => out[a] ?? 0;
      const others = accounts(w.starters()).sort((a, b) => Number(until(a.name) > Date.now()) - Number(until(b.name) > Date.now()));
      const clock = (t: number): string => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
      const choice = await prompts().pick(others.map(a => ({
        label: a.name === session.starter ? `$(check) ${a.name}` : `$(blank) ${a.name}`,
        description: a.name === session.starter ? 'actief' : until(a.name) > Date.now() ? `op tot ${clock(until(a.name))}` : undefined, starter: a,
      })), `Met welk account gaat "${session.name}" verder?`);
      if (!choice || choice.starter.name === session.starter) return;
      if (!(await mayInterrupt(session.key))) return;
      await switchAccount(session.key, choice.starter.name, false);
    },

    /** The chat with the keyboard goes on with the next account that is not out (the order of the account list). */
    'werkplek.nextAccount': async target => {
      const session = await claudeSession(target);
      if (!session) return;
      const all = accounts(w.starters()).map(a => a.name);
      const out = w.store.accountsOut();
      const from = all.indexOf(session.starter);
      const ring = [...all.slice(from + 1), ...all.slice(0, Math.max(from, 0))].filter(a => a !== session.starter);
      const to = ring.find(a => !((out[a] ?? 0) > Date.now()));
      if (!to) { void vscode.window.showInformationMessage(ring.length ? 'Alle andere accounts zitten aan hun limiet.' : 'Er is geen ander account.'); return; }
      if (!(await mayInterrupt(session.key))) return;
      await switchAccount(session.key, to, false);
    },

    /**
     * The account of this chat hit its limit: it goes on with the project's reserve without a question (also to
     * another organisation) and is told to go on. Returns whether the chat runs with the reserve now.
     */
    'werkplek.autoSwitch': async target => {
      if (target?.key && target.to) await switchAccount(target.key, target.to, true);
    },

    /** This session sleeps now: its agent stops (no memory), its window stays; Enter in it wakes it. */
    'werkplek.sleepSession': async target => {
      const key = target?.key;
      const session = openGroups().flatMap(g => g.sessions).find(s => s.key === key);
      if (!key || !session) return;
      if (session.kind === 'shell') { void vscode.window.showInformationMessage('Een shell slaapt niet: hij kost bijna niets.'); return; }
      if (w.store.asleep().has(key)) return;
      const { slept } = await w.sleep([key]);
      if (!slept) void vscode.window.showInformationMessage(`"${session.name}" is nog bezig en blijft wakker.`);
    },

    /** Wakes a sleeping session without a message (as Enter in its window does); one that does not run starts. */
    'werkplek.wakeSession': async target => {
      const key = target?.key;
      const group = openGroups().find(g => g.sessions.some(s => s.key === key));
      if (!key || !group) return;
      if (w.store.asleep().has(key) && (await w.tmux.alive()).has(key)) await w.tmux.enter(key);
      await w.showGroup(group.id, key);
    },

    /** Every agent on this sheet that is not busy sleeps now; the sheet and its windows stay. */
    'werkplek.sleepSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad laat je slapen?');
      if (!sheet) return;
      const keys = groupsOn(w.store, sheet.id).flatMap(g => g.sessions).filter(s => s.kind !== 'shell').map(s => s.key);
      const { slept, busy } = await w.sleep(keys);
      const parts = [slept === 1 ? '1 sessie slaapt nu' : `${slept} sessies slapen nu`];
      if (busy) parts.push(busy === 1 ? '1 is nog bezig en blijft wakker' : `${busy} zijn nog bezig en blijven wakker`);
      void vscode.window.showInformationMessage(`Werkblad "${sheet.name}": ${parts.join('; ')}.`);
    },

    'werkplek.renameSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad hernoem je?');
      if (!sheet) return;
      const name = (await prompts().input('Naam van het werkblad', sheet.name))?.trim();
      if (name) w.store.updateSheet(sheet.id, s => { s.name = name; });
    },

    /** A sheet that shares its screen with another gets a screen of its own again. */
    'werkplek.splitSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad zet je los?');
      if (!sheet) return;
      if (!splitSheet(w.store, sheet.id)) { void vscode.window.showInformationMessage('Dit werkblad staat al op een eigen scherm.'); return; }
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /** Only an empty sheet goes: tasks are never closed or moved behind the owner's back. */
    'werkplek.removeSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad verwijder je?');
      if (!sheet) return;
      if (groupsOn(w.store, sheet.id).length) { void vscode.window.showInformationMessage('Op dit werkblad staan nog taken. Sleep ze eerst naar een ander werkblad of sluit ze.'); return; }
      for (const win of ['main', '2'] as const) if (w.store.activeSheet(sheet.folder, win) === sheet.id) w.store.setActiveSheet(sheet.folder, null, win);
      w.store.removeSheet(sheet.id);
    },

    /**
     * The cross on a sheet: the sheet goes with its tasks, the way a tab of a file closes. One question for
     * the whole sheet when there is work to lose; the records of the tasks stay, so they can be opened again.
     */
    'werkplek.closeSheet': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad sluit je?');
      if (!sheet) return;
      let groups = groupsOn(w.store, sheet.id);
      const linked = groups.filter(asksTick);
      const tasks = groups.length === 1 ? '1 taak sluit' : `${groups.length} taken sluiten`;
      const n = groups.reduce((sum, g) => sum + g.sessions.length, 0);
      const sessions = n === 1 ? 'de sessie stopt' : `alle ${n} sessies stoppen`;
      if (linked.length) {
        // One question for the whole sheet: are the todos its tasks hang on done too?
        const what = await askTick(`Werkblad "${sheet.name}" sluiten?`, `${tasks} en ${sessions}. ${linked.length === 1 ? 'Eén taak hangt' : `${linked.length} taken hangen`} aan een todo: ook afvinken in Todoist?`);
        if (!what) return;
        if (what === 'tick') {
          for (const g of linked) {
            if (!(await finishGroup(g))) { await w.settle(); return; }       // Todoist said no: the rest stays as it is
            w.celebrate('task', g.id, g.name);
          }
          groups = groups.filter(g => !linked.includes(g));
        }
      } else if (!groups.every(untouched)) {
        if (!(await prompts().confirm(`Werkblad "${sheet.name}" sluiten?`, 'Sluit werkblad', `${tasks} en ${sessions}. Je todo's blijven open.`))) return;
      }
      // Like a tab of a file: the sheet beside it comes into view.
      // (in the window it stands in: the sheet beside it there)
      const win = w.board.winOf(sheet.id);
      const here = sheetsFor(w.sheetsHere(), win, w.board.isOpen('2'));
      const at = here.findIndex(s => s.id === sheet.id);
      const beside = at < 0 ? undefined : here[at + 1] ?? here[at - 1];
      const inView = w.store.activeSheet(sheet.folder, win) === sheet.id;
      for (const g of groups) await endGroup(g);
      if (inView) w.store.setActiveSheet(sheet.folder, beside ? beside.id : null, win);
      w.store.removeSheet(sheet.id);
      await w.settle();
      if (inView && beside) await w.showSheet(beside.id);
    },

    /** The second window: a loose window of the editor with the same board, for the sheets put there (a second screen). */
    'werkplek.openSecondWindow': async () => { w.board.open(true, '2'); await w.refresh(); },

    /** A sheet (with the sheets beside it) to the second window; it opens when it was closed. */
    'werkplek.openInNewWindow': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad open je in het 2e venster?');
      if (!sheet) return;
      setWin(w.store, sheet.id, '2');
      if (!w.board.isOpen('2')) { w.board.open(true, '2'); await new Promise(r => setTimeout(r, 400)); }
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /** A sheet of the second window back to the main window. */
    'werkplek.toMainWindow': async target => {
      const sheet = await sheetOf(target, 'Welk werkblad gaat terug naar het hoofdvenster?');
      if (!sheet) return;
      setWin(w.store, sheet.id, 'main');
      await w.settle();
      await w.showSheet(sheet.id);
    },

    /**
     * A task that is open here goes to the second window (a second screen): alone on its sheet, that sheet goes
     * along; else it gets a sheet of its own there. Its sessions keep running, nothing starts again.
     */
    'werkplek.groupToNewWindow': async target => {
      const group = await groupOf(target, 'Welke taak open je in het 2e venster?');
      if (!group) return;
      if (!w.board.isOpen('2')) { w.board.open(true, '2'); await new Promise(r => setTimeout(r, 400)); }
      const sheet = group.sheetId ? w.store.sheet(group.sheetId) : null;
      if (sheet && groupsOn(w.store, sheet.id).length === 1 && screenOf(w.store, sheet.id).length === 1) setWin(w.store, sheet.id, '2');
      else await w.moveTask(group.id, null, null, '2');
      await w.settle();
      await w.showGroup(group.id);
    },

    /** The same as dragging a task in the side bar, for the keyboard. */
    'werkplek.moveToSheet': async target => {
      const group = await groupOf(target, 'Welke taak verplaats je?');
      if (!group) return;
      const fresh = { label: '＋ Nieuw werkblad', id: null as string | null };
      const others = w.sheetsHere().filter(s => s.id !== group.sheetId).map(s => ({ label: s.name, id: s.id as string | null }));
      const choice = await prompts().pick([...others, fresh], 'Naar welk werkblad?');
      if (!choice) return;
      await w.moveTask(group.id, choice.id, null);
    },

    'werkplek.rename': async target => {
      if (target?.key) {
        const group = openGroups().find(g => g.sessions.some(s => s.key === target.key));
        const session = group?.sessions.find(s => s.key === target.key);
        if (!group || !session) return;
        const name = (await prompts().input('Naam van de sessie', session.name))?.trim();
        if (name) w.store.updateGroup(group.id, g => { const s = g.sessions.find(x => x.key === target.key); if (s) s.name = name; });
        return;
      }
      const group = await groupOf(target, 'Welke groep hernoem je?');
      if (!group) return;
      if (group.todoId) { void vscode.window.showInformationMessage('De naam van deze groep volgt de taak in Todoist.'); return; }
      const name = (await prompts().input('Naam van de groep', group.name))?.trim();
      if (name) w.store.updateGroup(group.id, g => { g.name = name; });
    },

    /**
     * The link button of a task: hang it on a todo (today's first, then every other open todo in Todoist), on
     * another one, or on none. A task that hangs on a todo asks, when it closes, whether the todo is done too.
     */
    'werkplek.linkTodo': async target => {
      const group = await groupOf(target, 'Welke taak koppel je aan een todo?');
      if (!group) return;
      const taken = new Set(openGroups().filter(g => g.id !== group.id).map(g => g.todoId));
      const today = (w.tasks() ?? []).filter(t => !taken.has(t.id));
      const seen = new Set(today.map(t => t.id));
      const rest = ((await w.openTodos()) ?? []).filter(t => !taken.has(t.id) && !seen.has(t.id));
      if (!today.length && !rest.length && !group.todoId) { void vscode.window.showInformationMessage('Er is geen open todo zonder taak.'); return; }
      type Item = { label: string; id: string | null; title: string; description?: string; kind?: vscode.QuickPickItemKind };
      const row = (t: { id: string; title: string }): Item => ({ label: t.title, id: t.id, title: t.title, description: t.id === group.todoId ? 'nu gekoppeld' : undefined });
      const line = (label: string): Item => ({ label, id: null, title: '', kind: vscode.QuickPickItemKind.Separator });
      const items: Item[] = [];
      if (group.todoId) items.push({ label: 'Loskoppelen', id: null, title: '', description: 'de taak hangt dan aan geen todo' });
      if (today.length) items.push(line('Vandaag'), ...today.map(row));
      if (rest.length) items.push(line('Alle andere todo\u2019s'), ...rest.map(row));
      const choice = await prompts().pick(items, 'Aan welke todo koppel je deze taak? Typ om te zoeken.');
      if (!choice || choice.kind === vscode.QuickPickItemKind.Separator) return;
      if (choice.id === null) { w.store.updateGroup(group.id, g => { g.todoId = null; }); return; }
      const id = choice.id;
      w.store.updateGroup(group.id, g => { g.todoId = id; g.name = choice.title; });
    },

    /** Colours the group only. Todoist is never touched. */
    'werkplek.markDone': async target => {
      const group = await groupOf(target, 'Welke groep is klaar?');
      if (group) w.store.updateGroup(group.id, g => { g.doneMarked = true; });
    },
    /**
     * Finishing a task: its todo is ticked off in Todoist, its sessions stop and it closes. The owner is asked
     * first. From the board that is step 'ask' (then the round is an undo for ten seconds) and step 'do'.
     */
    'werkplek.finishTask': async target => {
      const group = await groupOf(target, 'Welke taak rond je af?');
      if (!group) return;
      if (target?.step !== 'do') {
        const n = group.sessions.length;
        const what = [group.todoId ? 'de todo wordt afgevinkt in Todoist' : '', n ? (n === 1 ? 'de sessie stopt' : `alle ${n} sessies stoppen`) : '', 'de taak sluit'].filter(Boolean);
        const detail = `${what.join(', ').replace(/^./, c => c.toUpperCase())}.${target?.step === 'ask' ? ' Daarna heb je nog 10 seconden om het terug te draaien.' : ''}`;
        if (!(await prompts().confirm(`"${group.name}" afronden?`, 'Rond af', detail))) return;
        // The party comes with the yes (taking it back within the ten seconds keeps the points: no punishment).
        w.celebrate('task', group.id, group.name);
        if (target?.step === 'ask') { w.board.finishing(group.id); return; }
      }
      if (await finishGroup(group)) await w.settle();
    },
    /** Cmd+E on the board: the side bar opens or closes. The page and the editor may both see the key: it counts once. */
    'werkplek.toggleSide': async () => {
      if (!once('e')) return;
      w.board.toggleSide();
    },
    /** Cmd+1 … Cmd+8: the sheet with that number on the board (side-bar order); Cmd+9 the last one. */
    'werkplek.showSheetNr': async target => {
      const nr = Number((target as { nr?: unknown } | undefined)?.nr);
      // The sheets of the window the key was pressed in (the second window has its own list), in the order that window shows them.
      const sheets = sheetsFor(w.sheetsHere(), w.board.lastWindow(), w.board.isOpen('2'));
      if (!Number.isInteger(nr) || nr < 1 || nr > 9 || !sheets.length) return;
      const sheet = nr === 9 ? sheets[sheets.length - 1] : sheets[nr - 1];
      if (sheet) await w.showSheet(sheet.id);
    },
    'werkplek.unmarkDone': async target => {
      const group = await groupOf(target, 'Welke groep is niet klaar?');
      if (group) w.store.updateGroup(group.id, g => { g.doneMarked = false; g.tickedOffAt = null; });
    },

    'werkplek.stopSession': async target => {
      const key = target?.key;
      const group = openGroups().find(g => g.sessions.some(s => s.key === key));
      const session = group?.sessions.find(s => s.key === key);
      w.board.note(`stopSession ${key ?? ''} ${session ? 'gevonden' : 'niet gevonden'}`);
      if (!key || !group || !session) return;
      const last = group.sessions.length === 1;
      // Started by accident: an agent nobody typed in yet. There is nothing to lose, so no question.
      const untouched = session.kind !== 'shell' && w.store.reports().get(key)?.used === false;
      // The last session of a task that hangs on a todo: is the todo done too?
      if (last && !untouched && asksTick(group)) {
        const what = await askTick(`"${group.name}" sluiten?`, 'De sessie stopt en de taak sluit. Deze taak hangt aan een todo: ook afvinken in Todoist?');
        if (!what) return;
        if (what === 'tick') {
          if (await finishGroup(group)) { w.celebrate('task', group.id, group.name); await w.settle(); }
          return;
        }
      } else if (!untouched && !(await prompts().confirm('Sessie stoppen?', 'Stop sessie', last ? 'De sessie stopt en de taak sluit (je todo blijft open).' : 'De sessie stopt en verdwijnt uit de groep.'))) return;
      w.board.views.detachSession(key);
      await w.tmux.stop(key);
      // The last session takes its task along: an empty column means nothing. The task keeps the session, so it can be opened again.
      if (last) {
        w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
        await w.settle();
        return;
      }
      const at = group.sessions.findIndex(s => s.key === key);
      const next = group.sessions[at + 1] ?? group.sessions[at - 1];
      w.store.updateGroup(group.id, g => { g.sessions = g.sessions.filter(s => s.key !== key); });
      w.store.clearReport(key);
      // The tab that takes its place gets the keyboard, so closing goes on from there.
      if (next) await w.showGroup(group.id, next.key);
    },

    /**
     * Cmd+W on the board: the session that has the keyboard closes, like its cross. A selected task without
     * any session goes itself. Without either nothing happens: the board itself stays.
     */
    'werkplek.closeActiveSession': async () => {
      if (!once('w')) return;
      const group = selectedGroup();
      if (group && group.sessions.length === 0) {
        w.board.note(`closeActiveSession lege taak ${group.id}`);
        w.store.updateGroup(group.id, g => { g.closed = true; g.closedAt = new Date().toISOString(); });
        await w.settle();
        return;
      }
      const focused = w.board.focusedKey();
      // Without a task in view no session is meant either: the key of a session on another sheet does not count.
      const key = group ? (group.sessions.find(s => s.key === focused) ?? frontOf(group))?.key ?? null : null;
      w.board.note(`closeActiveSession ${key ?? '(geen sessie met het toetsenbord)'}`);
      if (key && openGroups().some(g => g.sessions.some(s => s.key === key))) { await vscode.commands.executeCommand('werkplek.stopSession', { key }); return; }
      // Nothing left on the sheet in view: Cmd+W closes the sheet itself, after one question.
      const sheetId = group ? null : w.board.active(w.board.lastWindow());
      // (a key of a session that is gone does not count: the sheet in view is what the owner sees)
      const sheet = sheetId ? w.store.sheet(sheetId) : null;
      if (!sheet || groupsOn(w.store, sheet.id).length) return;
      if (!(await prompts().confirm(`Werkblad "${sheet.name}" sluiten?`, 'Sluit werkblad', 'Er staat niets meer op.'))) return;
      await vscode.commands.executeCommand('werkplek.closeSheet', { id: sheet.id });
    },

    /** Cmd+T on the board: a new session as a tab in the selected task. Without a selected task: a loose session on the open sheet. */
    'werkplek.addSessionHere': async () => {
      if (!once('t')) return;
      const group = selectedGroup();
      w.board.note(`addSessionHere ${group?.id ?? '(geen taak gekozen)'}`);
      if (!group) { await vscode.commands.executeCommand('werkplek.newGroup'); return; }
      const session = await addSessionTo(group.id, false);
      if (session) await w.showGroup(group.id, session.key);
    },

    /** The only way a group ends: the owner closes it. Its record stays, so its conversations can be found again. */
    'werkplek.closeGroup': async target => {
      const group = await groupOf(target, 'Welke groep sluit je?');
      if (!group) return;
      const n = group.sessions.length;
      if (asksTick(group)) {
        const what = await askTick(`"${group.name}" sluiten?`, `Deze taak hangt aan een todo. Ook afvinken in Todoist? ${n === 1 ? 'De sessie stopt' : `Alle ${n} sessies stoppen`}.`);
        if (!what) return;
        if (what === 'tick') { if (await finishGroup(group)) w.celebrate('task', group.id, group.name); }
        else await endGroup(group);
        await w.settle();
        return;
      }
      if (!untouched(group) && !(await prompts().confirm(`Groep sluiten? Alle ${n} sessies stoppen.`, 'Sluit groep'))) return;
      await endGroup(group);
      await w.settle();
    },

    'werkplek.reopenClosed': async () => {
      const closed = w.store.groups().filter(g => g.closed && g.sessions.length > 0)
        .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
      if (!closed.length) { void vscode.window.showInformationMessage('Er zijn geen gesloten groepen.'); return; }
      const choice = await prompts().pick(closed.map(g => ({ label: g.name, description: (g.closedAt ?? '').slice(0, 10), id: g.id })), 'Welke gesloten groep open je weer?');
      if (!choice) return;
      w.store.updateGroup(choice.id, g => { g.closed = false; g.closedAt = null; });
      await w.showGroup(choice.id);
    },

    /** A conversation that was started somewhere else: it opens here by resuming it. */
    'werkplek.attachExisting': async target => {
      const group = await groupOf(target, 'Aan welke groep koppel je de sessie?');
      if (!group) return;
      const id = (await prompts().input('Id van de sessie (van Claude of Codex). Sluit deze sessie eerst op de oude plek.'))?.trim();
      if (!id) return;
      if (!PLAIN_ID.test(id)) { void vscode.window.showErrorMessage('Dat is geen geldig sessie-id.'); return; }
      const session = await addSessionTo(group.id, true, s => s.kind !== 'shell', id);
      if (!session) return;
      w.store.markUsed(session.key, id);        // there is a conversation: open it with resume
      await w.showGroup(group.id, session.key);
    },
  };

  // A second click on the same thing while the first is still asking its questions is ignored: it would
  // cancel the first question and leave half-made groups behind.
  const busy = new Set<string>();
  // A switch of account guards itself per chat (w.switching): a second chat may switch while the first still does.
  const unguarded = new Set(['werkplek.nextAccount', 'werkplek.sessionAccount', 'werkplek.autoSwitch']);
  for (const [id, handler] of Object.entries(commands)) {
    ctx.subscriptions.push(vscode.commands.registerCommand(id, async (target: Target) => {
      if (unguarded.has(id)) { try { await handler(target); } finally { await w.refresh(); } return; }
      const what = `${id}:${target?.id ?? target?.key ?? ''}`;
      if (busy.has(what)) return;
      busy.add(what);
      try { await handler(target); } finally { busy.delete(what); await w.refresh(); }
    }));
  }
}
