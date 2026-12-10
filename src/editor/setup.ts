import * as vscode from 'vscode';

/** What makes the editor a workplace: sessions large in the middle, programming extras out of view. */
export const SETTINGS: Record<string, unknown> = {
  // VS Code opens on the start screen with the recent projects; a project opens as it was left.
  'workbench.startupEditor': 'welcomePage',
  'editor.minimap.enabled': false,
  'breadcrumbs.enabled': false,
  'workbench.editor.empty.hint': 'hidden',
  'window.restoreWindows': 'none',
  // The board is the whole window: no activity bar, no status bar, no tab row above it.
  'workbench.activityBar.location': 'hidden',
  'workbench.statusBar.visible': false,
  'workbench.editor.showTabs': 'none',
};

const BACKUP = 'setup.backup';
const ASKED = 'setup.asked';
type Backup = Record<string, { had: boolean; value: unknown }>;
export type AskSetup = (message: string, detail: string, yes: string, later: string) => Promise<boolean>;

const askInEditor: AskSetup = async (message, detail, yes, later) =>
  (await vscode.window.showInformationMessage(message, { modal: true, detail }, { title: yes }, { title: later, isCloseAffordance: true }))?.title === yes;

/** Changes the owner's settings only after his yes, keeps what was there, and can put it all back. */
export class Setup {
  constructor(readonly state: vscode.Memento) {}

  applied(): boolean { return this.state.get<Backup>(BACKUP) !== undefined; }

  /**
   * Applies the given settings (all by default). What was there is kept first, once per setting, so undo
   * always returns to the owner's own values; settings outside `keys` are not touched.
   */
  async apply(keys: string[] = Object.keys(SETTINGS)): Promise<void> {
    const config = vscode.workspace.getConfiguration();
    const backup: Backup = { ...(this.state.get<Backup>(BACKUP) ?? {}) };
    for (const key of keys) {
      if (key in backup || !(key in SETTINGS)) continue;
      const old = config.inspect(key)?.globalValue;
      backup[key] = { had: old !== undefined, value: old };
    }
    await this.state.update(BACKUP, backup);       // first, so a half-applied setup can still be undone
    for (const key of keys) if (key in SETTINGS) await config.update(key, SETTINGS[key], vscode.ConfigurationTarget.Global);
    await this.state.update(ASKED, true);
  }

  /** Puts back exactly what was there. False when there was nothing to undo. */
  async undo(): Promise<boolean> {
    const backup = this.state.get<Backup>(BACKUP);
    if (!backup) return false;
    const config = vscode.workspace.getConfiguration();
    for (const [key, old] of Object.entries(backup)) await config.update(key, old.had ? old.value : undefined, vscode.ConfigurationTarget.Global);
    await this.state.update(BACKUP, undefined);
    return true;
  }

  /** The settings of this version that an earlier setup did not have yet. */
  missing(): string[] {
    const backup = this.state.get<Backup>(BACKUP);
    return backup ? Object.keys(SETTINGS).filter(k => !(k in backup)) : [];
  }

  /** A setting an older version set and this one no longer needs goes back to the owner's own value. */
  async retire(): Promise<void> {
    const backup = this.state.get<Backup>(BACKUP);
    if (!backup) return;
    const gone = Object.keys(backup).filter(k => !(k in SETTINGS));
    if (!gone.length) return;
    const config = vscode.workspace.getConfiguration();
    const rest: Backup = { ...backup };
    for (const key of gone) {
      await config.update(key, backup[key].had ? backup[key].value : undefined, vscode.ConfigurationTarget.Global);
      delete rest[key];
    }
    await this.state.update(BACKUP, rest);
  }

  /**
   * Asks once, ever. An owner who applied an older setup is asked once more, only about what is new, and
   * only by one window (`claim` takes a marker on disk that the first window gets).
   */
  async offer(ask: AskSetup = askInEditor, claim: (name: string) => boolean = () => true): Promise<void> {
    if (this.applied()) {
      await this.retire();
      const missing = this.missing();
      if (!missing.length || !claim('setup-v2')) return;
      const yes = await ask('Het hele venster als Werkplek?',
        'De Werkplek is nu één werkvlak. Mag de activiteitenbalk, de statusbalk en de rij met tabs uit? Bestanden en git blijven via het commandopalet bereikbaar. Terug te draaien met "Werkplek: Inrichting terugdraaien".', 'Ja, uitzetten', 'Niet nu');
      if (yes) await this.apply(missing);
      return;
    }
    if (this.state.get<boolean>(ASKED)) return;
    await this.state.update(ASKED, true);
    const yes = await ask('Editor inrichten als werkplek?',
      'Het hele venster wordt de Werkplek: werkbladen links, sessies naast elkaar. Bestanden en git blijven via het commandopalet bereikbaar. Terug te draaien.', 'Inrichten', 'Niet nu');
    if (yes) await this.apply();
  }

  /** Tests only: as if the question was never asked. */
  async forget(): Promise<void> { await this.state.update(ASKED, undefined); await this.state.update(BACKUP, undefined); }
}
