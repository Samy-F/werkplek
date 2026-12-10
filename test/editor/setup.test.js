const assert = require('node:assert/strict');
const vscode = require('vscode');
const { api } = require('./helpers');

const globalValue = key => vscode.workspace.getConfiguration().inspect(key).globalValue;
const setGlobal = (key, value) => vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global);

describe('setting up the editor as a workplace', () => {
  let w;
  before(async () => { w = await api(); });
  beforeEach(async () => {
    await w.setup.forget();
    await setGlobal('editor.minimap.enabled', true);          // a value the owner set himself
    await setGlobal('breadcrumbs.enabled', undefined);        // a value he never set
  });
  after(async () => { await w.setup.undo(); await w.setup.forget(); await setGlobal('editor.minimap.enabled', undefined); });

  it('setup applies the workplace settings', async () => {
    await w.setup.apply();
    assert.equal(globalValue('editor.minimap.enabled'), false);
    assert.equal(globalValue('breadcrumbs.enabled'), false);
    assert.equal(globalValue('workbench.startupEditor'), 'welcomePage');
    assert.equal(globalValue('window.restoreWindows'), 'none');
    assert.equal(globalValue('workbench.activityBar.location'), 'hidden');
    assert.equal(globalValue('workbench.statusBar.visible'), false);
    assert.equal(globalValue('workbench.editor.showTabs'), 'none');
  });

  it('undo puts back a value that was set and removes one that was not', async () => {
    await w.setup.apply();
    assert.equal(await w.setup.undo(), true);
    assert.equal(globalValue('editor.minimap.enabled'), true);
    assert.equal(globalValue('breadcrumbs.enabled'), undefined);
    assert.equal(await w.setup.undo(), false, 'there was nothing left to undo');
  });

  it('applying twice keeps the first backup, so undo still returns to the owner\'s own values', async () => {
    await w.setup.apply();
    await w.setup.apply();
    await w.setup.undo();
    assert.equal(globalValue('editor.minimap.enabled'), true);
  });

  it('the question is asked once; "Niet nu" changes nothing', async () => {
    let asked = 0;
    const no = async (message, detail, yes, later) => { asked++; assert.deepEqual([message, yes, later], ['Editor inrichten als werkplek?', 'Inrichten', 'Niet nu']); return false; };
    await w.setup.offer(no);
    await w.setup.offer(no);
    assert.equal(asked, 1);
    assert.equal(globalValue('editor.minimap.enabled'), true);
    assert.equal(globalValue('breadcrumbs.enabled'), undefined);
  });

  it('an owner with an older setup is asked once about the new settings only; an old setting goes back', async () => {
    await setGlobal('terminal.integrated.tabs.title', undefined);
    await setGlobal('workbench.statusBar.visible', undefined);
    // An older setup: everything but the three new settings, plus one this version no longer sets.
    await w.setup.apply(['workbench.startupEditor', 'editor.minimap.enabled', 'breadcrumbs.enabled', 'workbench.editor.empty.hint', 'window.restoreWindows']);
    const backup = w.setup.state.get('setup.backup');
    await w.setup.state.update('setup.backup', { ...backup, 'terminal.integrated.tabs.title': { had: false } });
    await setGlobal('terminal.integrated.tabs.title', '${sequence}');
    await setGlobal('editor.minimap.enabled', true);     // the owner turned it back on himself
    const asked = [];
    let claims = 0;
    const claim = () => ++claims === 1;
    await w.setup.offer(async message => { asked.push(message); return true; }, claim);
    await w.setup.offer(async message => { asked.push(message); return true; }, claim);
    assert.deepEqual(asked, ['Het hele venster als Werkplek?']);
    assert.equal(globalValue('workbench.statusBar.visible'), false);
    assert.equal(globalValue('editor.minimap.enabled'), true, 'a setting he changed back is not overwritten');
    assert.equal(globalValue('terminal.integrated.tabs.title'), undefined, 'the setting this version no longer needs went back');
  });

  it('"Inrichten" applies the settings', async () => {
    await w.setup.offer(async () => true);
    assert.equal(globalValue('editor.minimap.enabled'), false);
  });
});
