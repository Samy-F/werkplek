// Shared by the editor tests. Everything runs in demo mode: fake tasks, fake agents, a temp data dir, its own tmux server.
const assert = require('node:assert/strict');
const vscode = require('vscode');
const { execFileSync } = require('node:child_process');

const TMUX = '/opt/homebrew/bin/tmux';
const SERVER = process.env.WERKPLEK_TMUX_SERVER;
const folder = () => vscode.workspace.workspaceFolders[0].uri.fsPath;

async function api() {
  const ext = vscode.extensions.getExtension('samyfarahat.werkplek');
  assert.ok(ext, 'the extension is not loaded');
  return ext.activate();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, message, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - t0 > ms) assert.fail(`timed out: ${message}`);
    await sleep(60);
  }
}

let counter = 0;
/** A task (group) with fake-agent sessions, written straight into the store. */
function makeGroup(w, name, sessionNames, extra = {}) {
  counter++;
  const id = `g_t${counter}`;
  const group = {
    id, todoId: null, name, color: { nr: ((counter - 1) % 8) + 1, hex: '#8f84d8' }, folder: folder(),
    doneMarked: false, tickedOffAt: null, closed: false, createdAt: new Date(Date.now() + counter).toISOString(), closedAt: null,
    sheetId: null, pos: counter, autoName: null,
    sessions: sessionNames.map((n, i) => ({ key: `s_t${counter}_${i}`, starter: 'Nep-agent', kind: 'claude', cwd: folder(), name: n, agentId: null, stopped: false, autoName: null })),
    ...extra,
  };
  w.store.createGroup(group);
  return group;
}

/** A sheet, written straight into the store. */
function makeSheet(w, name, extra = {}) {
  counter++;
  const sheet = { id: `w_t${counter}`, name, color: { nr: ((counter - 1) % 8) + 1, hex: '#8f84d8' }, folder: folder(), pos: counter, createdAt: new Date(Date.now() + counter).toISOString(), screen: null, ...extra };
  w.store.createSheet(sheet);
  return sheet;
}

const alive = () => {
  try { return execFileSync(TMUX, ['-L', SERVER, 'list-sessions', '-F', '#{session_name}']).toString().trim().split('\n').filter(Boolean); }
  catch { return []; }
};
const screen = key => { try { return execFileSync(TMUX, ['-L', SERVER, 'capture-pane', '-p', '-t', `=${key}:`]).toString(); } catch { return ''; } };

/** Stops every session and forgets every group and sheet, so tests do not lean on each other. */
async function reset(w) {
  w.board.views.detachAll();
  try { execFileSync(TMUX, ['-L', SERVER, 'kill-server'], { stdio: 'ignore' }); } catch { /* none */ }
  for (const g of w.store.groups()) w.store.updateGroup(g.id, x => { x.closed = true; x.sessions = []; });
  for (const s of w.store.sheets()) w.store.removeSheet(s.id);
  w.store.setActiveSheet(folder(), null);
  w.store.setActiveSheet(null, null);
  await w.refresh();
  w.board.log.length = 0;
}

module.exports = { api, until, sleep, makeGroup, makeSheet, alive, screen, reset, folder, TMUX, SERVER };
