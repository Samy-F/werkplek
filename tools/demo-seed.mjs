// Fills a demo data dir with the sheets of sketch v8 (fake agents, no real task or session).
// Usage: node tools/demo-seed.mjs <data dir> <folder the sessions run in>
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Store } = require('../out/src/core/store.js');
const { PALETTE } = require('../out/src/core/model.js');

const [dir, folder] = process.argv.slice(2);
const store = new Store(dir);
const at = minutes => new Date(Date.UTC(2026, 10, 24, 8, minutes)).toISOString();
const sheet = (id, nr, name, pos) => ({ id, name, color: { nr, hex: PALETTE[nr - 1] }, folder, pos, createdAt: at(pos) });
const session = (key, name, kind = 'claude') => ({ key, starter: kind === 'shell' ? 'Shell' : 'Nep-agent', kind, cwd: folder, name, agentId: null, stopped: false, autoName: null });
const group = (id, sheetId, pos, name, todoId, minutes, sessions, extra = {}) => {
  const s = store.sheet(sheetId);
  return {
    id, todoId, name, color: { ...s.color }, folder, doneMarked: false, tickedOffAt: null, closed: false,
    createdAt: at(minutes), closedAt: null, sheetId, pos, autoName: null, sessions, ...extra,
  };
};
for (const s of [sheet('w_marketing', 1, 'Marketing', 0), sheet('w_admin', 3, 'Administratie', 1), sheet('w_balie', 4, 'Balie', 2)]) store.createSheet(s);
for (const g of [
  group('g_flyer', 'w_marketing', 0, 'Flyer IJssalon afronden', 't1', 0, [session('s_flyer1', 'flyer v9'), session('s_flyer2', 'QR-check')]),
  group('g_pizzeria', 'w_marketing', 1, 'Pizzeria webwinkel testen', 't2', 10, [session('s_pizzeria', 'inlogvenster')]),
  group('g_railway', 'w_admin', 0, 'Railway-rekening uitzoeken', null, 20, [session('s_railway', 'kosten per dienst')]),
  group('g_ritten', 'w_admin', 1, 'Rittenregistratie bijwerken', 't5', 40, [session('s_ritten', 'Nep-agent')]),
  group('g_balie', 'w_balie', 0, 'Balie release', 't9', 30, [session('s_balie', 'store-teksten')]),
]) store.createGroup(g);
store.setActiveSheet(folder, 'w_marketing');
console.log(`demo: ${store.sheets().length} werkbladen, ${store.groups().length} taken in ${dir}`);
