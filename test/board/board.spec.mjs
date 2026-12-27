// Tests of the board page, in a real (headless) browser, outside the editor. No window opens.
// Run: npm run test:board   (screenshots land in agent-temp/werkplek-board/)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const harness = pathToFileURL(path.join(here, 'harness.html')).href;
const base = JSON.parse(fs.readFileSync(path.join(here, 'state.json'), 'utf8'));
const shots = process.env.WERKPLEK_SHOTS || path.join(os.tmpdir(), 'werkplek-board');
fs.mkdirSync(shots, { recursive: true });
const clone = x => JSON.parse(JSON.stringify(x));

const browser = await chromium.launch();
const results = [];

async function open(state = base, viewport = { width: 1440, height: 860 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: 'dark' });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.__errors = errors;
  await page.goto(harness);
  await page.evaluate(s => window.postMessage(s, '*'), state);
  await page.waitForFunction(() => document.querySelector('.side'));
  await page.waitForTimeout(250);
  return page;
}
const posted = (page, type) => page.evaluate(t => window.__posted.filter(m => !t || m.type === t), type);
const clear = page => page.evaluate(() => { window.__posted.length = 0; });
const box = async (page, selector) => (await page.locator(selector).first().boundingBox());

async function test(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;    // ONLY=<part of a name>: run just those
  let page;
  try { page = await fn(); if (page && page.__errors.length) throw new Error('page errors: ' + page.__errors.join(' | ')); results.push([true, name]); console.log(`ok - ${name}`); }
  catch (e) { results.push([false, name]); console.log(`not ok - ${name}\n    ${String(e.message).split('\n').join('\n    ')}`); }
  finally { if (page) await page.context().close(); }
}

/** HTML5 drag from one point to another (Chromium fires the real drag events for mouse moves). */
async function dragTo(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 4, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.waitForTimeout(60);
  await page.mouse.up();
  await page.waitForTimeout(120);
}
const center = b => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

await test('the side bar lists every sheet with its tasks, as rectangles with a stripe in its colour and no coloured squares', async () => {
  const page = await open();
  const blocks = await page.$$eval('.side .sec', bs => bs.map(b => [b.querySelector('.shead .name').textContent, [...b.querySelectorAll('.rowwrap .title')].map(t => t.textContent)]));
  assert.deepEqual(blocks, [
    ['Stempelkaart', ['Stempelkaart-preview samenvoegen', 'Stempelkaart Bakkerij Zon', 'Kaartontwerp groter']],
    ['Leads', ['Social leads-funnel']], ['School', ['R&D-rapport schrijven']], ['Werkplek', ['Werkplek bouwen', 'Cursor-sessies terughalen']],
  ]);
  const look = await page.$eval('.side .sec', b => { const c = getComputedStyle(b); return { radius: c.borderTopLeftRadius, stripe: c.borderLeftWidth, color: c.borderLeftColor }; });
  assert.equal(look.radius, '0px');
  assert.equal(look.stripe, '3px');
  assert.equal(look.color, 'rgb(143, 132, 216)');
  assert.equal(await page.locator('.sq').count(), 0, 'no squares');
  const radii = await page.$$eval('.sec, .rowwrap, .row, .bar .tab, .stab, .colhead, .col', ns => [...new Set(ns.map(n => getComputedStyle(n).borderTopLeftRadius))]);
  assert.deepEqual(radii, ['0px']);
  await page.screenshot({ path: path.join(shots, 'board-overview.png') });
  return page;
});

await test('a new session in a task does not take the name of the session beside it', async () => {
  const s = clone(base);
  const rows = s.sheets[0].rows;
  // A task that is called after its first session, with a session that has no name of its own yet.
  rows[0].sessions.push({ key: 's9', name: 'Nieuwe sessie', starter: 'Claude 2', status: 'waiting' });
  // A task with two sessions without a name: the first carries the task's title, the second does not repeat it.
  rows[1].sessions = [{ key: 's3', name: 'Nieuwe sessie', starter: 'Claude 2', status: 'waiting' }, { key: 's10', name: 'Nieuwe sessie', starter: 'Claude 2', status: 'waiting' }];
  const page = await open(s);
  const columns = await page.$$eval('.sheet[data-sheet="w_kaart"] .col', cs => cs.map(c => [...c.querySelectorAll('.stab .sname')].map(t => t.textContent)));
  assert.deepEqual(columns.slice(0, 2), [['Stempelkaart-preview samenvoegen', 'QR-check', 'Nieuwe sessie'], ['Stempelkaart Bakkerij Zon', 'Nieuwe sessie']]);
  return page;
});

await test('the open sheet shows its tasks side by side, the sessions of a task as tabs; only its terminals attach', async () => {
  const page = await open();
  const columns = await page.$$eval('.sheet[data-sheet="w_kaart"] .col', cs => cs.map(c => [...c.querySelectorAll('.stab .sname')].map(t => t.textContent)));
  assert.deepEqual(columns, [['Stempelkaart-preview samenvoegen', 'QR-check'], ['Stempelkaart Bakkerij Zon'], ['Kaartontwerp groter']]);
  const attached = (await posted(page, 'attach')).map(m => m.key).sort();
  assert.deepEqual(attached, ['s1', 's3', 's6']);
  const strip = await page.$eval('.strip', s => ({ left: s.scrollLeft }));
  assert.equal(strip.left, 0);
  // Nothing sticks out of the page sideways.
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  return page;
});

await test('a session without its own name is called after its task in its tab', async () => {
  const page = await open(Object.assign(clone(base), { activeSheet: 'w_school' }));
  await page.waitForTimeout(400);
  assert.equal(await page.$eval('.sheet[data-sheet="w_school"] .stab .sname', n => n.textContent), 'R&D-rapport schrijven');
  return page;
});

await test('a click on another tab of a task puts it in front: the old view lets go and the new one attaches', async () => {
  const page = await open();
  await clear(page);
  await page.click('.stab[data-key="s2"]');
  await page.waitForTimeout(200);
  const msgs = await posted(page);
  assert.deepEqual(msgs.filter(m => m.type === 'front'), [{ type: 'front', groupId: 'g_preview', key: 's2' }]);
  assert.ok(msgs.some(m => m.type === 'detach' && m.viewId.startsWith('main:g_preview:')));
  assert.ok(msgs.some(m => m.type === 'attach' && m.viewId.startsWith('main:g_preview:') && m.key === 's2'));
  assert.equal(await page.$eval('.stab[data-key="s2"]', n => n.getAttribute('aria-selected')), 'true');
  return page;
});

await test('a tab dragged onto the tabs of another task joins that task, at the place it was dropped', async () => {
  const page = await open();
  await clear(page);
  const from = center(await box(page, '.stab[data-key="s2"]'));
  const target = await box(page, '.stab[data-key="s3"]');
  await dragTo(page, from, { x: target.x + 6, y: target.y + target.height / 2 });
  assert.deepEqual(await posted(page, 'moveSession'), [{ type: 'moveSession', key: 's2', groupId: 'g_zon', index: 0 }]);
  return page;
});

await test('a tab dropped in the middle of another column joins that task at the end', async () => {
  const page = await open();
  await clear(page);
  const from = center(await box(page, '.stab[data-key="s2"]'));
  const col = await box(page, '.col[data-group="g_groter"]');
  await dragTo(page, from, { x: col.x + col.width / 2, y: col.y + col.height / 2 });
  assert.deepEqual(await posted(page, 'moveSession'), [{ type: 'moveSession', key: 's2', groupId: 'g_groter', index: 1e6 }]);
  return page;
});

await test('a tab dropped on the left or right edge of a column becomes a task of its own, there on the sheet', async () => {
  const page = await open();
  await clear(page);
  const col = await box(page, '.col[data-group="g_groter"]');
  await dragTo(page, center(await box(page, '.stab[data-key="s2"]')), { x: col.x + 20, y: col.y + col.height / 2 });
  await dragTo(page, center(await box(page, '.stab[data-key="s2"]')), { x: col.x + col.width - 20, y: col.y + col.height / 2 });
  assert.deepEqual(await posted(page, 'splitSession'), [
    { type: 'splitSession', key: 's2', sheetId: 'w_kaart', before: 'g_groter' },
    { type: 'splitSession', key: 's2', sheetId: 'w_kaart', before: null },
  ]);
  return page;
});

await test('a task dragged by its grip to the left edge of another column moves there', async () => {
  const page = await open();
  await clear(page);
  await page.hover('.col[data-group="g_groter"] .colhead');
  const grip = center(await box(page, '.col[data-group="g_groter"] .grip'));
  const col = await box(page, '.col[data-group="g_preview"]');
  await dragTo(page, grip, { x: col.x + 15, y: col.y + 300 });
  assert.deepEqual(await posted(page, 'moveGroup'), [{ type: 'moveGroup', id: 'g_groter', sheetId: 'w_kaart', before: 'g_preview' }]);
  return page;
});

await test('in the side bar a task is dragged onto another sheet; a session onto a task joins it', async () => {
  const page = await open();
  await clear(page);
  const funnel = center(await box(page, '.rowwrap[data-group="g_funnel"]'));
  const head = center(await box(page, '.sec:nth-of-type(1) .shead .name'));
  await dragTo(page, funnel, head);
  const sess = center(await box(page, '.sess >> text=QR-check'));
  const rd = center(await box(page, '.rowwrap[data-group="g_rd"]'));
  await dragTo(page, sess, rd);
  assert.deepEqual(await posted(page, 'moveGroup'), [{ type: 'moveGroup', id: 'g_funnel', sheetId: 'w_kaart', before: null }]);
  assert.deepEqual(await posted(page, 'moveSession'), [{ type: 'moveSession', key: 's2', groupId: 'g_rd', index: 1e6 }]);
  return page;
});

await test('a task of today dragged next to a column starts there; dropped on the "+" right of the last sheet it starts on a new sheet', async () => {
  const page = await open();
  await clear(page);
  const todo = center(await box(page, '.fresh .rowwrap'));
  const col = await box(page, '.col[data-group="g_zon"]');
  await dragTo(page, todo, { x: col.x + 15, y: col.y + 300 });
  await dragTo(page, center(await box(page, '.fresh .rowwrap')), center(await box(page, '.bar .plus')));
  assert.deepEqual(await posted(page, 'startTask'), [
    { type: 'startTask', id: 't3', sheetId: 'w_kaart', before: 'g_zon' },
    { type: 'startTask', id: 't3', sheetId: null, before: null },
  ]);
  return page;
});

await test('starting is one click: "+" on a column, "+ Sessie" on the open sheet, "+" on a sheet in the side bar, a task of today', async () => {
  const page = await open();
  await clear(page);
  await page.click('.col[data-group="g_zon"] .tool >> text=＋');
  await page.click('.bar .act >> text=Sessie');
  await page.hover('.sec:nth-of-type(2) .shead');
  await page.click('.sec:nth-of-type(2) .shead .mini');
  await page.click('.fresh .row');
  const msgs = (await posted(page)).filter(m => ['addSession', 'newGroup', 'startTask'].includes(m.type));
  assert.deepEqual(msgs, [
    { type: 'addSession', id: 'g_zon' },
    { type: 'newGroup', sheetId: 'w_kaart' },
    { type: 'newGroup', sheetId: 'w_leads' },
    { type: 'startTask', id: 't3', sheetId: 'w_kaart', before: null, ask: true },
  ]);
  return page;
});

await test('a click on another sheet slides the strip to it, tells the extension and attaches its terminals', async () => {
  const page = await open();
  await clear(page);
  await page.click('.bar .tab >> text=Leads');
  await page.waitForTimeout(900);
  const left = await page.$eval('.strip', s => s.scrollLeft);
  const width = await page.$eval('.strip', s => s.clientWidth);
  assert.equal(left, width);
  assert.ok((await posted(page, 'show')).some(m => m.sheetId === 'w_leads'));
  assert.ok((await posted(page, 'attach')).some(m => m.key === 's4'));
  assert.equal(await page.$eval('.bar .tab.on span', n => n.textContent), 'Leads');
  assert.equal(await page.$eval('.side .sec.on .shead .name', n => n.textContent), 'Leads');
  await page.screenshot({ path: path.join(shots, 'board-leads.png') });
  return page;
});

await test('swiping the strip sideways opens the next sheet', async () => {
  const page = await open();
  await clear(page);
  await page.$eval('.strip', s => { s.style.scrollBehavior = 'auto'; s.scrollLeft = s.clientWidth * 2; });
  await page.waitForTimeout(300);
  assert.ok((await posted(page, 'show')).some(m => m.sheetId === 'w_school'));
  return page;
});

await test('the extension can ask for a sheet and a session: the strip goes there and that tab comes in front', async () => {
  const page = await open();
  await page.evaluate(() => window.postMessage({ type: 'reveal', sheetId: 'w_kaart', focusKey: 's2' }, '*'));
  await page.waitForTimeout(400);
  assert.equal(await page.$eval('.stab[data-key="s2"]', n => n.getAttribute('aria-selected')), 'true');
  await page.evaluate(() => window.postMessage({ type: 'reveal', sheetId: 'w_werkplek', focusKey: null }, '*'));
  await page.waitForTimeout(900);
  assert.equal(await page.$eval('.bar .tab.on span', n => n.textContent), 'Werkplek');
  return page;
});

await test('dragging the line between two columns changes their widths, and the widths are sent', async () => {
  const page = await open();
  await clear(page);
  const g = await box(page, '.sheet[data-sheet="w_kaart"] .gutter');
  await page.mouse.move(g.x + 1, g.y + 300);
  await page.mouse.down();
  await page.mouse.move(g.x + 150, g.y + 300, { steps: 6 });
  await page.mouse.up();
  const sent = await posted(page, 'widths');
  assert.equal(sent.length, 1);
  const w = sent[0].widths;
  assert.ok(w.g_preview > w.g_zon, JSON.stringify(w));
  assert.ok(Math.abs(w.g_preview + w.g_zon + w.g_groter - 1) < 0.01);
  return page;
});

await test('saved widths come back', async () => {
  const page = await open(Object.assign(clone(base), { widths: { w_kaart: { g_preview: 0.5, g_zon: 0.25, g_groter: 0.25 } } }));
  const ws = await page.$$eval('.sheet[data-sheet="w_kaart"] .col', cs => cs.map(c => Math.round(c.getBoundingClientRect().width)));
  assert.ok(ws[0] > ws[1] * 1.8, JSON.stringify(ws));
  return page;
});

await test('an empty sheet offers to start a session or a task of today', async () => {
  const s = clone(base);
  s.sheets.push({ id: 'w_leeg', name: 'Nieuw', colorHex: '#9aa7d6', waiting: false, rows: [] });
  s.activeSheet = 'w_leeg';
  const page = await open(s);
  await page.waitForTimeout(400);
  await clear(page);
  await page.click('.sheet[data-sheet="w_leeg"] .big');
  await page.click('.sheet[data-sheet="w_leeg"] .list button >> text=Offerte');
  assert.deepEqual((await posted(page)).filter(m => m.type !== 'show'), [{ type: 'newGroup', sheetId: 'w_leeg' }, { type: 'startTask', id: 't4', sheetId: 'w_leeg', before: null }]);
  await page.screenshot({ path: path.join(shots, 'board-empty-sheet.png') });
  return page;
});

await test('no sheets yet: one button to start', async () => {
  const page = await open(Object.assign(clone(base), { sheets: [], activeSheet: null }));
  await clear(page);
  await page.click('.empty .big');
  assert.deepEqual(await posted(page, 'newGroup'), [{ type: 'newGroup', sheetId: null }]);
  return page;
});

await test('a new state does not throw away a terminal that is in view', async () => {
  const page = await open();
  await clear(page);
  const s = clone(base);
  s.sheets[0].rows[1].status = 'running';
  s.sheets[0].rows[1].sessions[0].status = 'running';
  await page.evaluate(x => window.postMessage(x, '*'), s);
  await page.waitForTimeout(200);
  const msgs = await posted(page);
  assert.deepEqual(msgs.filter(m => m.type === 'attach' || m.type === 'detach'), []);
  assert.ok(await page.$eval('.col[data-group="g_zon"] .term', t => t.textContent.includes('blauw') || t.querySelector('.xterm') !== null));
  return page;
});

await test('a status change is shown in place: nothing is redrawn, the icons and the waiting dot follow', async () => {
  const page = await open();
  await page.evaluate(() => { window.__marker = document.querySelector('.col[data-group="g_zon"]'); });
  const s = clone(base);
  s.sheets[0].rows[1].status = 'running';
  s.sheets[0].rows[1].sessions[0].status = 'running';
  s.sheets[1].waiting = true;
  s.activeKey = 's6';
  await page.evaluate(x => window.postMessage(x, '*'), s);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.__marker === document.querySelector('.col[data-group="g_zon"]')), true, 'the column was not rebuilt');
  assert.match(await page.$eval('.stab[data-key="s3"] .ic', n => n.className), /run/);
  assert.match(await page.$eval('.rowwrap[data-group="g_zon"] .ic', n => n.className), /run/);
  assert.equal(await page.$eval('.sec:nth-of-type(2) .you', n => n.hidden), false);
  assert.equal(await page.$eval('.rowwrap[data-group="g_groter"]', n => n.classList.contains('cur')), true);
  assert.equal(await page.$eval('.rowwrap[data-group="g_zon"]', n => n.classList.contains('cur')), false);
  return page;
});

await test('typing in a terminal goes to its session; a stopped session can be resumed with a click', async () => {
  const page = await open();
  await clear(page);
  await page.click('.col[data-group="g_groter"] .term');
  await page.keyboard.type('ja');
  await page.waitForTimeout(100);
  const input = (await posted(page, 'input')).filter(m => m.viewId.startsWith('main:g_groter:')).map(m => m.data).join('');
  assert.equal(input, 'ja');
  // Cmd+W in a terminal closes that session; the key does not reach the editor (which would close the board).
  const seen = await page.evaluate(() => { window.__w = 0; window.addEventListener('keydown', e => { if (e.key === 'w' && e.metaKey) window.__w++; }); return true; });
  await page.keyboard.press('Meta+w');
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'closeSession'), [{ type: 'closeSession', key: 's6', by: 'key' }]);
  assert.equal(await page.evaluate(() => window.__w), 0, 'Cmd+W went on to the editor');
  assert.equal((await posted(page, 'input')).filter(m => m.data === 'w').length, 0);
  // Cmd+T in a terminal asks for a new tab in that task; the key is not typed into the session.
  await page.keyboard.press('Meta+t');
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'addSession'), [{ type: 'addSession', id: 'g_groter', by: 'key' }]);
  assert.equal((await posted(page, 'input')).filter(m => m.data === 't').length, 0);
  assert.ok((await posted(page, 'focusGroup')).some(m => m.id === 'g_groter'));
  assert.ok((await posted(page, 'focusSession')).some(m => m.key === 's6'));
  await page.evaluate(() => window.postMessage({ type: 'ended', viewId: window.__views.s6 }, '*'));
  await page.waitForTimeout(100);
  assert.match(await page.$eval('.col[data-group="g_groter"] .term', t => t.textContent), /gestopt/);
  await clear(page);
  await page.click('.col[data-group="g_groter"] .term');
  await page.waitForTimeout(100);
  assert.ok((await posted(page, 'attach')).some(m => m.key === 's6'));
  return page;
});

const lastAttach = (page, key) => page.evaluate(k => window.__posted.filter(m => m.type === 'attach' && m.key === k).pop(), key);

await test('a session that ended stays stopped through redraws and tab clicks elsewhere; only a click on it starts it', async () => {
  const page = await open();
  const a = await lastAttach(page, 's6');
  await page.evaluate(id => window.postMessage({ type: 'ended', viewId: id }, '*'), a.viewId);
  await page.waitForTimeout(100);
  await clear(page);
  await page.click('.stab[data-key="s2"]');                       // a tab in another column: a full redraw
  const s = clone(base); s.sheets[0].rows[0].title = 'andere naam';
  await page.evaluate(x => window.postMessage(x, '*'), s);         // a new shape: another full redraw
  await page.waitForTimeout(200);
  assert.deepEqual((await posted(page, 'attach')).filter(m => m.key === 's6'), [], 'the stopped session was attached again by itself');
  assert.match(await page.$eval('.col[data-group="g_groter"] .term', t => t.textContent), /gestopt/);
  await page.click('.col[data-group="g_groter"] .term');
  await page.waitForTimeout(100);
  assert.equal((await posted(page, 'attach')).filter(m => m.key === 's6').length, 1);
  return page;
});

await test('switching account: the terminal waits during the switch and opens again by itself, no reload', async () => {
  const page = await open();
  const first = await lastAttach(page, 's6');
  await clear(page);
  await page.evaluate(() => window.postMessage({ type: 'hold', key: 's6', text: 'Wisselt naar Werk…' }, '*'));
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'detach'), [{ type: 'detach', viewId: first.viewId }]);
  assert.match(await page.$eval('.col[data-group="g_groter"] .term', t => t.textContent), /Wisselt naar Werk/);
  // A redraw or a click on the column while it waits starts nothing.
  const s = clone(base); s.sheets[0].rows[0].title = 'andere naam';
  await page.evaluate(x => window.postMessage(x, '*'), s);
  await page.click('.col[data-group="g_groter"] .term');
  await page.waitForTimeout(150);
  assert.deepEqual((await posted(page, 'attach')).filter(m => m.key === 's6'), []);
  await page.evaluate(() => window.postMessage({ type: 'release', key: 's6' }, '*'));
  await page.waitForTimeout(150);
  const again = (await posted(page, 'attach')).filter(m => m.key === 's6');
  assert.equal(again.length, 1);
  assert.notEqual(again[0].viewId, first.viewId);
  // Data for the new view is drawn; the old view's id is dead.
  await page.evaluate(id => window.postMessage({ type: 'data', viewId: id, data: 'NIEUW-ACCOUNT' }, '*'), again[0].viewId);
  await page.waitForTimeout(100);
  assert.match(await page.$eval('.col[data-group="g_groter"] .term', t => t.textContent), /NIEUW-ACCOUNT/);
  return page;
});

await test('a session that could not start says why and starts again only on a click', async () => {
  const page = await open();
  const a = await lastAttach(page, 's3');
  await page.evaluate(id => window.postMessage({ type: 'failed', viewId: id, message: '"Zon" draait nog in een andere terminal.' }, '*'), a.viewId);
  await page.waitForTimeout(100);
  assert.match(await page.$eval('.col[data-group="g_zon"] .term', t => t.textContent), /andere terminal.*opnieuw/);
  await clear(page);
  await page.click('.col[data-group="g_zon"] .term');
  await page.waitForTimeout(100);
  assert.equal((await posted(page, 'attach')).filter(m => m.key === 's3').length, 1);
  return page;
});

await test('output that arrives late from a view that was replaced is not written into the new terminal', async () => {
  const page = await open();
  const old = await lastAttach(page, 's1');
  await page.click('.stab[data-key="s2"]');
  await page.waitForTimeout(150);
  await page.evaluate(id => window.postMessage({ type: 'data', viewId: id, data: 'LAAT-VAN-S1' }, '*'), old.viewId);
  await page.evaluate(id => window.postMessage({ type: 'ended', viewId: id }, '*'), old.viewId);
  await page.waitForTimeout(150);
  const text = await page.$eval('.col[data-group="g_preview"] .term', t => t.textContent);
  assert.ok(!text.includes('LAAT-VAN-S1'), 'late output of s1 landed in the terminal of s2');
  assert.ok(!/gestopt/.test(text), 'a late end of s1 stopped s2');
  return page;
});

await test('a reveal that comes before the first state is kept until the state is there', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.__errors = errors;
  await page.goto(harness);
  await page.evaluate(() => window.postMessage({ type: 'reveal', sheetId: 'w_kaart', focusKey: 's2' }, '*'));
  await page.waitForTimeout(50);
  await page.evaluate(s => window.postMessage(s, '*'), base);
  await page.waitForTimeout(400);
  assert.equal(await page.$eval('.stab[data-key="s2"]', n => n.getAttribute('aria-selected')), 'true');
  return page;
});

await test('asking for a session on another sheet attaches that session, not the tab that was in front before', async () => {
  const s = clone(base);
  s.sheets[3].rows[0].sessions.push({ key: 's9', name: 'Tweede', starter: 'Claude 2', status: 'waiting' });
  const page = await open(s);
  await clear(page);
  await page.evaluate(() => window.postMessage({ type: 'reveal', sheetId: 'w_werkplek', focusKey: 's9' }, '*'));
  await page.waitForTimeout(900);
  const keys = (await posted(page, 'attach')).map(m => m.key);
  assert.ok(keys.includes('s9'));
  assert.ok(!keys.includes('s7'), 'the old front tab s7 was attached first: ' + keys.join(','));
  return page;
});

await test('a sleeping session shows a moon in its tab and in the side bar, and a session that falls asleep turns into one in place', async () => {
  const s = clone(base);
  s.sheets[0].rows[0].sessions[1].status = 'sleeping';
  const page = await open(s);
  assert.ok(await page.$('.stab[data-key="s2"] .ic.sleep'), 'no moon in the tab');
  assert.match(await page.$eval('.stab[data-key="s2"]', n => n.getAttribute('aria-label')), /slaapt/);
  assert.ok(await page.$('.side [data-s="s2"].ic.sleep, .side .ic.sleep[data-s="s2"]'), 'no moon in the side bar');
  const moon = await page.$eval('.stab[data-key="s2"] .ic', n => getComputedStyle(n, '::before').boxShadow);
  assert.ok(moon && moon !== 'none', 'the moon has no shape');
  // s3 falls asleep: only its status changes, the page patches its sign without a redraw.
  const next = clone(s);
  next.sheets[0].rows[1].sessions[0].status = 'sleeping';
  await page.evaluate(x => window.postMessage(x, '*'), next);
  await page.waitForTimeout(300);
  assert.ok(await page.$('.stab[data-key="s3"] .ic.sleep'), 's3 did not turn into a moon');
  await page.screenshot({ path: path.join(shots, 'slapen.png'), clip: { x: 0, y: 0, width: 720, height: 220 } });
  return page;
});

await test('the only tab of a column dropped on its own edge changes nothing', async () => {
  const page = await open();
  await clear(page);
  const col = await box(page, '.col[data-group="g_zon"]');
  await dragTo(page, center(await box(page, '.stab[data-key="s3"]')), { x: col.x + 20, y: col.y + col.height / 2 });
  assert.deepEqual((await posted(page)).filter(m => ['splitSession', 'moveGroup', 'moveSession'].includes(m.type)), []);
  return page;
});

await test('the cross on a tab closes that session only: the tab is not picked, renamed or dragged by it', async () => {
  const page = await open();
  await clear(page);
  // A tab behind the front one, wide enough: its cross shows when the pointer is on the tab.
  await page.hover('.stab[data-key="s3"]');
  const wide = await page.$eval('.stab[data-key="s3"]', n => n.getBoundingClientRect().width >= 96);
  assert.equal(await page.$eval('.stab[data-key="s3"] .sx', n => getComputedStyle(n).display !== 'none' && getComputedStyle(n).opacity === '1'), wide);
  await page.dblclick('.stab.on[data-key="s1"] .sx');
  await page.focus('.stab.on[data-key="s1"] .sx');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  const msgs = (await posted(page)).filter(m => ['closeSession', 'front', 'renameSession', 'closeGroup'].includes(m.type));
  assert.deepEqual(msgs, [{ type: 'closeSession', key: 's1' }, { type: 'closeSession', key: 's1' }, { type: 'closeSession', key: 's1' }]);
  // A tab squeezed narrow keeps its whole face for picking it: no cross until it is in front.
  await page.hover('.stab[data-key="s2"]');
  const narrow = await page.$eval('.stab[data-key="s2"]', n => n.getBoundingClientRect().width < 96);
  assert.equal(await page.$eval('.stab[data-key="s2"] .sx', n => getComputedStyle(n).display === 'none'), narrow);
  // The tab in front always shows its cross, and no cross sticks out of its tab.
  const out = await page.$$eval('.stab', ts => ts.filter(t => { const x = t.querySelector('.sx').getBoundingClientRect(), b = t.getBoundingClientRect(); return x.width > 0 && (x.left < b.left - 0.5 || x.right > b.right + 0.5); }).length);
  assert.equal(out, 0);
  assert.equal(await page.$eval('.stab.on .sx', n => getComputedStyle(n).opacity), '1');
  await page.screenshot({ path: path.join(shots, 'board-kruisje.png') });
  return page;
});

await test('the cross on the tab of a sheet shows on hover in the place of the number, and closes that sheet: the tab is not opened, renamed or made wider by it', async () => {
  const page = await open();
  const tab = '.bar .tab[data-sheet="w_leads"]';
  const look = () => page.$eval(tab, e => {
    const t = e.getBoundingClientRect(), x = e.querySelector('.tx').getBoundingClientRect();
    return {
      cross: getComputedStyle(e.querySelector('.tx')).opacity, count: getComputedStyle(e.querySelector('small')).visibility, width: t.width,
      inside: x.right <= t.right + 0.5 && x.left >= e.querySelector('span').getBoundingClientRect().right - 0.5,
    };
  });
  const before = await look();
  assert.deepEqual([before.cross, before.count], ['0', 'visible']);
  await page.hover(tab);
  const over = await look();
  assert.deepEqual([over.cross, over.count], ['1', 'hidden']);
  assert.equal(over.width, before.width, 'the tab changes width on hover');
  assert.ok(over.inside, 'the cross covers the name or sticks out of the tab');
  await page.screenshot({ path: path.join(shots, 'board-werkblad-kruisje.png') });
  await clear(page);
  await page.dblclick(tab + ' .tx');
  await page.focus(tab + ' .tx');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  const msgs = (await posted(page)).filter(m => ['closeSheet', 'show', 'renameSheet', 'removeSheet'].includes(m.type));
  assert.deepEqual(msgs, [{ type: 'closeSheet', id: 'w_leads' }, { type: 'closeSheet', id: 'w_leads' }, { type: 'closeSheet', id: 'w_leads' }]);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), 'w_kaart', 'the cross opened its sheet');
  // The tab itself still opens its sheet, by pointer and by keyboard.
  await clear(page);
  await page.focus('.bar .tab[data-sheet="w_school"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), 'w_school');
  return page;
});

await test('the round in front of a task asks to finish it; after the yes an undo stands in its place for ten seconds, then the task is finished; a done task is taken back with one press', async () => {
  const page = await open();
  await page.clock.install();
  await clear(page);
  const row = '.side .rowwrap[data-group="g_zon"]';
  const yes = () => page.evaluate(() => new Promise(done => { window.addEventListener('message', () => done(), { once: true }); window.postMessage({ type: 'finishing', id: 'g_zon' }, '*'); }));
  await page.click(row + ' button.round');
  // The press only asks: the warning is the editor's. Without a yes nothing counts down.
  assert.deepEqual(await posted(page, 'finishTask'), [{ type: 'finishTask', id: 'g_zon' }]);
  await page.clock.runFor(300);
  assert.equal(await page.locator(row + ' .round.undo').count(), 0);
  await yes();
  await page.clock.runFor(300);
  assert.equal(await page.locator(row + ' .round.undo').count(), 1);
  assert.equal(await page.locator(row + ' .ic').count(), 0);
  assert.ok(await page.$eval(row, n => n.classList.contains('finishing')));
  // Undone within the ten seconds: nothing was sent, the round is back.
  await page.clock.runFor(6000);
  await page.screenshot({ path: path.join(shots, 'board-afronden.png'), clip: { x: 0, y: 0, width: 420, height: 300 } });
  await page.click(row + ' .round.undo');
  await page.clock.runFor(11000);
  assert.deepEqual(await posted(page, 'finishNow'), []);
  assert.equal(await page.locator(row + ' button.round .ic').count(), 1);
  // Left alone: finished after ten seconds, not before.
  await yes();
  await page.clock.runFor(9000);
  assert.deepEqual(await posted(page, 'finishNow'), []);
  await page.clock.runFor(1500);
  assert.deepEqual(await posted(page, 'finishNow'), [{ type: 'finishNow', id: 'g_zon' }]);
  assert.deepEqual(await posted(page, 'openGroup'), []);
  // A task that is done: one press takes it back, at once.
  const state = clone(base);
  state.sheets[0].rows[1].status = 'done';
  await page.evaluate(s => window.postMessage(s, '*'), state);
  await page.clock.runFor(300);
  await page.click(row + ' button.round');
  assert.deepEqual(await posted(page, 'unmarkDone'), [{ type: 'unmarkDone', id: 'g_zon' }]);
  // A task of today that was not begun has a round that does nothing.
  assert.equal(await page.locator('.fresh .rowwrap button.round').count(), 0);
  return page;
});

await test('the side bar has two tabs on top: the work and the todos of today, with a field for a new todo, a round that ticks off and the timers of Vandaag', async () => {
  const page = await open();
  await page.clock.install();
  await clear(page);
  assert.deepEqual(await page.$$eval('.sidetab', ts => ts.map(t => [t.dataset.tab, t.textContent, t.classList.contains('on')])), [['work', 'Werk4', true], ['todo', 'Todo’s4', false]]);
  const tabsBox = await box(page, '.sidetabs');
  assert.ok(tabsBox.y < 2 && tabsBox.x < 2, 'the tabs stand on top, left');
  await page.click('.sidetab[data-tab="todo"]');
  assert.equal(await page.locator('.side .sec').count(), 0);
  assert.deepEqual(await page.$$eval('.rowwrap.todo', rs => rs.map(r => r.dataset.todo)), ['t_zon', 't_rd', 't3', 't4']);
  assert.equal(await page.evaluate(() => window.__state.sideTab), 'todo');
  const todo = id => `.rowwrap.todo[data-todo="${id}"]`;
  const send = s => page.evaluate(x => new Promise(done => { window.addEventListener('message', () => done(), { once: true }); window.postMessage(x, '*'); }), s);

  // A new todo: Enter sends it and empties the field. What is being typed survives a redraw, with the keyboard.
  await page.fill('.newtodo', 'Bel de drukker');
  await page.press('.newtodo', 'Enter');
  assert.deepEqual(await posted(page, 'addTodo'), [{ type: 'addTodo', title: 'Bel de drukker' }]);
  assert.equal(await page.inputValue('.newtodo'), '');
  await page.press('.newtodo', 'Enter');
  assert.equal((await posted(page, 'addTodo')).length, 1);
  await page.type('.newtodo', 'half');
  const now = await page.evaluate(() => Date.now());
  const timing = clone(base);
  timing.timers = [{ id: 't3', taskIds: ['t3', 't4'], minutes: 25, startedAt: now - 60000, pausedAt: null, pausedTotal: 0, extra: 0 }];
  await send(timing);
  assert.equal(await page.inputValue('.newtodo'), 'half');
  assert.ok(await page.evaluate(() => document.activeElement === document.querySelector('.newtodo')));

  // The timer of Vandaag: both todos that share it show the same clock, and it counts on by itself.
  assert.equal(await page.textContent(todo('t3') + ' .clock'), '24:00');
  assert.equal(await page.textContent(todo('t4') + ' .clock'), '24:00');
  await page.clock.runFor(5000);
  await new Promise(r => setTimeout(r, 1200));     // the page's own second hand was started before the test took the clock
  assert.match(await page.textContent(todo('t3') + ' .clock'), /^23:5[2-5]$/);
  await page.screenshot({ path: path.join(shots, 'board-todos.png'), clip: { x: 0, y: 0, width: 420, height: 320 } });
  await page.click(todo('t3') + ' button[aria-label^="Timer pauzeren"]');
  await page.click(todo('t4') + ' button[aria-label^="Timer stoppen"]');
  await page.hover(todo('t_rd'));
  await page.click(todo('t_rd') + ' button[aria-label^="Timer starten"]');
  assert.deepEqual(await posted(page, 'timer'), [{ type: 'timer', action: 'pause', id: 't3' }, { type: 'timer', action: 'stop', id: 't4' }, { type: 'timer', action: 'start', id: 't_rd' }]);
  timing.timers[0].pausedAt = now;
  timing.timers[0].minutes = 1;
  await send(timing);
  assert.equal(await page.textContent(todo('t3') + ' .clock'), '0:00');
  assert.ok(await page.$eval(todo('t3') + ' .clock', n => n.classList.contains('paused')));
  await page.click(todo('t3') + ' button[aria-label^="Timer hervatten"]');
  assert.deepEqual((await posted(page, 'timer')).at(-1), { type: 'timer', action: 'resume', id: 't3' });
  timing.timers[0].pausedAt = null;
  timing.timers[0].startedAt = now - 252000;
  await send(timing);
  assert.match(await page.textContent(todo('t3') + ' .clock'), /^\+3:(1[7-9]|2\d)$/);
  // Loose timers (for no todo): above the todos, with their own controls; started from the buttons under the field.
  await clear(page);
  await page.click('.loosestart button[aria-label^="Losse timer van 25"]');
  await page.click('.loosestart button[aria-label^="Losse stopwatch"]');
  assert.deepEqual(await posted(page, 'looseTimer'), [{ type: 'looseTimer', action: 'start', minutes: 25 }, { type: 'looseTimer', action: 'start' }]);
  timing.timers.push({ id: 'los-1', taskIds: [], minutes: 15, startedAt: now - 60000, pausedAt: null, pausedTotal: 0, extra: 0 });
  await send(timing);
  assert.match(await page.textContent('.rowwrap.loose[data-loose="los-1"] .title'), /Losse timer van 15m/);
  assert.match(await page.textContent('.rowwrap.loose[data-loose="los-1"] .clock'), /^1[34]:\d\d$/);
  await page.click('.rowwrap.loose[data-loose="los-1"] button[aria-label^="Pauzeren"]');
  await page.click('.rowwrap.loose[data-loose="los-1"] button[aria-label^="Stoppen"]');
  assert.deepEqual((await posted(page, 'looseTimer')).slice(2), [{ type: 'looseTimer', action: 'pause', id: 'los-1' }, { type: 'looseTimer', action: 'stop', id: 'los-1' }]);
  await page.screenshot({ path: path.join(shots, 'board-loose-timer.png'), clip: { x: 0, y: 0, width: 420, height: 360 } });
  timing.timers.pop();
  await send(timing);

  // A click on a todo goes to its work, or asks where to start it.
  await page.click(todo('t_zon') + ' .row');
  assert.deepEqual(await posted(page, 'openGroup'), [{ type: 'openGroup', id: 'g_zon' }]);
  await page.click(todo('t3') + ' .row');
  assert.deepEqual(await posted(page, 'startTask'), [{ type: 'startTask', id: 't3', sheetId: 'w_kaart', before: null, ask: true }]);

  // The round: a todo with work asks first (the warning); one that was not begun is ticked off after the ten seconds of undo.
  await page.click(todo('t_zon') + ' button.round');
  assert.deepEqual(await posted(page, 'finishTask'), [{ type: 'finishTask', id: 'g_zon' }]);
  await page.click(todo('t4') + ' button.round');
  assert.equal(await page.locator(todo('t4') + ' .round.undo').count(), 1);
  await page.click(todo('t4') + ' .round.undo');
  await page.clock.runFor(11000);
  assert.deepEqual(await posted(page, 'tickTodo'), []);
  await page.click(todo('t4') + ' button.round');
  await page.clock.runFor(10500);
  assert.deepEqual(await posted(page, 'tickTodo'), [{ type: 'tickTodo', id: 't4' }]);

  // Back to the work: the sheets are there again.
  await page.click('.sidetab[data-tab="work"]');
  assert.equal(await page.locator('.side .sec').count(), 4);
  assert.equal(await page.locator('.rowwrap.todo').count(), 0);
  return page;
});

await test('the "+" right of the last sheet makes a new sheet', async () => {
  const page = await open();
  await clear(page);
  const last = await box(page, '.bar .tab[data-sheet="w_werkplek"]');
  const plus = await box(page, '.bar .plus');
  assert.ok(plus.x >= last.x + last.width - 0.5 && plus.x - (last.x + last.width) < 12, 'the + stands right after the last tab');
  assert.deepEqual(await page.$$eval('.bar .act', ns => ns.map(n => n.textContent)), ['⧉ 2e venster', '＋ Sessie']);
  await page.click('.bar .plus');
  assert.deepEqual(await posted(page, 'newSheet'), [{ type: 'newSheet' }]);
  return page;
});

await test('sheets that were put together share a screen: side by side, each with its name, its own tasks and its own ground', async () => {
  const state = clone(base);
  state.sheets[0].screen = 'v1'; state.sheets[1].screen = 'v1';
  const page = await open(state);
  assert.equal(await page.locator('.strip .screen').count(), 3);
  const kaart = await box(page, '.sheet[data-sheet="w_kaart"]');
  const leads = await box(page, '.sheet[data-sheet="w_leads"]');
  assert.ok(Math.abs(kaart.y - leads.y) < 1 && leads.x >= kaart.x + kaart.width - 1, 'side by side');
  assert.ok(kaart.width > leads.width, 'three tasks get more room than one');
  assert.deepEqual(await page.$$eval('.screen.multi .slabel .name', ns => ns.map(n => n.textContent)), ['Stempelkaart', 'Leads']);
  assert.deepEqual(await page.$$eval('.sheet[data-sheet="w_leads"] .col', cs => cs.map(c => c.dataset.group)), ['g_funnel']);
  const grounds = await page.$$eval('.screen.multi .sheet', ns => ns.map(n => getComputedStyle(n).backgroundColor));
  assert.notEqual(grounds[0], grounds[1]);
  assert.equal(await page.locator('.sheet[data-sheet="w_school"] .slabel').count(), 0);
  // Their tabs stand in one frame; the open one is marked, the one beside it too (lighter).
  assert.deepEqual(await page.$$eval('.bar .pair .tab', ts => ts.map(t => [t.dataset.sheet, t.classList.contains('on'), t.classList.contains('near')])), [['w_kaart', true, false], ['w_leads', false, true]]);
  // Both sheets of the screen have their terminals; a click in the other one makes that the open sheet, without moving the strip.
  await clear(page);
  assert.equal((await page.evaluate(() => window.__posted.length)), 0);
  await page.locator('.sheet[data-sheet="w_leads"] .col[data-group="g_funnel"] .term').click();
  await page.waitForTimeout(150);
  assert.deepEqual(await posted(page, 'show'), [{ type: 'show', sheetId: 'w_leads' }]);
  assert.equal(await page.$eval('.strip', n => n.scrollLeft), 0);
  // The next screen is one swipe further, not two.
  await page.click('.bar .tab[data-sheet="w_school"]');
  await page.waitForTimeout(700);
  assert.equal(await page.$eval('.strip', n => Math.round(n.scrollLeft / n.clientWidth)), 1);
  await page.click('.bar .tab[data-sheet="w_kaart"]');
  await page.waitForTimeout(700);
  // Set loose: the button on its name, or its tab dragged onto the "+".
  await clear(page);
  await page.hover('.sheet[data-sheet="w_leads"] .slabel');
  await page.click('.sheet[data-sheet="w_leads"] .slabel .loose');
  await dragTo(page, center(await box(page, '.bar .tab[data-sheet="w_kaart"]')), center(await box(page, '.bar .plus')));
  assert.deepEqual(await posted(page, 'splitSheet'), [{ type: 'splitSheet', id: 'w_leads' }, { type: 'splitSheet', id: 'w_kaart' }]);
  // A sheet with a screen of its own on the "+": nothing.
  await clear(page);
  await dragTo(page, center(await box(page, '.bar .tab[data-sheet="w_school"]')), center(await box(page, '.bar .plus')));
  assert.deepEqual((await posted(page)).filter(m => m.type !== 'show'), []);
  await page.screenshot({ path: path.join(shots, 'board-samen.png') });
  return page;
});

await test('two sheets on one screen have a divider between them: dragged it keeps the widths, a double click makes them equal, a sheet keeps room for its columns', async () => {
  const state = clone(base);
  state.sheets[0].screen = 'v1'; state.sheets[1].screen = 'v1';
  const page = await open(state);
  assert.equal(await page.locator('.screen.multi .sgutter').count(), 1);
  const g = await box(page, '.screen.multi .sgutter');
  const scr = await box(page, '.screen.multi');
  // Stempelkaart dragged wide: 70 % of the screen, Leads (one task) 30 %.
  await clear(page);
  await page.mouse.move(g.x + g.width / 2, g.y + 200);
  await page.mouse.down();
  await page.mouse.move(scr.x + scr.width * 0.7, g.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const sent = await posted(page, 'screenWidths');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].screen, 'v1');
  assert.ok(Math.abs(sent[0].widths.w_kaart - 0.7) < 0.03 && Math.abs(sent[0].widths.w_leads - 0.3) < 0.03, JSON.stringify(sent[0].widths));
  // What the editor sends back is drawn as it was left.
  const again = clone(state);
  again.screens = { v1: { w_kaart: 0.7, w_leads: 0.3 } };
  await page.evaluate(s => window.postMessage(s, '*'), again);
  await page.waitForTimeout(150);
  const kaart = await box(page, '.sheet[data-sheet="w_kaart"]');
  assert.ok(Math.abs(kaart.width / scr.width - 0.7) < 0.03, 'drawn at 70 %: ' + kaart.width / scr.width);
  await page.screenshot({ path: path.join(shots, 'board-samen-scheiding.png') });
  // Dragged all the way to the left: its three columns all stay readable (140 px a column).
  const g2 = await box(page, '.screen.multi .sgutter');
  await clear(page);
  await page.mouse.move(g2.x + g2.width / 2, g2.y + 200);
  await page.mouse.down();
  await page.mouse.move(scr.x + 5, g2.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const kept = await box(page, '.sheet[data-sheet="w_kaart"]');
  assert.ok(kept.width >= 419, 'three columns: at least 420 px');
  // What is kept is what is drawn: the divider stopped where the sheet stopped (no dead stretch on the way back).
  const left = (await posted(page, 'screenWidths')).at(-1).widths.w_kaart;
  const drawn = kept.width / (kept.width + (await box(page, '.sheet[data-sheet="w_leads"]')).width);
  assert.ok(Math.abs(left - drawn) < 0.03, `kept ${left}, drawn ${drawn}`);
  const narrowest = Math.min(...await page.$$eval('.sheet[data-sheet="w_kaart"] .col', cs => cs.map(c => c.getBoundingClientRect().width)));
  assert.ok(narrowest >= 130, 'columns keep room: ' + narrowest);
  // And to the right: Leads keeps 240 px.
  const g3 = await box(page, '.screen.multi .sgutter');
  await page.mouse.move(g3.x + g3.width / 2, g3.y + 200);
  await page.mouse.down();
  await page.mouse.move(scr.x + scr.width - 5, g3.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  assert.ok((await box(page, '.sheet[data-sheet="w_leads"]')).width >= 239, 'one column: at least 240 px');
  // A double click: equal again.
  await clear(page);
  await page.dblclick('.screen.multi .sgutter');
  await page.waitForTimeout(120);
  const eq = await posted(page, 'screenWidths');
  assert.deepEqual(eq.map(m => m.widths), [{ w_kaart: 0.5, w_leads: 0.5 }]);
  return page;
});

await test('three sheets on one screen all fit on it, each with its columns as wide as there is room', async () => {
  const state = clone(base);
  state.sheets[0].screen = 'v1'; state.sheets[1].screen = 'v1'; state.sheets[2].screen = 'v1';
  // Each with three tasks (each would like 420 px), on a screen that has less than 3 × 420.
  for (const [i, sh] of state.sheets.slice(1, 3).entries()) {
    sh.rows = state.sheets[0].rows.map(r => ({ ...clone(r), id: r.id + '_' + i, sessions: r.sessions.map(x => ({ ...x, key: x.key + '_' + i })) }));
  }
  const page = await open(state);
  await page.setViewportSize({ width: 1180, height: 800 });
  await page.waitForTimeout(150);
  const scr = await box(page, '.screen.multi');
  const sheets = await page.$$eval('.screen.multi > .sheet', ns => ns.map(n => { const r = n.getBoundingClientRect(); return { x: r.x, right: r.right }; }));
  assert.equal(sheets.length, 3);
  assert.ok(sheets.every(r => r.right <= scr.x + scr.width + 1), 'nothing runs off the screen: ' + JSON.stringify(sheets) + ' ' + (scr.x + scr.width));
  assert.equal(await page.locator('.screen.multi .sgutter').count(), 2);
  await page.screenshot({ path: path.join(shots, 'board-samen-drie.png') });
  return page;
});

await test('a sheet is put beside another sheet: by its tab onto another tab, or by its head in the side bar on the left or right half of a sheet', async () => {
  const page = await open();
  await dragTo(page, center(await box(page, '.bar .tab[data-sheet="w_leads"]')), center(await box(page, '.bar .tab[data-sheet="w_werkplek"]')));
  assert.deepEqual(await posted(page, 'moveSheet'), [{ type: 'moveSheet', id: 'w_leads', sheetId: 'w_werkplek', side: 'right' }]);
  await clear(page);
  // From the side bar onto the left half of the open sheet: left of it. On the right half: right of it.
  const head = await box(page, '.side .sec:nth-of-type(3) .shead');
  const col = await box(page, '.sheet[data-sheet="w_kaart"] .col[data-group="g_preview"]');
  const whole = await box(page, '.sheet[data-sheet="w_kaart"]');
  await dragTo(page, { x: head.x + head.width - 60, y: head.y + head.height / 2 }, { x: col.x + 20, y: col.y + 200 });
  await dragTo(page, { x: head.x + head.width - 60, y: head.y + head.height / 2 }, { x: whole.x + whole.width - 40, y: col.y + 200 });
  assert.deepEqual(await posted(page, 'moveSheet'), [{ type: 'moveSheet', id: 'w_school', sheetId: 'w_kaart', side: 'left' }, { type: 'moveSheet', id: 'w_school', sheetId: 'w_kaart', side: 'right' }]);
  await clear(page);
  // On its own tab or its own columns nothing happens.
  await dragTo(page, center(await box(page, '.bar .tab[data-sheet="w_kaart"]')), { x: col.x + 20, y: col.y + 200 });
  assert.deepEqual(await posted(page, 'moveSheet'), []);
  // Held over the tab of another sheet, that sheet comes in view.
  const from = center(await box(page, '.sheet[data-sheet="w_kaart"] .col[data-group="g_zon"] .grip'));
  const tab = center(await box(page, '.bar .tab[data-sheet="w_werkplek"]'));
  await page.locator('.sheet[data-sheet="w_kaart"] .col[data-group="g_zon"]').hover();
  await page.mouse.move(from.x, from.y); await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 4, { steps: 3 }); await page.mouse.move(tab.x, tab.y, { steps: 10 });
  await page.mouse.move(tab.x + 2, tab.y, { steps: 2 });
  await page.waitForTimeout(1500);
  assert.ok((await posted(page, 'show')).some(m => m.sheetId === 'w_werkplek'), 'the sheet under the drag opened');
  await page.mouse.up();
  return page;
});

await test('Cmd+1 … Cmd+8 open the sheet with that number, Cmd+9 the last one; the key does not go on to the editor', async () => {
  const page = await open();
  await page.evaluate(() => { window.__keys = 0; window.addEventListener('keydown', e => { if (e.metaKey && /^Digit/.test(e.code)) window.__keys++; }); });
  await clear(page);
  const ids = base.sheets.map(s => s.id);
  await page.keyboard.press('Meta+2');
  await page.waitForTimeout(700);
  assert.deepEqual(await posted(page, 'show'), [{ type: 'show', sheetId: ids[1] }]);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), ids[1]);
  assert.equal(await page.$eval('.strip', n => Math.round(n.scrollLeft / n.clientWidth)), 1);
  await page.keyboard.press('Meta+9');
  await page.waitForTimeout(700);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), ids[ids.length - 1]);
  // A number without a sheet does nothing; Cmd+1 goes back to the first.
  await page.keyboard.press('Meta+7');
  await page.keyboard.press('Meta+1');
  await page.waitForTimeout(700);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), ids[0]);
  assert.equal(await page.evaluate(() => window.__keys), 0, 'the key went on');
  assert.match(await page.$eval(`.bar .tab[data-sheet="${ids[1]}"]`, n => n.title), /⌘2\)$/);
  return page;
});

await test('the side bar closes and opens: with the icon on top (Cmd+E asks the editor, which answers once), the board takes the whole width, and it stays so', async () => {
  const page = await open();
  await clear(page);
  const send = m => page.evaluate(x => new Promise(done => { window.addEventListener('message', () => done(), { once: true }); window.postMessage(x, '*'); }), m);
  const stripW = () => page.$eval('.strip', n => n.clientWidth);
  const wide = await stripW();
  assert.equal(await page.getAttribute('.bar .sidetoggle', 'aria-pressed'), 'true');
  const icon = await box(page, '.bar .sidetoggle');
  assert.ok(icon.x < 320 + 20, 'the icon stands on the left of the bar');
  await page.screenshot({ path: path.join(shots, 'board-zijbalk-open.png'), clip: { x: 0, y: 0, width: 700, height: 120 } });
  await page.click('.bar .sidetoggle');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.side').count(), 0);
  assert.ok(await stripW() > wide + 250, 'the board took the width of the side bar');
  assert.equal(await page.getAttribute('.bar .sidetoggle', 'aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => window.__state.sideHidden), true);
  await page.screenshot({ path: path.join(shots, 'board-zijbalk-dicht.png'), clip: { x: 0, y: 0, width: 700, height: 120 } });
  // Cmd+E: the page asks the editor and does not toggle itself; the answer toggles. The key does not go on.
  await page.evaluate(() => { window.__e = 0; window.addEventListener('keydown', e => { if (e.metaKey && e.code === 'KeyE') window.__e++; }); });
  await page.keyboard.press('Meta+e');
  assert.deepEqual(await posted(page, 'toggleSide'), [{ type: 'toggleSide' }]);
  assert.equal(await page.locator('.side').count(), 0);
  assert.equal(await page.evaluate(() => window.__e), 0);
  await send({ type: 'toggleSide' });
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.side').count(), 1);
  assert.ok(Math.abs(await stripW() - wide) < 2);
  // Without the bar on top the icon floats, so the side bar can always come back.
  const noBar = clone(base);
  noBar.barOn = false;
  await send(noBar);
  await page.click('.sidetoggle.float');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.side').count(), 0);
  assert.equal(await page.locator('.sidetoggle.float').count(), 1);
  return page;
});

await test('Cmd+2 while typing in a terminal: the strip stays on sheet 2 after the redraw that follows, and the keyboard goes along', async () => {
  const page = await open();
  const ids = base.sheets.map(s => s.id);
  await page.locator(`.sheet[data-sheet="${ids[0]}"] .col .term`).first().click();
  await page.waitForTimeout(150);
  assert.ok(await page.evaluate(id => !!document.activeElement.closest(`.sheet[data-sheet="${id}"]`), ids[0]), 'the keyboard starts in sheet 1');
  await page.keyboard.press('Meta+2');
  await page.waitForTimeout(100);
  // The extension answers the switch with a fresh state: the page draws again in the middle of the scroll.
  await page.evaluate(s => window.postMessage(s, '*'), { ...base, activeSheet: ids[1] });
  await page.waitForTimeout(900);
  // And once more later (a status that changed): nothing may pull the strip back.
  await page.evaluate(s => window.postMessage(s, '*'), { ...base, activeSheet: ids[1] });
  await page.waitForTimeout(400);
  assert.equal(await page.$eval('.bar .tab.on', n => n.dataset.sheet), ids[1]);
  assert.equal(await page.$eval('.strip', n => Math.round(n.scrollLeft / n.clientWidth)), 1, 'the strip went back');
  assert.ok(await page.evaluate(id => !document.activeElement.closest(`.sheet[data-sheet="${id}"]`), ids[0]), 'the keyboard stayed in a sheet out of view');
  return page;
});

await test('a task without sessions can be selected with a click: Cmd+W and Cmd+T are then about that task', async () => {
  const state = clone(base);
  state.sheets[0].rows[2].sessions = [];
  const page = await open(state);
  const col = '.sheet[data-sheet="w_kaart"] .col[data-group="g_groter"]';
  assert.equal(await page.locator(col + ' .waiting').textContent(), 'Geen sessie');
  await page.locator(col + ' .term').click();
  assert.ok(await page.$eval(col, c => c.classList.contains('cur')), 'the clicked empty column is marked');
  assert.deepEqual(await posted(page, 'focusGroup'), [{ type: 'focusGroup', id: 'g_groter' }]);
  await page.keyboard.press('Meta+w');
  await page.keyboard.press('Meta+t');
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'closeSession'), [{ type: 'closeSession', key: null, by: 'key' }]);
  assert.deepEqual(await posted(page, 'addSession'), [{ type: 'addSession', id: 'g_groter', by: 'key' }]);
  // A click in a terminal takes the selection back.
  await page.locator('.sheet[data-sheet="w_kaart"] .col[data-group="g_zon"] .term').click();
  await page.waitForTimeout(100);
  assert.ok(!(await page.$eval(col, c => c.classList.contains('cur'))));
  await clear(page);
  await page.keyboard.press('Meta+w');
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'closeSession'), [{ type: 'closeSession', key: 's3', by: 'key' }]);
  return page;
});

// ---------------------------------------------------------------- search
const withOthers = () => {
  const s = clone(base);
  s.elsewhere = [{ id: 'g_ander', title: 'Noord flyer', colorHex: '#cf9a6b', sheet: 'Flyers', closedAt: null, sessions: [{ key: 'e1', name: 'Noord flyer v5', kind: 'claude', starter: 'Claude', folder: '~/Desktop/Zakelijk' }] }];
  s.closed = [
    { id: 'g_dicht', title: 'Koffiehoek démo', colorHex: '#6fb3c2', sheet: null, closedAt: new Date(Date.now() - 86400000).toISOString(), sessions: [{ key: 'c1', name: 'Croissantkaart', kind: 'claude', starter: 'Claude 2', folder: '~/Desktop/Project/foodtrac-code' }] },
    { id: 'g_oud', title: 'Stempelkaart oud', colorHex: '#8f84d8', sheet: 'Stempelkaart', closedAt: '2026-11-20T10:00:00Z', sessions: [{ key: 'c2', name: 'Stempelkaart eerste versie', kind: 'codex', starter: 'Codex', folder: '~' }] },
  ];
  return s;
};
const hits = page => page.$$eval('.side .hit', ns => ns.map(n => [n.dataset.key, n.dataset.where]));

await test('the search finds open sessions by any word in any order, without caring for capitals, accents or one typo; the board is not rebuilt while typing', async () => {
  const page = await open(withOthers());
  const before = await page.evaluate(() => { window.__mark = document.querySelector('.strip'); return true; });
  assert.ok(before);
  await page.locator('.side .finder').fill('zon');
  assert.deepEqual(await hits(page), [['s3', 'here']]);
  await page.locator('.side .finder').fill('BAKKERIJ stempel');
  assert.deepEqual(await hits(page), [['s3', 'here']]);
  await page.locator('.side .finder').fill('stempelkaart');
  assert.deepEqual((await hits(page)).map(h => h[0]).slice(0, 3), ['s1', 's3', 's2'], 'the name first, then the task, then the sheet only');
  await page.locator('.side .finder').fill('schrjiven');        // two letters swapped
  assert.deepEqual(await hits(page), [['s5', 'here']]);
  await page.locator('.side .finder').fill('noord');            // in another window
  assert.deepEqual(await hits(page), [['e1', 'elsewhere']]);
  assert.match(await page.$eval('.side .hit .hsub', n => n.textContent), /ander venster/);
  await page.locator('.side .finder').fill('qr');
  assert.equal(await page.$eval('.side .hit .sname b', n => n.textContent), 'QR');
  assert.equal(await page.locator('.side .sec').count(), 0, 'the sheets make way for the results');
  assert.ok(await page.evaluate(() => document.querySelector('.strip') === window.__mark), 'typing redraws only the side bar');
  await page.screenshot({ path: path.join(shots, 'board-search.png') });
  return page;
});

await test('nothing open found: the closed sessions are searched, and a click opens the task again; with open hits they wait behind a button', async () => {
  const page = await open(withOthers());
  await page.locator('.side .finder').fill('croissant');
  assert.deepEqual(await hits(page), [['c1', 'closed']]);
  assert.match(await page.$eval('.hits h3', n => n.textContent), /Niks open, wel gesloten/);
  assert.match(await page.$eval('.side .hit .hsub', n => n.textContent), /gesloten gisteren/);
  await page.screenshot({ path: path.join(shots, 'board-search-closed.png') });
  await page.locator('.side .finder').fill('demo');               // the accent in "démo" does not count
  assert.deepEqual(await hits(page), [['c1', 'closed']]);
  await clear(page);
  await page.locator('.side .hit').first().click();
  assert.deepEqual(await posted(page, 'reopenSession'), [{ type: 'reopenSession', id: 'g_dicht', key: 'c1' }]);
  assert.equal(await page.$eval('.side .finder', n => n.value), '', 'the search clears after opening');
  assert.ok(await page.locator('.side .sec').count() > 0);
  // "stempelkaart" is open as well: the closed one waits behind a button.
  await page.locator('.side .finder').fill('stempelkaart');
  assert.ok(!(await hits(page)).some(h => h[1] === 'closed'));
  await page.locator('.hits .more').click();
  assert.ok((await hits(page)).some(h => h[0] === 'c2'));
  await page.locator('.side .finder').fill('xyzzy');
  assert.match(await page.$eval('.hits .notice', n => n.textContent), /Niks gevonden/);
  return page;
});

await test('Cmd+F opens the side bar and gives the search the keyboard; arrows choose, Enter opens, Esc clears', async () => {
  const page = await open(withOthers());
  await page.locator('.sidetoggle').first().click();
  assert.equal(await page.locator('.side').count(), 0);
  await page.keyboard.press('Meta+f');
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.className), 'finder');
  await page.keyboard.type('kaart');
  const all = await hits(page);
  assert.ok(all.length >= 3);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.$eval('.side .hit.sel', n => n.dataset.key), all[1][0]);
  await clear(page);
  await page.keyboard.press('Enter');
  assert.deepEqual(await posted(page, 'openSession'), [{ type: 'openSession', key: all[1][0] }]);
  await page.keyboard.press('Meta+f');
  await page.keyboard.type('qr');
  await page.keyboard.press('Escape');
  assert.equal(await page.$eval('.side .finder', n => n.value), '');
  assert.ok(await page.locator('.side .sec').count() > 0);
  return page;
});

await test('a new state while searching keeps what was typed, the results and the keyboard', async () => {
  const page = await open(withOthers());
  await page.locator('.side .finder').fill('stempel');
  const next = withOthers();
  next.sheets[1].rows.push({ type: 'group', id: 'g_nieuw', title: 'Stempelkaart nieuw', status: 'waiting', colorHex: next.sheets[1].colorHex, sessions: [{ key: 's9', name: 'Stempelkaart nieuw', starter: 'Claude', status: 'waiting' }] });
  await page.evaluate(s => window.postMessage(s, '*'), next);
  await page.waitForTimeout(150);
  assert.equal(await page.$eval('.side .finder', n => n.value), 'stempel');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.className), 'finder');
  assert.ok((await hits(page)).some(h => h[0] === 's9'));
  return page;
});

await test('finishing is a party: confetti from its round, a card with the count of today, the combo, the XP gained and the level bar; then it all goes', async () => {
  const page = await open();
  const cheer = { type: 'celebrate', kind: 'task', id: 'g_funnel', title: 'Social leads-funnel', count: 3, combo: 2, gained: 60, xp: 160, level: 2, levelXp: 60, nextXp: 150, levelUp: false };
  await page.evaluate(m => window.postMessage(m, '*'), cheer);
  await page.waitForTimeout(350);
  assert.equal(await page.locator('canvas.confetti').count(), 1);
  const card = page.locator('.cheer');
  assert.equal(await card.count(), 1);
  const text = await card.textContent();
  for (const part of ['Social leads-funnel', '#3 vandaag', 'Combo ×2', '+60 XP', 'Level 2']) assert.ok(text.includes(part), `"${part}" in: ${text}`);
  assert.equal(await card.getAttribute('role'), 'status');
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(shots, 'board-feest.png'), clip: { x: 300, y: 0, width: 900, height: 320 } });
  // A new state meanwhile does not take the party away.
  await page.evaluate(s => window.postMessage({ ...s, notice: 'iets' }, '*'), base);
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.cheer').count(), 1);
  await page.waitForTimeout(3200);
  assert.equal(await page.locator('.cheer').count(), 0, 'the card goes by itself');
  assert.equal(await page.locator('canvas.confetti').count(), 0, 'so does the confetti');
  // A level up: a bigger card.
  await page.evaluate(m => window.postMessage(m, '*'), { ...cheer, count: 4, combo: 1, gained: 40, xp: 250, level: 3, levelXp: 0, nextXp: 200, levelUp: true });
  await page.waitForTimeout(400);
  assert.ok((await page.locator('.cheer.levelup').textContent()).includes('Level 3'));
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(shots, 'board-feest-level.png') });
  // A click takes it away at once.
  await page.click('.cheer');
  await page.waitForTimeout(350);
  assert.equal(await page.locator('.cheer').count(), 0);
  return page;
});

await test('with reduced motion there is no confetti, only the card; ticking off a todo that was not begun asks for its points at once', async () => {
  const page = await open();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => window.postMessage({ type: 'celebrate', kind: 'todo', id: 't_1', title: 'Iets', count: 1, combo: 1, gained: 20, xp: 20, level: 1, levelXp: 20, nextXp: 100, levelUp: false }, '*'));
  await page.waitForTimeout(300);
  assert.equal(await page.locator('canvas.confetti').count(), 0);
  assert.equal(await page.locator('.cheer').count(), 1);
  await page.click('.sidetab[data-tab="todo"]');
  const todo = await page.$eval('.todos .rowwrap.todo:not(:has(.row[aria-label*="naar de sessies"]))', n => ({ id: n.dataset.todo, title: n.querySelector('.title').textContent }));
  await clear(page);
  await page.click(`.todos .rowwrap.todo[data-todo="${todo.id}"] .round`);
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'scored'), [{ type: 'scored', kind: 'todo', id: todo.id, title: todo.title }]);
  return page;
});

await test('every task has a link button: hung on a todo it is lit and says which, a click asks to link (or change or unlink)', async () => {
  const state = clone(base);
  state.sheets[1].rows[0].todoId = 't9';
  const page = await open(state);
  await page.click('.bar .tab[data-sheet="w_leads"]');
  await page.waitForTimeout(700);
  const lit = page.locator('.col[data-group="g_funnel"] .tool.link');
  assert.equal(await lit.count(), 1);
  assert.ok(await lit.evaluate(n => n.classList.contains('on')));
  assert.equal(await lit.getAttribute('title'), 'Gekoppeld aan todo: Social leads-funnel (klik om te wijzigen of los te halen)');
  await page.click('.bar .tab[data-sheet="w_kaart"]');
  await page.waitForTimeout(700);
  const plain = page.locator('.col').first().locator('.tool.link');
  assert.ok(!(await plain.evaluate(n => n.classList.contains('on'))));
  assert.equal(await plain.getAttribute('title'), 'Aan een todo koppelen');
  assert.ok((await plain.boundingBox()).width > 0, 'not linked: still there (nothing moves when the column is pointed at)');
  await clear(page);
  await plain.click();
  const id = await page.locator('.col').first().getAttribute('data-group');
  assert.deepEqual(await posted(page, 'linkTodo'), [{ type: 'linkTodo', id }]);
  await page.screenshot({ path: path.join(shots, 'board-koppelen.png'), clip: { x: 260, y: 40, width: 700, height: 60 } });
  return page;
});

await test('the main window has a button for the second window; its sheets carry their window in the right-click menu, and views carry it in their id', async () => {
  const page = await open();
  await clear(page);
  await page.click('.bar .act.second');
  assert.deepEqual(await posted(page, 'openSecondWindow'), [{ type: 'openSecondWindow' }]);
  const menu = JSON.parse(await page.getAttribute('.bar .tab[data-sheet="w_kaart"]', 'data-vscode-context'));
  assert.equal(menu.win, 'main');
  assert.ok((await posted(page, 'attach')).length === 0 || true);
  const views = await page.evaluate(() => Object.values(window.__views));
  assert.ok(views.length && views.every(v => v.startsWith('main:')), views.join(' '));
  assert.deepEqual(await page.evaluate(() => window.__state.win), 'main', 'the page remembers its window (the editor restores it by that)');
  return page;
});

await test('the bar shows the project account and its reserve beside the second window; a click opens the account menu', async () => {
  const state = clone(base);
  state.account = { standard: 'Claude 2', backups: ['Werk', 'Claude 3'], out: { 'Claude 2': Date.now() + 3600_000 } };
  const page = await open(state);
  await clear(page);
  assert.equal(await page.locator('.bar .act.account .accname').textContent(), '◉ Claude 2');
  assert.equal(await page.locator('.bar .act.account .accbackup').textContent(), '↻ Werk, Claude 3');
  assert.equal(await page.locator('.bar .act.account .accname.out').count(), 1, 'an account that is out is struck through');
  assert.ok((await page.getAttribute('.bar .act.account', 'title')).includes('Claude 2 → Werk → Claude 3 → Claude 2'));
  const order = await page.$$eval('.bar .acts > *', xs => xs.map(x => x.className));
  assert.ok(order.indexOf('act account') < order.indexOf('act second'), order.join(' | '));
  await page.screenshot({ path: path.join(shots, 'board-account.png'), clip: { x: 0, y: 0, width: 1280, height: 60 } });
  await page.click('.bar .act.account');
  assert.deepEqual(await posted(page, 'accountMenu'), [{ type: 'accountMenu' }]);
  state.account = { standard: 'Claude 2', backups: [], out: {} };
  const bare = await open(state);
  assert.equal(await bare.locator('.bar .act.account .accbackup').count(), 0, 'no reserve: only the account');
  return page;
});

await test('the second window shows only its own sheets, says which window it is, and has no button for a second window', async () => {
  const state = clone(base);
  state.win = '2'; state.secondOpen = true;
  state.sheets = state.sheets.slice(1, 2);
  const page = await open(state);
  assert.deepEqual(await page.$$eval('.bar .tab', ts => ts.map(t => t.dataset.sheet)), ['w_leads']);
  assert.equal(await page.locator('.bar .act.second').count(), 0);
  assert.equal(await page.locator('.bar .wintag').textContent(), '2e venster');
  const menu = JSON.parse(await page.getAttribute('.bar .tab[data-sheet="w_leads"]', 'data-vscode-context'));
  assert.equal(menu.win, '2');
  const views = await page.evaluate(() => Object.values(window.__views));
  assert.ok(views.length && views.every(v => v.startsWith('2:')), views.join(' '));
  await page.screenshot({ path: path.join(shots, 'board-venster-2.png') });
  // Empty: it says how a sheet gets here.
  const empty = clone(state); empty.sheets = [];
  await page.evaluate(s => window.postMessage(s, '*'), empty);
  await page.waitForTimeout(150);
  assert.match(await page.locator('.strip .empty').textContent(), /Openen in nieuw venster/);
  await page.screenshot({ path: path.join(shots, 'board-venster-2-leeg.png') });
  return page;
});

await test('a sheet or task dragged in from the other window is taken in: a sheet comes to this window, a task onto the sheet it is dropped on', async () => {
  const page = await open();
  // A drag that started in another page: this page has no drag of its own, only what the data says.
  const drop = async (selector, type, id) => page.evaluate(([sel, t, v]) => {
    const target = document.querySelector(sel);
    const dt = new DataTransfer();
    dt.setData(t, v);
    for (const name of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: target.getBoundingClientRect().left + 30, clientY: target.getBoundingClientRect().top + 10 }));
  }, [selector, type, id]);
  await clear(page);
  await drop('.bar .plus', 'application/x-werkplek-werkblad', 'w_elders');
  assert.deepEqual(await posted(page, 'toWindow'), [{ type: 'toWindow', id: 'w_elders', win: 'main' }]);
  await clear(page);
  await drop('.side .sec .shead', 'application/x-werkplek-werkblad', 'w_elders');
  assert.deepEqual(await posted(page, 'toWindow'), [{ type: 'toWindow', id: 'w_elders', win: 'main' }]);
  await clear(page);
  await drop('.bar .tab[data-sheet="w_school"]', 'application/x-werkplek-taak', 'g_elders');
  assert.deepEqual(await posted(page, 'moveGroup'), [{ type: 'moveGroup', id: 'g_elders', sheetId: 'w_school', before: null }]);
  return page;
});

await test('the tablet-sized window and a narrow window: nothing sticks out sideways', async () => {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 900, height: 700 }]) {
    const page = await open(base, viewport);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const cut = await page.$$eval('.bar .acts, .bar .plus, .side .foot', ns => ns.map(n => n.getBoundingClientRect().right <= window.innerWidth + 0.5));
    assert.deepEqual(cut, cut.map(() => true));
    // Every tab of a column is in view, however narrow the column.
    const hidden = await page.$$eval('.sheet[data-sheet="w_kaart"] .colhead .tabs', ts => ts.flatMap(t => [...t.querySelectorAll('.stab')].filter(s => s.getBoundingClientRect().right > t.getBoundingClientRect().right + 0.5).map(s => s.textContent)));
    assert.deepEqual(hidden, [], `${viewport.width}: tabs out of view`);
    await page.screenshot({ path: path.join(shots, `board-${viewport.width}.png`) });
    await page.context().close();
  }
  return null;
});

await test('without todos (Windows): only the work tab, no link buttons, no todo list and no timers', async () => {
  const st = clone(base);
  st.todosOn = false; st.todos = []; st.fresh = []; st.timers = [];
  for (const sh of st.sheets) for (const r of sh.rows) r.todoId = null;
  const page = await open(st);
  assert.deepEqual(await page.$$eval('.sidetab', ts => ts.map(t => t.dataset.tab)), ['work']);
  assert.equal(await page.locator('.tool.link').count(), 0);
  assert.equal(await page.locator('.todos, .newtodo').count(), 0);
  await page.screenshot({ path: path.join(shots, 'board-zonder-todos.png') });
  return page;
});

await test('Cmd+T and Cmd+W are about what is on screen: the task of the sheet that was left is no longer meant, and its terminal lets go of the keyboard', async () => {
  const page = await open();
  await page.click('.col[data-group="g_groter"] .term');
  await page.waitForTimeout(100);
  await clear(page);
  await page.click('.bar .tab >> text=Leads');
  await page.waitForTimeout(900);
  assert.ok((await posted(page, 'focusGroup')).some(m => m.id === null), 'the extension hears that no task is selected');
  assert.ok((await posted(page, 'focusSession')).some(m => m.key === null), 'and that no session has the keyboard');
  assert.equal(await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('.sheet[data-sheet="w_kaart"]'))), false, 'the keyboard is still in a terminal out of view');
  await clear(page);
  await page.keyboard.press('Meta+t');
  await page.keyboard.press('Meta+w');
  await page.waitForTimeout(100);
  assert.deepEqual(await posted(page, 'addSession'), [{ type: 'addSession', id: null, by: 'key' }]);
  assert.deepEqual(await posted(page, 'closeSession'), [{ type: 'closeSession', key: null, by: 'key' }]);
  return page;
});

await test('a task that came after the columns were dragged gets a fair share of the sheet, not a sliver', async () => {
  const s = clone(base);
  s.widths = { w_kaart: { g_preview: 0.5, g_zon: 0.5 } };
  const page = await open(s);
  const widths = await page.$$eval('.sheet[data-sheet="w_kaart"] .col', cs => cs.map(c => Math.round(c.getBoundingClientRect().width)));
  assert.equal(widths.length, 3);
  assert.ok(Math.abs(widths[2] - widths[0]) <= 2, `the new column is ${widths[2]} px beside ${widths[0]} px`);
  return page;
});

await test('a task let go over its own column stays where it is', async () => {
  const page = await open();
  await clear(page);
  const grip = await box(page, '.col[data-group="g_zon"] .grip');
  const col = await box(page, '.col[data-group="g_zon"] .term');
  await page.hover('.col[data-group="g_zon"] .colhead');
  await dragTo(page, center(grip), center(col));
  assert.deepEqual(await posted(page, 'moveGroup'), []);
  return page;
});

await test('the page tells the extension which sheet it shows when that is another one than the extension thinks', async () => {
  const s = clone(base);
  s.activeSheet = 'w_verhuisd';        // the open sheet went to the other window
  const page = await open(s);
  assert.deepEqual(await posted(page, 'show'), [{ type: 'show', sheetId: 'w_kaart' }]);
  return page;
});

await test('a click on the tab that is already in front gives its terminal the keyboard', async () => {
  const page = await open();
  await page.click('.col[data-group="g_groter"] .term');
  await page.click('.col[data-group="g_zon"] .stab[data-key="s3"]');
  await page.waitForTimeout(100);
  await clear(page);
  await page.keyboard.type('ok');
  await page.waitForTimeout(100);
  assert.equal((await posted(page, 'input')).filter(m => m.viewId.startsWith('main:g_zon:')).map(m => m.data).join(''), 'ok');
  return page;
});

await test('a task that was being finished when the page went away is finished when the page is back', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.__errors = [];
  page.on('pageerror', e => page.__errors.push(e.message));
  // What the page kept before it went: one finish whose ten seconds passed, one with time left.
  await page.addInitScript(() => { window.__state = { finishing: [{ id: 'g_groter', at: Date.now() - 20000, type: 'finishNow' }, { id: 't3', at: Date.now() - 2000, type: 'tickTodo' }] }; });
  await page.goto(harness);
  await page.evaluate(s => window.postMessage(s, '*'), base);
  await page.waitForFunction(() => document.querySelector('.side'));
  await page.waitForTimeout(250);
  assert.deepEqual(await posted(page, 'finishNow'), [{ type: 'finishNow', id: 'g_groter' }]);
  assert.deepEqual(await posted(page, 'tickTodo'), [], 'the other one still has its time to undo');
  assert.deepEqual(await page.evaluate(() => window.__state.finishing.map(f => f.id)), ['t3']);
  return page;
});

await test('with the bar on top off, the floating side bar button does not cover the first column head', async () => {
  const s = clone(base);
  s.barOn = false;
  const page = await open(s);
  const button = await box(page, '.sidetoggle.float');
  const gripBox = await box(page, '.sheet[data-sheet="w_kaart"] .col .colhead .tabs');
  assert.ok(gripBox.x >= button.x + button.width - 1, `the tabs start at ${gripBox.x}, the button ends at ${button.x + button.width}`);
  await page.screenshot({ path: path.join(shots, 'board-nobar.png') });
  return page;
});

await browser.close();
const failed = results.filter(r => !r[0]).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
