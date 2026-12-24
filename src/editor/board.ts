import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { OtherTask } from '../core/search';
import { Row, SheetView, TodoView } from '../core/status';
import { Timer } from '../core/vandaag';
import { Win } from '../core/model';
import { setWin } from '../core/sheets';
import { Store } from '../core/store';
import { Host } from '../core/tmux';
import { Views } from '../core/views';
import { prepareVendor } from '../core/vendor';
import { Runner } from './runner';

export interface BoardState {
  type: 'state';
  /** Every sheet with its tasks, in the owner's order. */
  sheets: SheetView[];
  /** Today's tasks that were not started. */
  fresh: Row[];
  /** Today's whole list, for the todo tab. */
  todos: TodoView[];
  /** For the search: open tasks on sheets of other windows, and closed tasks that can be opened again. */
  elsewhere: OtherTask[];
  closed: OtherTask[];
  /** The timers and stopwatches of Vandaag. */
  timers: Timer[];
  /** The sheet this window shows. */
  activeSheet: string | null;
  /** The session whose terminal has the keyboard. */
  activeKey: string | null;
  notice: string | null;
  /** The sheets as tabs on top as well (setting werkplek.sheetBar). */
  barOn: boolean;
  /** Column widths per sheet (shares) and the tab in front per task. */
  widths: Record<string, Record<string, number>>;
  /** How wide each sheet is on a screen that sheets share (shares), by screen; only screens where the owner dragged. */
  screens: Record<string, Record<string, number>>;
  front: Record<string, string>;
  font: { family: string; size: number; lineHeight: number };
  /** A chord when something is finished (setting werkplek.sound). */
  sound: boolean;
  /** Which window this page is: the main one, or the second one beside it. */
  win: Win;
  /** The second window is open (the main window then offers no button to open it). */
  secondOpen: boolean;
  /** Todos exist here (Todoist on the owner's Mac; not on Windows): else no todo tab, no link button. */
  todosOn: boolean;
  /** The account new sessions of this project get, the reserves chats rotate to at a limit (none = they wait), and which accounts are out until when. */
  account: { standard: string; backups: string[]; out: Record<string, number> };
}

/** What the page shows when something is finished: today's score after it (see core/score.ts). */
export interface Celebration { kind: 'task' | 'todo'; id: string; title: string; count: number; combo: number; gained: number; xp: number; level: number; levelXp: number; nextXp: number; levelUp: boolean; }

export type BoardMessage =
  | { type: 'ready' } | { type: 'newSheet' }
  | { type: 'newGroup'; sheetId: string | null }
  | { type: 'openGroup' | 'closeGroup' | 'renameGroup' | 'renameSheet' | 'closeSheet' | 'focusGroup' | 'finishTask' | 'finishNow' | 'unmarkDone' | 'linkTodo'; id: string }
  | { type: 'toggleSide' }
  | { type: 'addTodo'; title: string }
  | { type: 'tickTodo'; id: string }
  | { type: 'scored'; kind: 'task' | 'todo'; id: string; title: string }
  | { type: 'openSecondWindow' }
  | { type: 'accountMenu' }
  | { type: 'toWindow'; id: string; win: Win }
  | { type: 'timer'; action: 'start' | 'pause' | 'resume' | 'stop'; id: string }
  | { type: 'looseTimer'; action: 'start' | 'pause' | 'resume' | 'stop'; id?: string; minutes?: number }
  | { type: 'addSession'; id: string | null; by?: 'key' }
  | { type: 'openSession' | 'renameSession' | 'focusSession'; key: string }
  | { type: 'reopenSession'; id: string; key: string }
  | { type: 'closeSession'; key: string | null; by?: 'key' }
  | { type: 'startTask'; id: string; sheetId: string | null; before: string | null; ask?: boolean }
  | { type: 'moveGroup'; id: string; sheetId: string | null; before: string | null }
  | { type: 'moveSheet'; id: string; sheetId: string; side: 'left' | 'right' }
  | { type: 'splitSheet'; id: string }
  | { type: 'moveSession'; key: string; groupId: string; index: number }
  | { type: 'splitSession'; key: string; sheetId: string | null; before: string | null }
  | { type: 'show'; sheetId: string }
  | { type: 'front'; groupId: string; key: string }
  | { type: 'widths'; sheetId: string; widths: Record<string, number> }
  | { type: 'screenWidths'; screen: string; widths: Record<string, number> }
  | { type: 'attach'; viewId: string; key: string; cols: number; rows: number }
  | { type: 'input'; viewId: string; data: string }
  | { type: 'resize'; viewId: string; cols: number; rows: number }
  | { type: 'detach'; viewId: string };

/**
 * The Werkplek board: one page in the editor area with every sheet, every task and real terminals.
 * It replaces the editor's own terminal tabs and columns, so it can look like the design and so that
 * anything can be dragged anywhere. A second page of the same board can stand in a loose window of the
 * editor (the second window): it shows the sheets that were put there, with the same sessions.
 */
interface Pane {
  win: Win;
  panel: vscode.WebviewPanel;
  lastPosted: string;
  /** The session whose terminal has the keyboard on this page, and the task last clicked or typed in. */
  activeKey: string | null;
  activeGroup: string | null;
}

export class Board {
  static readonly viewType = 'werkplek.board';
  private readonly panes = new Map<Win, Pane>();
  /** Sessions whose process is being replaced (another account): their terminals wait, with why. */
  private readonly held = new Map<string, string>();
  private readonly states = new Map<Win, BoardState>();
  /** The window the owner last did something in: questions, the party and new sheets go there. */
  private lastWin: Win = 'main';
  /** Sheets a page has listed: one that is not among them was only just made. */
  private readonly listed = new Set<string>();
  private readonly asked = new Map<string, number>();
  /** Attach requests that are still starting their session: a detach that comes first cancels them. */
  private readonly starting = new Map<string, number>();
  /** The last size the page asked for while a view was still starting. */
  private readonly sizes = new Map<string, { cols: number; rows: number }>();
  /** Which page a view belongs to: its output goes there. */
  private readonly viewWin = new Map<string, Win>();
  private seq = 0;
  /** When a stamp of typing was last written, per session. */
  private readonly typedAt = new Map<string, number>();
  readonly views: Views;
  /** Tests only: the last messages from and to the page (type and view or session), newest last. */
  readonly log: string[] = [];
  private readonly vendorDir: vscode.Uri;
  private readonly out = vscode.window.createOutputChannel('Werkplek', { log: true });
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly deps: {
    ctx: vscode.ExtensionContext; store: Store; tmux: Host; runner: Runner; folder: string | null;
    onMessage: (m: BoardMessage, win: Win) => Promise<void>;
  }) {
    this.vendorDir = vscode.Uri.joinPath(deps.ctx.globalStorageUri, 'vendor');
    this.views = new Views({
      spawn: (file, args, opts) => deps.tmux.spawn(file, args, opts),
      attach: key => deps.tmux.attachCommand(key),
      send: (viewId, data) => { this.note(`data ${viewId}`); void this.paneOfView(viewId)?.panel.webview.postMessage({ type: 'data', viewId, data }); },
      ended: viewId => { void this.paneOfView(viewId)?.panel.webview.postMessage({ type: 'ended', viewId }); this.changed.fire(); },
    });
    deps.ctx.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(Board.viewType, {
        deserializeWebviewPanel: async (panel, saved) => { this.adopt(panel, (saved as { win?: unknown } | undefined)?.win === '2' ? '2' : 'main'); },
      }),
      { dispose: () => { this.views.detachAll(); for (const p of [...this.panes.values()]) p.panel.dispose(); } },
      this.out,
      this.changed,
    );
  }

  private paneOfView(viewId: string): Pane | undefined { const win = this.viewWin.get(viewId); return win ? this.panes.get(win) : undefined; }

  /** The page that has the keyboard: the one the owner last did something in, if it is still the active one. */
  private focusedPane(): Pane | undefined {
    const last = this.panes.get(this.lastWin);
    if (last?.panel.active) return last;
    return [...this.panes.values()].find(p => p.panel.active);
  }

  /** The session whose terminal has the keyboard (null when none of ours has it). */
  focusedKey(): string | null { return this.focusedPane()?.activeKey ?? null; }

  /** The task that was last clicked or typed in on the page (it may have no session at all). */
  focusedGroup(): string | null { return this.focusedPane()?.activeGroup ?? null; }

  isOpen(win: Win = 'main'): boolean { return this.panes.has(win); }

  /** The window the owner last did something in. */
  lastWindow(): Win { return this.panes.has(this.lastWin) ? this.lastWin : 'main'; }

  /** The sheet a window shows. */
  active(win: Win = 'main'): string | null {
    const id = this.deps.store.activeSheet(this.deps.folder, win);
    return id && this.deps.store.sheet(id) ? id : null;
  }

  /** The window a sheet is shown in: the second one when it was put there and that window is open. */
  winOf(sheetId: string): Win { return this.deps.store.sheet(sheetId)?.win === '2' && this.panes.has('2') ? '2' : 'main'; }

  /** Sheets that were just asked for: they must not be cleaned up while the page gets to them. */
  waiting(): Set<string> {
    const now = Date.now();
    for (const [id, at] of this.asked) if (now - at > 60_000) this.asked.delete(id);
    return new Set(this.asked.keys());
  }

  /**
   * Opens the board (or brings it forward). The main board fills the editor area; the second one is made
   * beside it and moved into a loose window of its own (for a second screen).
   */
  open(takeFocus = true, win: Win = 'main'): void {
    const pane = this.panes.get(win);
    if (pane) { pane.panel.reveal(win === 'main' ? vscode.ViewColumn.One : undefined, !takeFocus); return; }
    if (win === 'main') {
      this.adopt(vscode.window.createWebviewPanel(Board.viewType, 'Werkplek', { viewColumn: vscode.ViewColumn.One, preserveFocus: !takeFocus }, this.options()), 'main');
      return;
    }
    this.adopt(vscode.window.createWebviewPanel(Board.viewType, 'Werkplek 2', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, this.options()), '2');
    void vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  }

  /** Closes a page (as closing its window does); its sessions keep running. */
  close(win: Win): void { this.panes.get(win)?.panel.dispose(); }

  private options(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true, retainContextWhenHidden: true, enableFindWidget: false,
      localResourceRoots: [vscode.Uri.joinPath(this.deps.ctx.extensionUri, 'media'), this.vendorDir],
    };
  }

  private adopt(panel: vscode.WebviewPanel, win: Win): void {
    const had = this.panes.get(win);
    if (had && had.panel !== panel) { panel.dispose(); had.panel.reveal(); return; }
    const pane: Pane = { win, panel, lastPosted: '', activeKey: null, activeGroup: null };
    this.panes.set(win, pane);
    panel.webview.options = this.options();
    panel.iconPath = vscode.Uri.joinPath(this.deps.ctx.extensionUri, 'resources', 'icon.svg');
    try { prepareVendor(vscode.env.appRoot, this.vendorDir.fsPath, vscode.version); }
    catch (e) { void vscode.window.showErrorMessage(`Werkplek: ${(e as Error).message}`); }
    panel.webview.html = this.html(panel.webview);
    panel.webview.onDidReceiveMessage((m: BoardMessage) => { void this.receive(m, win); });
    panel.onDidDispose(() => {
      if (this.panes.get(win)?.panel !== panel) return;
      this.panes.delete(win);
      this.letGo(win);      // the sessions keep running
      if (this.lastWin === win) this.lastWin = 'main';
      this.changed.fire();  // a closed second window: its sheets show in the main window again
    });
    panel.onDidChangeViewState(() => { if (panel.active) this.lastWin = win; this.changed.fire(); });
    this.changed.fire();
  }

  /** Every view of one page lets go (a page that closed or loaded again has none). */
  private letGo(win: Win): void {
    for (const [viewId, w] of [...this.viewWin]) {
      if (w !== win) continue;
      this.viewWin.delete(viewId); this.starting.delete(viewId); this.sizes.delete(viewId); this.views.detach(viewId);
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const media = vscode.Uri.joinPath(this.deps.ctx.extensionUri, 'media');
    const u = (base: vscode.Uri, f: string): string => webview.asWebviewUri(vscode.Uri.joinPath(base, f)).toString();
    return `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${u(this.vendorDir, 'xterm.css')}">
<link rel="stylesheet" href="${u(media, 'board.css')}">
<title>Werkplek</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${u(this.vendorDir, 'xterm.js')}"></script>
<script nonce="${nonce}" src="${u(this.vendorDir, 'addon-unicode11.js')}"></script>
<script nonce="${nonce}" src="${u(this.vendorDir, 'addon-webgl.js')}"></script>
<script nonce="${nonce}" src="${u(media, 'board.js')}"></script>
</body>
</html>`;
  }

  /** Also kept in the editor's own log (Output: Werkplek), without what was typed or shown in a terminal. */
  note(line: string): void {
    this.log.push(line); if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    if (!line.startsWith('data ')) this.out.info(line);
  }

  /** What the page sends (public for the tests, which send what a click would). */
  async handle(m: BoardMessage, win: Win = 'main'): Promise<void> { await this.receive(m, win); }

  private async receive(m: BoardMessage, win: Win): Promise<void> {
    if (!m || typeof m !== 'object') return;
    if (m.type !== 'input' && m.type !== 'resize') this.note(`${m.type}${win === '2' ? ' [2]' : ''} ${'viewId' in m ? m.viewId : ''} ${'key' in m ? m.key ?? '' : ''} ${'id' in m ? m.id ?? '' : ''}`.trim());
    const pane = this.panes.get(win);
    // Only what a person did says where they work: a page that (re)attaches its terminals by itself does not.
    if (m.type !== 'resize' && m.type !== 'detach' && m.type !== 'ready' && m.type !== 'attach') this.lastWin = win;
    switch (m.type) {
      case 'ready': {
        // A (re)loaded page has no views: whatever an earlier page left open goes.
        this.letGo(win);
        if (pane) { pane.activeGroup = null; pane.lastPosted = ''; }
        const st = this.states.get(win);
        if (st) this.post(st, win);
        return;
      }
      case 'attach': await this.attach(viewId(m.viewId), m.key, m.cols, m.rows, win); return;
      case 'input': this.views.input(m.viewId, typeof m.data === 'string' ? m.data : ''); this.typed(m.viewId); return;
      case 'resize':
        if (this.starting.has(m.viewId)) this.sizes.set(m.viewId, { cols: m.cols, rows: m.rows });
        else this.views.resize(m.viewId, m.cols, m.rows);
        return;
      case 'detach': this.starting.delete(m.viewId); this.sizes.delete(m.viewId); this.viewWin.delete(m.viewId); this.views.detach(m.viewId); return;
      case 'focusSession': {
        if (!pane) return;
        pane.activeKey = typeof m.key === 'string' ? m.key : null;
        const g = this.deps.store.groups().find(x => !x.closed && x.sessions.some(s => s.key === pane.activeKey));
        if (g) pane.activeGroup = g.id;
        this.changed.fire(); return;
      }
      case 'focusGroup': if (pane) pane.activeGroup = typeof m.id === 'string' ? m.id : null; return;
      case 'show': if (this.deps.store.sheet(m.sheetId) && this.active(win) !== m.sheetId) { this.deps.store.setActiveSheet(this.deps.folder, m.sheetId, win); this.changed.fire(); } return;
      default: await this.deps.onMessage(m, win);
    }
  }

  /** The owner typed in a terminal: its session is not quiet (core/sleep.ts). Written at most every half minute per session. */
  private typed(viewId: unknown): void {
    const key = typeof viewId === 'string' ? this.views.keyOfView(viewId) : null;
    if (!key || Date.now() - (this.typedAt.get(key) ?? 0) < 30_000) return;
    this.typedAt.set(key, Date.now());
    this.deps.store.markTyped(key);
  }

  /**
   * The terminals on a session let go and wait, with a line why: its process is about to be replaced (another
   * account). Without this the page kept a terminal on the old process, dead until the board was reloaded.
   */
  holdViews(key: string, text: string): void {
    this.held.set(key, text);
    this.views.detachSession(key);
    for (const p of this.panes.values()) void p.panel.webview.postMessage({ type: 'hold', key, text });
  }

  /** The session runs again: its terminals open on the new process. */
  releaseViews(key: string): void {
    if (!this.held.delete(key)) return;
    for (const p of this.panes.values()) void p.panel.webview.postMessage({ type: 'release', key });
  }

  /** Opens a view on a session; a session that does not run is resumed first (never a prompt). */
  private async attach(viewId: string, key: string, cols: number, rows: number, win: Win): Promise<void> {
    if (!viewId || typeof key !== 'string') return;
    // Being switched: starting it here would race the switch (and start it with the old account).
    const heldWhy = this.held.get(key);
    if (heldWhy !== undefined) { void this.panes.get(win)?.panel.webview.postMessage({ type: 'hold', key, text: heldWhy }); return; }
    const token = ++this.seq;
    const pane = this.panes.get(win);
    const panel = pane?.panel;
    this.starting.set(viewId, token);
    this.sizes.set(viewId, { cols, rows });
    this.viewWin.set(viewId, win);
    const g = this.deps.store.groups().find(x => !x.closed && x.sessions.some(s => s.key === key));
    const s = g?.sessions.find(x => x.key === key);
    this.deps.runner.clearMessages();          // only what this start says counts
    const ok = !!g && !!s && await this.deps.runner.ensureRunning(g, s, true);
    // The page let go meanwhile, or the board closed (or reloaded): nothing to attach to.
    if (this.starting.get(viewId) !== token || !panel || this.panes.get(win)?.panel !== panel) return;
    this.starting.delete(viewId);
    // A switch of account began while it started: this view would hang on the process that is about to stop.
    const heldNow = this.held.get(key);
    if (heldNow !== undefined) { this.sizes.delete(viewId); this.viewWin.delete(viewId); void panel.webview.postMessage({ type: 'hold', key, text: heldNow }); return; }
    const size = this.sizes.get(viewId) ?? { cols, rows };
    this.sizes.delete(viewId);
    let why = '';
    if (!ok) why = this.deps.runner.whyNot(key) || this.deps.runner.lastNotice() || this.deps.runner.lastError() || 'Deze sessie kon niet starten.';
    else {
      try { this.views.attach(viewId, key, size.cols, size.rows); }
      catch (e) { why = `De terminal kon niet openen: ${(e as Error).message}`; }
    }
    if (why) { this.note(`failed ${viewId}`); void panel.webview.postMessage({ type: 'failed', viewId, message: why }); }
    this.changed.fire();
  }

  post(state: BoardState, win: Win = 'main'): void {
    this.states.set(win, state);
    for (const s of state.sheets) this.listed.add(s.id);
    const pane = this.panes.get(win);
    if (!pane) return;
    const encoded = JSON.stringify(state);
    if (encoded === pane.lastPosted) return;
    pane.lastPosted = encoded;
    void pane.panel.webview.postMessage(state);
  }

  /** Shows a sheet (and gives a session the keyboard), in the window it stands in. True once the page was asked. */
  async show(sheetId: string, focusKey?: string | null): Promise<boolean> {
    const sheet = this.deps.store.sheet(sheetId);
    if (!sheet) return false;
    // A sheet no page has shown yet was just made: it stands in the window the owner works in.
    if (!this.listed.has(sheetId) && sheet.win !== '2' && this.panes.has('2') && this.lastWindow() === '2') setWin(this.deps.store, sheetId, '2');
    const win = this.winOf(sheetId);
    this.asked.set(sheetId, Date.now());
    this.deps.store.setActiveSheet(this.deps.folder, sheetId, win);
    this.open(true, win);
    this.changed.fire();
    await new Promise(r => setTimeout(r, 30));
    this.note(`reveal ${sheetId} ${focusKey ?? ''}`.trim());
    void this.panes.get(win)?.panel.webview.postMessage({ type: 'reveal', sheetId, focusKey: focusKey ?? null });
    return true;
  }

  /** A message for the page the owner last did something in. */
  private toLast(m: unknown): void { void (this.panes.get(this.lastWindow()) ?? this.panes.get('main'))?.panel.webview.postMessage(m); }

  /** Opens or closes the side bar of the page. */
  toggleSide(): void { this.note('toggleSide'); this.toLast({ type: 'toggleSide' }); }

  /** The owner said yes to finishing this task: its round becomes the undo, and the page says when the time is over. */
  finishing(id: string): void { this.note(`finishing ${id}`); this.toLast({ type: 'finishing', id }); }

  /** Something was finished: confetti, the card with the score, and the chord. */
  celebrate(c: Celebration): void { this.note(`celebrate ${c.kind} ${c.id}`); this.toLast({ type: 'celebrate', ...c }); }

  /** Tells the pages that the terminal font changed. */
  setFont(font: BoardState['font']): void { for (const p of this.panes.values()) void p.panel.webview.postMessage({ type: 'font', font }); }
}

/** A view id as the page made it, or '' when it is not one. */
const viewId = (v: unknown): string => (typeof v === 'string' ? v : '');
