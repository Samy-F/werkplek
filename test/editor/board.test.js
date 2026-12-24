// The board in a real editor: the page runs in a real webview, its terminals attach to real tmux sessions
// through the editor's own node-pty. The tests send what a click or a drag on the page would send.
const assert = require('node:assert/strict');
const vscode = require('vscode');
const { api, until, sleep, makeGroup, makeSheet, alive, screen, reset, folder } = require('./helpers');

const boardTab = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).find(t => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('werkplek.board'));
const attachedKeys = w => [...w.board.views.keys()].sort();

describe('the board', () => {
  let w;
  before(async () => { w = await api(); await until(() => w.board.isOpen(), 'the board opened by itself'); });
  beforeEach(async () => { await reset(w); });

  it('opens by itself as the one editor of the window', async () => {
    assert.ok(boardTab(), 'a webview tab of the board');
    assert.equal(boardTab().label, 'Werkplek');
  });

  it('a task on the open sheet: its session starts and its terminal shows the agent', async () => {
    const sheet = makeSheet(w, 'Stempelkaart');
    const g = makeGroup(w, 'Zon', ['Zon'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'the page attached the terminal of the task');
    assert.ok(alive().includes(key), 'the session runs in tmux');
    await until(() => w.board.log.some(l => l.startsWith(`data main:${g.id}:`)), 'output reached the page');
    await until(() => screen(key).includes('Nep-agent'), 'the agent drew its screen');
  });

  it('typing on the page goes to the session', async () => {
    const sheet = makeSheet(w, 'Typen');
    const g = makeGroup(w, 'Typen', ['Typen'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'attached');
    await until(() => /^>\s*$/m.test(screen(key)), 'the agent waits');
    await w.board.handle({ type: 'input', viewId: w.board.views.viewOf(key), data: 'hallo werkplek\r' });
    await until(() => screen(key).includes('Bezig met: hallo werkplek'), 'the agent got the line');
  });

  it('two tasks on one sheet both attach; the other sheet attaches only when it is shown', async () => {
    const a = makeSheet(w, 'A');
    const b = makeSheet(w, 'B');
    const g1 = makeGroup(w, 'Een', ['Een'], { sheetId: a.id });
    const g2 = makeGroup(w, 'Twee', ['Twee'], { sheetId: a.id });
    const g3 = makeGroup(w, 'Drie', ['Drie'], { sheetId: b.id });
    await w.showSheet(a.id);
    await until(() => attachedKeys(w).includes(g1.sessions[0].key) && attachedKeys(w).includes(g2.sessions[0].key), 'both columns attached');
    assert.ok(!attachedKeys(w).includes(g3.sessions[0].key));
    await w.showSheet(b.id);
    await until(() => attachedKeys(w).includes(g3.sessions[0].key), 'the other sheet attached when shown');
    assert.equal(w.store.activeSheet(folder()), b.id);
  });

  it('"+ Sessie" on a sheet starts a loose session there with one click', async () => {
    const sheet = makeSheet(w, 'Los');
    await w.showSheet(sheet.id);
    await w.handleMessage({ type: 'newGroup', sheetId: sheet.id });
    const g = await until(() => w.store.groups().find(x => !x.closed && x.sheetId === sheet.id), 'a task on the sheet');
    assert.equal(g.sessions.length, 1);
    await until(() => attachedKeys(w).includes(g.sessions[0].key), 'its terminal attached');
  });

  it('"+" on a column adds a session to that task, as a tab in its column', async () => {
    const sheet = makeSheet(w, 'Plus');
    const g = makeGroup(w, 'Plus', ['Eerste'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    await w.handleMessage({ type: 'addSession', id: g.id });
    await until(() => w.store.group(g.id).sessions.length === 2, 'a second session');
    const second = w.store.group(g.id).sessions[1].key;
    await until(() => attachedKeys(w).includes(second), 'the new tab is in front and attached');
  });

  it('a tab dragged to another task moves the session; dropped beside a column it becomes a task of its own', async () => {
    const sheet = makeSheet(w, 'Slepen');
    const g1 = makeGroup(w, 'Bron', ['x', 'y'], { sheetId: sheet.id });
    const g2 = makeGroup(w, 'Doel', ['z'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const y = g1.sessions[1].key;
    await w.handleMessage({ type: 'moveSession', key: y, groupId: g2.id, index: 0 });
    assert.deepEqual(w.store.group(g2.id).sessions.map(s => s.key), [y, g2.sessions[0].key]);
    await w.handleMessage({ type: 'splitSession', key: y, sheetId: sheet.id, before: g2.id });
    const order = w.store.groups().filter(g => !g.closed && g.sheetId === sheet.id).sort((a, b) => a.pos - b.pos);
    assert.equal(order.length, 3);
    assert.equal(order[1].sessions[0].key, y);
    await until(() => attachedKeys(w).includes(y), 'the moved session shows in its new column');
  });

  it('a task dropped on "+ Werkblad" gets a new sheet, and the board goes there', async () => {
    const sheet = makeSheet(w, 'Oud');
    const g = makeGroup(w, 'Verhuizen', ['v'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    await w.handleMessage({ type: 'moveGroup', id: g.id, sheetId: null, before: null });
    const moved = w.store.group(g.id);
    assert.notEqual(moved.sheetId, sheet.id);
    assert.equal(w.store.sheet(moved.sheetId).name, 'Verhuizen');
  });

  it('a sheet dropped on another sheet: both stay sheets with their own task, they share a screen and both show; set loose, each has its own screen again', async () => {
    const a = makeSheet(w, 'Blijft');
    const b = makeSheet(w, 'Komt erbij');
    const g1 = makeGroup(w, 'Een', ['een'], { sheetId: a.id });
    const g2 = makeGroup(w, 'Twee', ['twee'], { sheetId: b.id });
    await w.showSheet(b.id);
    await w.handleMessage({ type: 'moveSheet', id: b.id, sheetId: a.id, side: 'right' });
    assert.equal(w.store.group(g1.id).sheetId, a.id);
    assert.equal(w.store.group(g2.id).sheetId, b.id);
    assert.ok(w.store.sheet(a.id).screen);
    assert.equal(w.store.sheet(b.id).screen, w.store.sheet(a.id).screen);
    const views = w.lastState().sheets.filter(s => s.id === a.id || s.id === b.id);
    assert.deepEqual(views.map(s => s.id), [a.id, b.id]);
    assert.equal(views[0].screen, views[1].screen);
    assert.notEqual(views[0].colorHex, undefined);
    await until(() => attachedKeys(w).includes(g1.sessions[0].key) && attachedKeys(w).includes(g2.sessions[0].key), 'both sheets show on the one screen');
    await w.handleMessage({ type: 'splitSheet', id: b.id });
    assert.equal(w.store.sheet(a.id).screen, null);
    assert.equal(w.store.sheet(b.id).screen, null);
  });

  it('a task of today that was not begun, clicked in the list: the owner chooses the open sheet or a new one; cancel starts nothing', async () => {
    const sheet = makeSheet(w, 'Open blad');
    makeGroup(w, 'Staat er al', ['al'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const task = w.tasks().find(t => !w.store.groups().some(g => !g.closed && g.todoId === t.id));
    assert.ok(task, 'a task of today without a group');
    const mine = () => w.store.groups().find(g => !g.closed && g.todoId === task.id);
    let asked = [];
    const answer = pickLabel => ({ pick: async items => { asked = items.map(i => i.label); return items.find(i => i.label.startsWith(pickLabel)); }, input: async () => undefined, confirm: async () => true, folder: async f => f });
    w.setPrompts(answer('Geen van beide'));
    await w.handleMessage({ type: 'startTask', id: task.id, sheetId: sheet.id, before: null, ask: true });
    assert.deepEqual(asked, ['Nieuwe sessie op "Open blad"', 'Nieuw werkblad']);
    assert.equal(mine(), undefined);
    w.setPrompts(answer('Nieuw werkblad'));
    await w.handleMessage({ type: 'startTask', id: task.id, sheetId: sheet.id, before: null, ask: true });
    w.setPrompts(null);
    const g = mine();
    assert.ok(g, 'the task started');
    assert.notEqual(g.sheetId, sheet.id);
    assert.equal(w.store.sheet(g.sheetId).name, task.title);
    await w.handleMessage({ type: 'closeGroup', id: g.id });
  });

  it('finishing a task: a warning first, then the undo on the board; after that its todo is ticked off, its sessions stop and it closes. A todo that cannot be ticked off closes nothing', async () => {
    const sheet = makeSheet(w, 'Rond');
    const g = makeGroup(w, 'Rond', ['r'], { sheetId: sheet.id, todoId: 't3' });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'attached');
    const closed = [];
    let works = false;
    const today = async () => ({ ok: true, tasks: [{ id: 't3', title: 'Rond' }], tickedOffToday: new Set() });
    w.setSource({ today, close: async id => { closed.push(id); return works ? { ok: true } : { ok: false, reason: 'offline' }; } });
    await w.refreshTodoist();
    let asked = null;
    const answer = yes => ({ pick: async () => undefined, input: async () => undefined, confirm: async (message, action, detail) => { asked = { message, detail }; return yes; }, folder: async f => f });
    // No to the warning: nothing happens. Yes: still nothing is written, the board counts down first.
    w.setPrompts(answer(false));
    await w.handleMessage({ type: 'finishTask', id: g.id });
    assert.equal(asked.message, '"Rond" afronden?');
    assert.match(asked.detail, /afgevinkt in Todoist, de sessie stopt, de taak sluit\. Daarna heb je nog 10 seconden/);
    w.setPrompts(answer(true));
    await w.handleMessage({ type: 'finishTask', id: g.id });
    assert.deepEqual(closed, []);
    assert.equal(w.store.group(g.id).closed, false);
    // The ten seconds are over, but Todoist does not answer: the task stays as it was.
    asked = null;
    await w.handleMessage({ type: 'finishNow', id: g.id });
    assert.equal(asked, null);
    assert.deepEqual(closed, ['t3']);
    assert.equal(w.store.group(g.id).closed, false);
    assert.ok(alive().includes(key));
    works = true;
    await w.handleMessage({ type: 'finishNow', id: g.id });
    w.setPrompts(null);
    await until(() => !alive().includes(key), 'the session stopped');
    assert.equal(w.store.group(g.id).closed, true);
    assert.equal(w.store.group(g.id).doneMarked, true);
    assert.ok(!w.tasks().some(t => t.id === 't3'));
    w.setSource(null);
    await w.refreshTodoist();
  });

  it('the todo tab: the state carries today\'s list and the timers of Vandaag; a new todo, a tick and a timer go where they belong, and Vandaag that does not answer gets its request back', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = w.vandaag.dir;
    assert.ok(!dir.includes('Application Support'), 'the tests never touch the real Vandaag');
    const inbox = path.join(dir, 'requests');
    const asked = () => (fs.existsSync(inbox) ? fs.readdirSync(inbox).filter(n => n.endsWith('.json')).sort().map(n => JSON.parse(fs.readFileSync(path.join(inbox, n), 'utf8'))) : []);
    const take = () => { for (const n of fs.readdirSync(inbox)) fs.unlinkSync(path.join(inbox, n)); };
    if (fs.existsSync(inbox)) take();      // what an earlier test still had waiting for Vandaag
    const list = [{ id: 'ta', title: 'Eerste' }, { id: 'tb', title: 'Tweede' }];
    const added = [], closed = [];
    w.setSource({
      today: async () => ({ ok: true, tasks: list.filter(t => !closed.includes(t.id)), tickedOffToday: new Set() }),
      add: async title => { added.push(title); list.push({ id: 'tn', title }); return { ok: true }; },
      close: async id => { closed.push(id); return { ok: true }; },
    });
    w.setPatience(600_000);      // Vandaag is "slow": what is asked stays there to be looked at
    await w.refreshTodoist();
    assert.deepEqual(w.lastState().todos.map(t => [t.id, t.groupId, t.status]), [['ta', null, 'new'], ['tb', null, 'new']]);

    // A new todo goes to Todoist, is on the list at once, and Vandaag is asked to read again.
    await w.handleMessage({ type: 'addTodo', title: '  Bel de drukker ' });
    assert.deepEqual(added, ['Bel de drukker']);
    assert.deepEqual(w.lastState().todos.map(t => t.title), ['Eerste', 'Tweede', 'Bel de drukker']);
    assert.deepEqual(asked().map(r => r.action), ['refresh']);
    await w.handleMessage({ type: 'addTodo', title: '   ' });
    assert.equal(added.length, 1);
    take();

    // A timer is Vandaag's: the request waits there. Vandaag saves its state, and the board shows the timer.
    await w.handleMessage({ type: 'timer', action: 'start', id: 'ta' });
    assert.deepEqual(asked().map(r => [r.action, r.taskId]), [['start', 'ta']]);
    take();
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sessions: [{ id: 'ta', tasks: [{ id: 'ta', title: 'Eerste' }], mode: { timer: { minutes: 25 } }, startedAt: Date.now() / 1000 - 978307200, pausedTotal: 0, extra: 0, tint: 0 }] }));
    await until(() => w.lastState().timers.length === 1, 'the board follows the state of Vandaag');
    assert.deepEqual(w.lastState().timers.map(t => [t.id, t.taskIds, t.minutes]), [['ta', ['ta'], 25]]);

    // Vandaag is not running: the request is taken back, so nothing starts later by surprise.
    w.setPatience(150);
    await w.handleMessage({ type: 'timer', action: 'pause', id: 'ta' });
    assert.equal(asked().length, 1);
    await until(() => asked().length === 0, 'the request was withdrawn');

    // A todo that was not begun is ticked off from the tab.
    await w.handleMessage({ type: 'tickTodo', id: 'tb' });
    assert.deepEqual(closed, ['tb']);
    assert.ok(!w.lastState().todos.some(t => t.id === 'tb'));
    await until(() => asked().length === 0, 'the request to read again was withdrawn');
    fs.unlinkSync(path.join(dir, 'state.json'));
    w.setPatience(null);
    w.setSource(null);
    await w.refreshTodoist();
  });

  it('Cmd+1 … Cmd+9 (the command behind the keys) shows the sheet with that number; Cmd+9 is the last; a number without a sheet does nothing', async () => {
    const a = makeSheet(w, 'Nummer een');
    makeGroup(w, 'Op een', [], { sheetId: a.id });
    const b = makeSheet(w, 'Nummer twee');
    makeGroup(w, 'Op twee', [], { sheetId: b.id });
    await w.refresh();
    const sheets = w.lastState().sheets;
    const at = id => sheets.findIndex(s => s.id === id) + 1;
    await vscode.commands.executeCommand('werkplek.showSheetNr', { nr: at(a.id) });
    assert.equal(w.board.active(), a.id);
    await vscode.commands.executeCommand('werkplek.showSheetNr', { nr: 9 });
    assert.equal(w.board.active(), sheets[sheets.length - 1].id);
    await vscode.commands.executeCommand('werkplek.showSheetNr', { nr: at(a.id) });
    await vscode.commands.executeCommand('werkplek.showSheetNr', { nr: sheets.length + 1 > 8 ? 0 : sheets.length + 1 });
    assert.equal(w.board.active(), a.id);
  });

  it('Cmd+E: the page and the editor may both report the key; the side bar is toggled once', async () => {
    const sent = [];
    const real = w.board.toggleSide.bind(w.board);
    w.board.toggleSide = () => { sent.push('toggle'); real(); };
    await w.handleMessage({ type: 'toggleSide' });
    await vscode.commands.executeCommand('werkplek.toggleSide');
    assert.deepEqual(sent, ['toggle']);
    await new Promise(r => setTimeout(r, 300));
    await vscode.commands.executeCommand('werkplek.toggleSide');
    assert.deepEqual(sent, ['toggle', 'toggle']);
    w.board.toggleSide = real;
  });

  it('closing a task stops its sessions and lets go of its terminals; the todo is untouched', async () => {
    const sheet = makeSheet(w, 'Dicht');
    const g = makeGroup(w, 'Dicht', ['d'], { sheetId: sheet.id, todoId: 't3' });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'attached');
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => true, folder: async f => f });
    await w.handleMessage({ type: 'closeGroup', id: g.id });
    w.setPrompts(null);
    await until(() => !alive().includes(key), 'the session stopped');
    assert.equal(w.store.group(g.id).closed, true);
    assert.ok(!attachedKeys(w).includes(key));
  });

  it('a sheet opened in a new window stands in the second window (with its terminals there); closing that window brings it back to the main window', async () => {
    const a = makeSheet(w, 'Hier');
    const b = makeSheet(w, 'Daar');
    const g = makeGroup(w, 'Op twee', ['t'], { sheetId: b.id });
    makeGroup(w, 'Op een', ['e'], { sheetId: a.id });
    await w.showSheet(a.id);
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => true, folder: async f => f });
    try {
    await vscode.commands.executeCommand('werkplek.openInNewWindow', { id: b.id });
    await until(() => w.board.isOpen('2'), 'the second window opened');
    assert.equal(w.store.sheet(b.id).win, '2');
    await w.refresh();
    assert.ok(!w.lastState().sheets.some(s => s.id === b.id), 'not in the main window any more');
    assert.ok(w.lastState().sheets.some(s => s.id === a.id));
    assert.equal(w.lastState().secondOpen, true);
    // Its terminal attaches in the second page.
    await until(() => attachedKeys(w).includes(g.sessions[0].key), 'the second page attached its terminal');
    assert.ok(w.board.log.some(l => l.startsWith('attach [2] 2:')), w.board.log.filter(l => l.startsWith('attach')).join('\n'));
    // Back: the menu of the second window.
    await vscode.commands.executeCommand('werkplek.toMainWindow', { id: b.id });
    assert.equal(w.store.sheet(b.id).win, undefined);
    await vscode.commands.executeCommand('werkplek.openInNewWindow', { id: b.id });
    // The second window closes: its sheets show in the main window again (and keep their place for next time).
    w.board.close('2');
    await until(() => !w.board.isOpen('2'), 'the second window closed');
    await w.refresh();
    assert.ok(w.lastState().sheets.some(s => s.id === b.id), 'back in the main window');
    } finally { w.board.close('2'); w.setPrompts(null); }
  });

  it('what the owner makes in the second window stands there, and the main window keeps the sheet it shows', async () => {
    const a = makeSheet(w, 'Hoofd');
    const b = makeSheet(w, 'Twee');
    makeGroup(w, 'Op hoofd', ['h'], { sheetId: a.id });
    const onB = makeGroup(w, 'Op twee', ['t'], { sheetId: b.id });
    const c = makeSheet(w, 'Ook twee');
    makeGroup(w, 'Op ook twee', ['o'], { sheetId: c.id });
    await w.showSheet(a.id);
    w.setPrompts({ pick: async () => undefined, input: async () => 'Gemaakt daar', confirm: async () => true, folder: async f => f });
    try {
    await vscode.commands.executeCommand('werkplek.openInNewWindow', { id: b.id });
    await vscode.commands.executeCommand('werkplek.openInNewWindow', { id: c.id });
    await until(() => w.board.isOpen('2'), 'the second window opened');
    await w.refresh();
    const mainSheet = () => w.store.activeSheet(w.folder);
    assert.equal(mainSheet(), a.id);
    const fresh = () => w.store.sheets().filter(s => ![a.id, b.id, c.id].includes(s.id)).map(s => s.id);
    // "+ Werkblad" in the second window.
    await w.board.handle({ type: 'newSheet' }, '2');
    assert.equal(fresh().length, 1);
    assert.equal(w.store.sheet(fresh()[0]).win, '2', 'the new sheet stands in the second window');
    assert.equal(mainSheet(), a.id, 'the main window still shows its sheet');
    w.store.removeSheet(fresh()[0]);
    // "+ Sessie" on a new sheet, from the second window.
    await w.board.handle({ type: 'newGroup', sheetId: null }, '2');
    await until(() => fresh().length === 1, 'a sheet for the new session');
    assert.equal(w.store.sheet(fresh()[0]).win, '2');
    assert.equal(mainSheet(), a.id);
    // A task of the second window dropped on its "+": a sheet of its own, there.
    await w.board.handle({ type: 'moveGroup', id: onB.id, sheetId: null, before: null }, '2');
    await until(() => fresh().length === 2, 'a sheet for the moved task');
    assert.ok(fresh().every(id => w.store.sheet(id).win === '2'), 'both new sheets in the second window: ' + JSON.stringify(fresh().map(id => [w.store.sheet(id).name, w.store.sheet(id).win, w.store.groups().filter(g => g.sheetId === id && !g.closed).map(g => g.name)])) + ' last ' + w.board.lastWindow() + ' ' + w.board.log.slice(-12).join(' | '));
    assert.equal(mainSheet(), a.id);
    // Closing the sheet the second window shows: the sheet beside it in that window comes forward, not one of the main window.
    await w.showSheet(c.id);
    assert.equal(w.store.activeSheet(w.folder, '2'), c.id);
    await vscode.commands.executeCommand('werkplek.closeSheet', { id: c.id });
    const next = w.store.activeSheet(w.folder, '2');
    assert.ok(next && w.store.sheet(next).win === '2', 'the second window shows one of its own: ' + next);
    assert.equal(mainSheet(), a.id);
    } finally { w.board.close('2'); w.setPrompts(null); }
  });

  it('closing a task that hangs on a todo asks whether the todo is done too: tick off (party), only close, or cancel', async () => {
    const sheet = makeSheet(w, 'Koppel');
    const closed = [];
    w.setSource({ today: async () => ({ ok: true, tasks: [{ id: 't3', title: 'Een' }, { id: 't4', title: 'Twee' }], tickedOffToday: new Set() }), close: async id => { closed.push(id); return { ok: true }; } });
    await w.refreshTodoist();
    const a = makeGroup(w, 'Een', ['a'], { sheetId: sheet.id, pos: 0, todoId: 't3' });
    const b = makeGroup(w, 'Twee', ['b'], { sheetId: sheet.id, pos: 1, todoId: 't4' });
    await w.showSheet(sheet.id);
    await until(() => attachedKeys(w).includes(a.sessions[0].key), 'attached');
    const asked = [];
    let answer;
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => true, choose: async (...q) => { asked.push(q); return answer; }, folder: async f => f });
    // Cancel: nothing happens.
    answer = undefined;
    await w.handleMessage({ type: 'closeGroup', id: a.id });
    assert.deepEqual(asked[0], ['"Een" sluiten?', 'Deze taak hangt aan een todo. Ook afvinken in Todoist? De sessie stopt.', ['Afvinken en sluiten', 'Alleen sluiten']]);
    assert.equal(w.store.group(a.id).closed, false);
    // Tick off: the todo is closed in Todoist, the task closes done, and the board throws a party.
    answer = 'Afvinken en sluiten';
    await w.handleMessage({ type: 'closeGroup', id: a.id });
    assert.deepEqual(closed, ['t3']);
    assert.equal(w.store.group(a.id).closed, true);
    assert.equal(w.store.group(a.id).doneMarked, true);
    assert.ok(w.board.log.some(l => l === `celebrate task ${a.id}`), 'party');
    // The cross on its last session asks the same; only close: the todo stays open.
    answer = 'Alleen sluiten';
    await w.handleMessage({ type: 'closeSession', key: b.sessions[0].key });
    assert.equal(asked[2][0], '"Twee" sluiten?');
    assert.deepEqual(closed, ['t3']);
    assert.equal(w.store.group(b.id).closed, true);
    assert.equal(w.store.group(b.id).doneMarked, false);
    w.setPrompts(null);
    w.setSource(null);
  });

  it('the cross on a sheet asks once, closes its tasks, removes the sheet and shows the sheet beside it; the todos are untouched', async () => {
    const sheet = makeSheet(w, 'Stempelkaart');
    const other = makeSheet(w, 'Leads');
    const a = makeGroup(w, 'Taak A', ['a1', 'a2'], { sheetId: sheet.id, pos: 0, todoId: 't3' });
    const b = makeGroup(w, 'Taak B', ['b1'], { sheetId: sheet.id, pos: 1 });
    const c = makeGroup(w, 'Taak C', ['c1'], { sheetId: other.id });
    await w.showSheet(sheet.id);
    const keys = [a, b].flatMap(g => g.sessions.map(s => s.key));
    await until(() => [a, b].every(g => attachedKeys(w).includes(g.sessions[0].key)), 'the sheet attached');
    const asked = [];
    let yes = false;
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async (...q) => { asked.push(q); return yes; }, folder: async f => f });
    await w.handleMessage({ type: 'closeSheet', id: sheet.id });
    // Taak A hangs on a todo: the one question also asks about ticking it off (answers without a choice close without ticking off).
    assert.deepEqual(asked, [['Werkblad "Stempelkaart" sluiten?', 'Alleen sluiten', '2 taken sluiten en alle 3 sessies stoppen. Eén taak hangt aan een todo: ook afvinken in Todoist?']]);
    assert.ok(w.store.sheet(sheet.id), 'cancelling removed the sheet');
    assert.equal(w.store.group(a.id).closed, false);
    yes = true;
    await w.handleMessage({ type: 'closeSheet', id: sheet.id });
    w.setPrompts(null);
    assert.equal(asked.length, 2, 'one question for the whole sheet');
    assert.equal(w.store.sheet(sheet.id), null);
    assert.deepEqual([a, b].map(g => w.store.group(g.id).closed), [true, true]);
    assert.equal(w.store.group(a.id).sessions.length, 2, 'the conversations must stay findable');
    await until(() => !keys.some(k => alive().includes(k)), 'its sessions stopped');
    assert.ok(!keys.some(k => attachedKeys(w).includes(k)));
    assert.equal(w.store.group(c.id).closed, false);
    assert.equal(w.store.activeSheet(folder()), other.id);
    assert.deepEqual(w.lastState().sheets.map(s => s.name), ['Leads']);
  });

  it('the cross on an empty sheet removes it without a question', async () => {
    const empty = makeSheet(w, 'Leeg');
    await w.showSheet(empty.id);
    let asked = 0;
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => { asked++; return false; }, folder: async f => f });
    await vscode.commands.executeCommand('werkplek.closeSheet', { id: empty.id });
    w.setPrompts(null);
    assert.equal(asked, 0);
    assert.equal(w.store.sheet(empty.id), null);
    assert.equal(w.store.activeSheet(folder()), null);
  });

  it('the cross on a tab stops that session only; on the last tab it closes the task, which keeps its session', async () => {
    const sheet = makeSheet(w, 'Kruisje');
    const g = makeGroup(w, 'Kruisje', ['een', 'twee'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const [a, b] = g.sessions.map(s => s.key);
    await until(() => attachedKeys(w).includes(a), 'attached');
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => true, folder: async f => f });
    await w.handleMessage({ type: 'closeSession', key: a });
    await until(() => !alive().includes(a), 'the session stopped');
    assert.deepEqual(w.store.group(g.id).sessions.map(s => s.key), [b]);
    assert.equal(w.store.group(g.id).closed, false);
    // Cmd+W closes the session that has the keyboard.
    await w.board.handle({ type: 'focusSession', key: b });
    await vscode.commands.executeCommand('werkplek.closeActiveSession');
    w.setPrompts(null);
    await until(() => !alive().includes(b), 'the last session stopped');
    assert.equal(w.store.group(g.id).closed, true);
    assert.deepEqual(w.store.group(g.id).sessions.map(s => s.key), [b]);
  });

  it('Cmd+T adds a tab to the selected task; Cmd+W on a selected task without sessions closes that task', async () => {
    const sheet = makeSheet(w, 'Toetsen');
    const g = makeGroup(w, 'Vol', ['een'], { sheetId: sheet.id });
    const other = makeGroup(w, 'Ander', ['a'], { sheetId: sheet.id });
    const empty = makeGroup(w, 'Leeg', [], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    await until(() => attachedKeys(w).includes(g.sessions[0].key), 'attached');
    await w.board.handle({ type: 'focusSession', key: g.sessions[0].key });
    // The key reaches the extension twice (page and shortcut): one session comes, not two.
    await Promise.all([w.handleMessage({ type: 'addSession', id: g.id, by: 'key' }), vscode.commands.executeCommand('werkplek.addSessionHere')]);
    assert.equal(w.store.group(g.id).sessions.length, 2);
    assert.equal(w.store.group(other.id).sessions.length, 1);
    await until(() => attachedKeys(w).includes(w.store.group(g.id).sessions[1].key), 'the new tab is in front and attached');
    await sleep(300);
    await w.board.handle({ type: 'focusGroup', id: empty.id });
    await vscode.commands.executeCommand('werkplek.closeActiveSession');
    assert.equal(w.store.group(empty.id).closed, true);
    assert.equal(w.store.group(g.id).closed, false);
    assert.equal(w.store.group(g.id).sessions.length, 2);
    // Into an empty task Cmd+T brings its first session.
    const leeg = makeGroup(w, 'Leeg 2', [], { sheetId: sheet.id });
    await sleep(300);
    await w.board.handle({ type: 'focusGroup', id: leeg.id });
    await vscode.commands.executeCommand('werkplek.addSessionHere');
    assert.equal(w.store.group(leeg.id).sessions.length, 1);
  });

  it('Cmd+W on an empty sheet closes the sheet after a question', async () => {
    const sheet = makeSheet(w, 'Leeg blad');
    await w.showSheet(sheet.id);
    await sleep(300);
    let asked = null;
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async message => { asked = message; return false; }, folder: async f => f });
    await vscode.commands.executeCommand('werkplek.closeActiveSession');
    assert.equal(asked, 'Werkblad "Leeg blad" sluiten?');
    assert.ok(w.store.sheet(sheet.id), 'no: the sheet stays');
    await sleep(300);
    w.setPrompts({ pick: async () => undefined, input: async () => undefined, confirm: async () => true, folder: async f => f });
    await vscode.commands.executeCommand('werkplek.closeActiveSession');
    w.setPrompts(null);
    assert.equal(w.store.sheet(sheet.id), null);
  });

  it('a session that stopped resumes when its terminal attaches again', async () => {
    const sheet = makeSheet(w, 'Hervat');
    const g = makeGroup(w, 'Hervat', ['h'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'attached');
    await w.tmux.stop(key);
    await until(() => !attachedKeys(w).includes(key), 'the view of the stopped session ended');
    await w.board.handle({ type: 'attach', viewId: `${g.id}:test`, key, cols: 80, rows: 24 });
    await until(() => alive().includes(key) && attachedKeys(w).includes(key), 'resumed and attached again');
  });

  it('a session that ends by itself is not restarted until it is asked for', async () => {
    const sheet = makeSheet(w, 'Exit');
    const g = makeGroup(w, 'Exit', ['e'], { sheetId: sheet.id });
    const other = makeGroup(w, 'Ander', ['a'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key) && attachedKeys(w).includes(other.sessions[0].key), 'both attached');
    await w.tmux.stop(key);
    await until(() => !attachedKeys(w).includes(key), 'the view ended');
    // Something else changes on the board: a redraw must not start the stopped session again.
    await w.handleMessage({ type: 'addSession', id: other.id });
    await sleep(2500);
    assert.ok(!alive().includes(key), 'the stopped session stayed stopped');
    await w.showSession(key);
    await until(() => alive().includes(key) && attachedKeys(w).includes(key), 'asked for: it starts');
  });

  it('a click in the side bar on a task opens its sheet and gives its waiting session the keyboard', async () => {
    const a = makeSheet(w, 'A');
    const b = makeSheet(w, 'B');
    makeGroup(w, 'Een', ['Een'], { sheetId: a.id });
    const g = makeGroup(w, 'Twee', ['Twee'], { sheetId: b.id });
    await w.showSheet(a.id);
    await w.handleMessage({ type: 'openGroup', id: g.id });
    assert.equal(w.store.activeSheet(folder()), b.id);
    assert.ok(w.board.log.some(l => l === `reveal ${b.id} ${g.sessions[0].key}`), w.board.log.join('\n'));
  });

  it('the address Vandaag opens shows the task on the board', async () => {
    const sheet = makeSheet(w, 'Vandaag');
    const g = makeGroup(w, 'Uit Vandaag', ['u'], { sheetId: sheet.id });
    const shown = await w.handleUri(vscode.Uri.parse(`vscode://samyfarahat.werkplek/open?groep=${g.id}`));
    assert.equal(shown, 'here');
    assert.equal(w.store.activeSheet(folder()), sheet.id);
    await until(() => attachedKeys(w).includes(g.sessions[0].key), 'its terminal attached');
  });

  it('accounts: a werkblad beats the project default; a chat switches account and goes on with the same conversation', async () => {
    const fake = w.starters()[0];
    w.setStarters([{ ...fake, name: 'Account A' }, { ...fake, name: 'Account B' }, { name: 'Shell', kind: 'shell', start: '', resume: '' }]);
    const pickLabel = want => ({ pick: async items => items.find(i => i.label.startsWith(want)), input: async () => undefined, confirm: async () => true, folder: async f => f });
    try {
      const sheet = makeSheet(w, 'Accounts');
      await w.showSheet(sheet.id);
      // Project default: B. A new session takes it.
      w.setPrompts(pickLabel('Account B'));
      await vscode.commands.executeCommand('werkplek.projectAccount');
      assert.equal(w.store.projectAccount(w.folder), 'Account B');
      await w.handleMessage({ type: 'newGroup', sheetId: sheet.id });
      const g = await until(() => w.store.groups().find(x => !x.closed && x.sheetId === sheet.id), 'a task on the sheet');
      assert.equal(g.sessions[0].starter, 'Account B');
      // The werkblad says A: the next session there takes A.
      w.setPrompts(pickLabel('Account A'));
      await vscode.commands.executeCommand('werkplek.sheetAccount', { id: sheet.id });
      assert.equal(w.store.sheet(sheet.id).account, 'Account A');
      await vscode.commands.executeCommand('werkplek.addSession', { id: g.id });
      const second = await until(() => w.store.group(g.id).sessions[1], 'a second session');
      assert.equal(second.starter, 'Account A');
      // "Standaard volgen" takes the werkblad's own choice away again.
      w.setPrompts(pickLabel('Standaard volgen'));
      await vscode.commands.executeCommand('werkplek.sheetAccount', { id: sheet.id });
      assert.equal(w.store.sheet(sheet.id).account, undefined);
      // The first chat goes on with A: its process restarts with the other starter, same key and conversation id.
      const first = w.store.group(g.id).sessions[0];
      await until(() => alive().includes(first.key), 'the first session runs');
      const before = (await w.tmux.created()).get(first.key);
      await sleep(1100);        // tmux counts in whole seconds
      w.setPrompts(pickLabel('Account A'));
      await vscode.commands.executeCommand('werkplek.sessionAccount', { key: first.key });
      const after = w.store.group(g.id).sessions.find(s => s.key === first.key);
      assert.equal(after.starter, 'Account A');
      assert.equal(after.agentId, first.agentId);
      assert.equal(after.name, 'Account A 2', 'a name that only said the account follows it');
      await until(async () => (await w.tmux.created()).get(first.key) > before, 'its process started again');
    } finally {
      w.setPrompts(null);
      w.setStarters(null);
      w.store.setProjectAccount(w.folder, null);
    }
  });

  it('closing the board leaves every session running; opening it again attaches again', async () => {
    const sheet = makeSheet(w, 'Blijft');
    const g = makeGroup(w, 'Blijft', ['b'], { sheetId: sheet.id });
    await w.showSheet(sheet.id);
    const key = g.sessions[0].key;
    await until(() => attachedKeys(w).includes(key), 'attached');
    const tab = boardTab();
    await vscode.window.tabGroups.close(tab);
    await until(() => !w.board.isOpen(), 'closed');
    await sleep(300);
    assert.ok(alive().includes(key), 'still running');
    assert.equal(attachedKeys(w).length, 0);
    await vscode.commands.executeCommand('werkplek.open');
    await until(() => attachedKeys(w).includes(key), 'attached again');
  });
});
