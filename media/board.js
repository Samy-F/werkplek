// Werkplek: het hele werkvlak op één pagina. Tekent wat de extensie stuurt en meldt klikken en slepen
// terug; de regels (wat slepen met de gegevens doet) staan in de extensie. De terminals zijn xterm.js
// (zoals de editor het zelf meelevert); elke terminal is een venster op een tmux-sessie.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
  /** Cmd on a Mac; Ctrl (with Shift when `shift`) on Windows. */
  const mod = (e, shift) => IS_MAC ? (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) : (e.ctrlKey && !e.metaKey && !e.altKey && e.shiftKey === !!shift);
  const KEY = (k, shift) => IS_MAC ? '\u2318' + k : 'Ctrl+' + (shift ? 'Shift+' : '') + k;
  const T = { session: 'application/x-werkplek-sessie', group: 'application/x-werkplek-taak', todo: 'application/x-werkplek-todo', sheet: 'application/x-werkplek-werkblad' };
  const STATUS_ICON = { waiting: 'wait', running: 'run', idle: 'idle', new: 'new', done: 'done' };
  const STATUS_TEXT = { waiting: 'wacht op jou', running: 'draait', idle: 'geen agent', new: 'nog niet begonnen', done: 'klaar' };
  const SESSION_ICON = { waiting: 'wait', running: 'run', sleeping: 'sleep', stopped: 'stopped', none: 'idle' };
  const SESSION_TEXT = { waiting: 'wacht op jou', running: 'draait', sleeping: 'slaapt (Enter maakt hem wakker)', stopped: 'gestopt', none: 'shell' };

  let state = null;            // what the extension last sent
  let drag = null;             // { kind, id, key, title } while something is dragged: nothing redraws under a drag
  let pending = false;         // a state arrived during a drag
  let visible = null;          // id of the sheet in view
  let wantFocus = null;        // session that should get the keyboard as soon as its terminal is there
  let scrolling = false;       // the strip is moving because we asked it to
  const saved = vscode.getState() || {};
  const front = new Map(Object.entries(saved.front || {}));    // groupId -> key of the tab in front (also from the extension)
  const cols = new Map();      // groupId -> column record (survives redraws: its terminal lives in it)
  const byView = new Map();    // viewId -> column record: every attach gets a fresh id, so late output of an old view is dropped
  let viewSeq = 0;
  let pendingReveal = null;    // a reveal that came before the first state
  let selected = null;         // id of the task that was last clicked or typed in: Cmd+T and Cmd+W are about this one
  let sizing = false;          // a divider is being dragged: a redraw would replace it under the pointer, so it waits
  const UNDO_MS = 10000;
  const finishing = new Map(); // task or todo id -> { at, timer, type }: its round was pressed; it is done once the time to undo is over
  let sideTab = saved.sideTab === 'todo' ? 'todo' : 'work';   // the tab of the side bar in front: the work (sheets) or the todos of today
  let sideHidden = saved.sideHidden === true;   // the side bar is closed (Cmd+E or the icon on top)
  let newTodo = null;          // the field for a new todo: one node for good, so a redraw never eats what is being typed
  let finder = null;           // the search field on top of the side bar: one node for good, like the field for a new todo
  let hitAt = 0;               // the result that Enter opens (arrows move it)
  let alsoClosed = false;      // the closed sessions are shown under the open ones that were found

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;    // names from Todoist or a conversation are never markup
    return node;
  };
  const btn = (cls, text, label, onClick) => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (label) { b.setAttribute('aria-label', label); b.title = label; }
    if (onClick) b.addEventListener('click', onClick);
    return b;
  };
  const icon = (kind, color) => { const i = el('i', 'ic ' + kind); if (color) i.style.color = color; return i; };
  /** Marks a status sign with what it shows (g = task, s = session, w = sheet), so a status change is patched in place. */
  const tag = (node, kind, id) => { node.dataset[kind] = id; return node; };
  const you = on => { const i = el('i', 'you'); i.hidden = !on; return i; };
  const post = m => vscode.postMessage(m);
  const keep = () => vscode.setState({ ...(vscode.getState() || {}), front: Object.fromEntries(front) });
  /** What is being finished is kept with the page: a reload (or the editor closing) within the ten seconds must not lose it. */
  const keepFinishing = () => vscode.setState({ ...(vscode.getState() || {}), finishing: [...finishing].map(([id, w]) => ({ id, at: w.at, type: w.type })) });
  /** After the time to undo, `type` is sent: finishNow for a task, tickTodo for a todo that was not begun. */
  function armFinish(id, type, at) {
    const timer = setTimeout(() => { finishing.delete(id); keepFinishing(); post({ type, id }); draw(); }, Math.max(0, UNDO_MS - (Date.now() - at)));
    finishing.set(id, { at, timer, type });
    keepFinishing();
  }
  const stopFinish = id => { const wait = finishing.get(id); if (!wait) return; clearTimeout(wait.timer); finishing.delete(id); keepFinishing(); };
  /** Which window this page is: the main one, or the second one (a loose window with the same board). */
  const WIN = () => (state && state.win === '2' ? '2' : 'main');
  const ctx = obj => JSON.stringify({ ...obj, win: WIN(), preventDefaultContextMenuItems: true });

  // ---------------------------------------------------------------- lookups
  const sheetOf = id => state.sheets.find(s => s.id === id) || null;
  /** The screens of the strip: sheets that were put together share one (side by side, each in its own colour), every other sheet has its own. */
  const screens = () => { const out = []; for (const s of state.sheets) { const last = out[out.length - 1]; if (s.screen && last && last[0].screen === s.screen) last.push(s); else out.push([s]); } return out; };
  const screenIndex = id => screens().findIndex(sc => sc.some(s => s.id === id));
  const together = id => screens().find(sc => sc.some(s => s.id === id)) || [];
  /** On the screen in view (the open sheet itself, or one that stands beside it). */
  const inView = id => together(visible).some(s => s.id === id);
  const joined = id => together(id).length > 1;
  const rowOf = id => { for (const s of state.sheets) { const r = s.rows.find(x => x.id === id); if (r) return { sheet: s, row: r }; } return null; };
  const sessionOf = key => { for (const s of state.sheets) for (const r of s.rows) { const x = r.sessions.find(y => y.key === key); if (x) return { sheet: s, row: r, session: x }; } return null; };
  const frontOf = row => {
    const k = front.get(row.id);
    if (k && row.sessions.some(s => s.key === k)) return k;
    const fromExt = state.front && state.front[row.id];
    if (fromExt && row.sessions.some(s => s.key === fromExt)) return fromExt;
    return row.sessions[0] ? row.sessions[0].key : null;
  };
  /**
   * What a tab shows: the session's own name. One without a name yet carries the title of its task, unless
   * another session of that task already shows that title (the task is called after its first session).
   */
  const tabName = (row, s) => {
    if (s.name !== 'Nieuwe sessie') return s.name;
    const taken = row.sessions.some(o => o.key !== s.key && o.name === row.title) || row.sessions.find(o => o.name === 'Nieuwe sessie').key !== s.key;
    return taken ? 'Nieuwe sessie' : row.title;
  };
  /** The Claude account a session runs on, or '' (not Claude, or its name already says it). */
  const acctOf = (row, s) => (s.kind === 'claude' && s.starter && s.starter !== tabName(row, s) ? s.starter : '');
  /** A session's name with, super small below it, the account it runs on. */
  const nameBox = (row, s) => {
    const box = el('span', 'sname');
    const acct = acctOf(row, s);
    if (!acct) { box.textContent = tabName(row, s); return box; }
    box.classList.add('two');
    box.append(el('span', 'nm', tabName(row, s)), el('small', 'acct', acct));
    return box;
  };
  /** The column that is marked: the one with the keyboard, or an empty one that was clicked. */
  const isCur = row => row.sessions.some(s => s.key === state.activeKey) || (!row.sessions.length && row.id === selected);
  const markCur = () => { for (const n of app.querySelectorAll('.col')) { const f = rowOf(n.dataset.group); n.classList.toggle('cur', !!f && isCur(f.row)); } };
  function select(groupId) {
    if (selected !== groupId) { selected = groupId; post({ type: 'focusGroup', id: groupId }); }
    // A click in the sheet beside the open one: that one is the open sheet now (new sessions go there).
    // (also a click back in the task that was selected before: its sheet is the open one again)
    const found = state ? rowOf(groupId) : null;
    if (found && found.sheet.id !== visible && inView(found.sheet.id)) setVisible(found.sheet.id);
    if (state) markCur();
  }

  // ---------------------------------------------------------------- dragging
  /** A divider that is dragged holds the pointer: a redraw waits until it is let go (also when the pointer is lost). */
  function holdSizing(node) {
    sizing = true;
    const done = () => { if (!sizing) return; sizing = false; if (pending && !drag) { pending = false; draw(); } };
    node.addEventListener('pointerup', () => setTimeout(done, 0), { once: true });
    node.addEventListener('lostpointercapture', () => setTimeout(done, 0), { once: true });
    node.addEventListener('pointercancel', () => setTimeout(done, 0), { once: true });
  }
  function startDrag(event, what, node) {
    drag = what;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(T[what.kind], what.id || what.key);
    event.dataTransfer.setData('text/plain', what.title || '');
    if (node) node.classList.add('lifted');
  }
  /** A drag that started in the other window: this page only knows what its data says (the id comes with the drop). */
  function foreign(event) {
    const types = event.dataTransfer ? [...event.dataTransfer.types] : [];
    for (const [kind, type] of Object.entries(T)) if (types.includes(type)) return { kind, id: null, key: null, title: '', foreign: true, type };
    return null;
  }
  document.addEventListener('dragenter', e => { if (!drag) { const f = foreign(e); if (f) drag = f; } }, true);
  document.addEventListener('dragleave', e => { if (drag && drag.foreign && !e.relatedTarget) endDrag(); });
  function endDrag() {
    drag = null;
    for (const n of app.querySelectorAll('.lifted, .drop, .mark, .markl, .markr, .dropend')) n.classList.remove('lifted', 'drop', 'mark', 'markl', 'markr', 'dropend');
    for (const n of app.querySelectorAll('.dropmark')) n.remove();
    if (pending) { pending = false; draw(); }
  }
  document.addEventListener('dragend', endDrag);
  document.addEventListener('drop', () => setTimeout(endDrag, 0));

  /** A place where something can be dropped. `accepts(drag)` says whether this drag fits; `over` marks; `drop` acts. */
  function dropZone(node, o) {
    node.addEventListener('dragover', event => {
      if (!drag || !o.accepts(drag)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (o.over) o.over(event); else node.classList.add('drop');
    });
    node.addEventListener('dragleave', event => {
      if (node.contains(event.relatedTarget)) return;
      node.classList.remove('drop');
      if (o.leave) o.leave();
    });
    node.addEventListener('drop', event => {
      if (!drag || !o.accepts(drag)) return;
      event.preventDefault();
      event.stopPropagation();
      const d = drag;
      if (d.foreign) { const v = event.dataTransfer.getData(d.type); if (!v) { endDrag(); return; } if (d.kind === 'session') d.key = v; else d.id = v; }
      node.classList.remove('drop');
      if (o.leave) o.leave();
      o.drop(d, event);
      endDrag();
    });
  }

  /** What dropping `d` on a sheet means, before task `before` (null = at the end). */
  function dropOnSheet(d, sheetId, before, side) {
    // A sheet from the other window: it comes to this window (wherever it is dropped).
    if (d.foreign && d.kind === 'sheet') { post({ type: 'toWindow', id: d.id, win: WIN() }); return; }
    // A whole sheet dropped on another sheet: the two share a screen, side by side, each still a sheet of its own.
    // On "+" (no sheet) a sheet that shares a screen gets its own again. On itself nothing happens.
    if (d.kind === 'sheet') {
      if (!sheetId) { if (joined(d.id)) post({ type: 'splitSheet', id: d.id }); }
      else if (sheetId !== d.id) post({ type: 'moveSheet', id: d.id, sheetId, side: side === 'left' ? 'left' : 'right' });
      return;
    }
    if (d.kind === 'group') post({ type: 'moveGroup', id: d.id, sheetId, before });
    else if (d.kind === 'session') post({ type: 'splitSession', key: d.key, sheetId, before });
    else if (d.kind === 'todo') post({ type: 'startTask', id: d.id, sheetId, before });
  }

  // ---------------------------------------------------------------- side bar
  function sideRow(row, sheet) {
    const isTodo = row.type === 'task';
    const wrap = el('div', 'rowwrap' + (row.status === 'done' || isTodo ? ' dim' : ''));
    const current = !isTodo && row.sessions.some(s => s.key === state.activeKey) && row.sessions.length === 1;
    if (current) wrap.classList.add('cur');
    wrap.dataset.vscodeContext = ctx(isTodo ? { webviewSection: 'task', id: row.id } : { webviewSection: 'group', id: row.id, status: row.status });
    wrap.draggable = true;
    wrap.addEventListener('dragstart', e => startDrag(e, isTodo ? { kind: 'todo', id: row.id, title: row.title } : { kind: 'group', id: row.id, title: row.title }, wrap));
    const main = btn('row', '', null, () => post(isTodo ? { type: 'startTask', id: row.id, sheetId: visible, before: null, ask: true } : { type: 'openGroup', id: row.id }));
    main.setAttribute('aria-label', row.title + ', ' + STATUS_TEXT[row.status]);
    main.title = row.title;
    if (current) main.setAttribute('aria-current', 'true');
    const only = !isTodo && row.sessions && row.sessions.length === 1 ? acctOf(row, row.sessions[0]) : '';
    if (only) {
      const box = el('span', 'title two');
      box.append(el('span', 'nm', row.title), el('small', 'acct', only));
      main.append(box);
    } else main.append(el('span', 'title', row.title));
    if (!isTodo) main.addEventListener('dblclick', () => post({ type: 'renameGroup', id: row.id }));
    wrap.append(roundOf(row, isTodo, wrap), main);
    if (isTodo) wrap.append(btn('mini', '＋', 'Sessie starten: ' + row.title, () => post({ type: 'startTask', id: row.id, sheetId: visible, before: null, ask: true })));
    else {
      wrap.append(btn('mini', '＋', 'Sessie erbij: ' + row.title, () => post({ type: 'addSession', id: row.id })));
      wrap.append(btn('mini', '×', (row.todoId ? 'Taak sluiten (je kiest of de todo ook af is): ' : 'Taak sluiten: ') + row.title, () => post({ type: 'closeGroup', id: row.id })));
      // A session dropped on a task joins it.
      dropZone(wrap, { accepts: d => d.kind === 'session', drop: d => post({ type: 'moveSession', key: d.key, groupId: row.id, index: 1e6 }) });
    }
    const nodes = [wrap];
    if (!isTodo && row.sessions.length > 1) {
      for (const s of row.sessions) {
        const b = btn('sess' + (s.key === state.activeKey ? ' cur' : ''), '', s.name + ', ' + SESSION_TEXT[s.status], () => post({ type: 'openSession', key: s.key }));
        b.dataset.vscodeContext = ctx({ webviewSection: 'session', key: s.key, groupId: row.id, kind: s.kind });
        b.draggable = true;
        b.addEventListener('dragstart', e => { e.stopPropagation(); startDrag(e, { kind: 'session', key: s.key, title: s.name }, b); });
        b.append(tag(icon(SESSION_ICON[s.status], s.status === 'waiting' || s.status === 'running' ? row.colorHex : null), 's', s.key), nameBox(row, s));
        nodes.push(b);
      }
    }
    return nodes;
  }

  /**
   * The round in front of a task. A press on it asks to finish the task (the editor warns: the todo is ticked
   * off and its sessions stop). After the yes an undo stands in its place for ten seconds, then the task is
   * finished. A press on a done task takes that back.
   */
  function roundOf(row, isTodo, wrap) {
    if (isTodo) { const still = el('span', 'round'); still.append(tag(icon(STATUS_ICON[row.status], null), 'g', row.id)); return still; }
    const undo = undoOf(row.id, row.title, wrap);
    if (undo) return undo;
    const done = row.status === 'done';
    const b = btn('round', '', (done ? 'Toch niet klaar: ' : 'Afronden: ') + row.title, () => {
      if (done) { post({ type: 'unmarkDone', id: row.id }); return; }
      post({ type: 'finishTask', id: row.id });
    });
    b.append(tag(icon(STATUS_ICON[row.status], row.colorHex), 'g', row.id));
    return b;
  }

  /** The undo that stands where the round was while the ten seconds run; null when nothing is being finished. */
  function undoOf(id, title, wrap) {
    const wait = finishing.get(id);
    if (!wait) return null;
    wrap.classList.add('finishing');
    wrap.style.setProperty('--left', (Date.now() - wait.at) + 'ms');
    return btn('round undo', '↩', 'Ongedaan maken: ' + title + ' is nog niet afgerond', () => { stopFinish(id); draw(); });
  }


  // ---------------------------------------------------------------- search
  // Finds sessions by any word of their name, their task, their sheet, their folder or their agent: every word
  // must be somewhere, in any order. Capitals and accents do not count, a word may be the start of a word,
  // letters in order ("stmpkrt"), or have one typo. What is open comes first; when nothing open is found, the
  // closed sessions are searched (opening one opens its task again).
  const fold = text => { let out = ''; for (const c of String(text || '')) { const n = c.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); const low = c.toLowerCase(); out += n.length === c.length ? n : low.length === c.length ? low : c; } return out; };
  const query = () => (finder ? finder.value.trim() : '');
  const wordsOf = q => fold(q).split(/\s+/).filter(Boolean);
  /** One typo at most (a letter wrong, missing, extra or two letters swapped), between a word and the start of a field word. */
  function nearly(word, target) {
    if (word.length < 4) return false;
    for (const len of [word.length - 1, word.length, word.length + 1]) {
      if (len > target.length) continue;
      const t = target.slice(0, len);
      const a = word, b = t, m = a.length, n = b.length;
      let prev2 = null, prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) {
          cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
          if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
        }
        prev2 = prev; prev = cur;
      }
      if (prev[n] <= 1) return true;
    }
    return false;
  }
  /** How well one search word fits one field (0 = not at all). */
  function fits(word, field) {
    if (!field) return 0;
    if (field.startsWith(word)) return 10;
    const at = field.indexOf(word);
    if (at > 0 && !/[a-z0-9]/.test(field[at - 1])) return 8;
    const parts = field.split(/[^a-z0-9]+/).filter(Boolean);
    if (at > 0) return 5;
    if (word.length >= 3) {
      let i = 0;
      for (const c of field) if (c === word[i]) i++;
      if (i === word.length) return 2;
    }
    if (parts.some(p => nearly(word, p))) return 2;
    return 0;
  }
  /** The score of an entry for the words (0 = not found). Fields: [text, weight]. */
  function scoreOf(words, fields) {
    let total = 0;
    for (const w of words) {
      let best = 0;
      for (const [text, weight] of fields) best = Math.max(best, fits(w, text) * weight);
      if (!best) return 0;
      total += best;
    }
    return total;
  }
  /** Everything the search can find: the sessions of this board, of other windows, and closed ones. */
  function searchable() {
    const out = [];
    let order = 0;
    for (const sheet of state.sheets) for (const row of sheet.rows) for (const s of row.sessions) {
      out.push({ where: 'here', key: s.key, groupId: row.id, name: tabName(row, s), task: row.title, sheet: sheet.name, folder: s.folder || '', agent: s.starter, status: s.status, colorHex: sheet.colorHex, order: order++ });
    }
    for (const t of state.elsewhere || []) for (const s of t.sessions) {
      out.push({ where: 'elsewhere', key: s.key, groupId: t.id, name: tabName(t, s), task: t.title, sheet: t.sheet || '', folder: s.folder, agent: s.starter || s.kind, status: 'none', colorHex: t.colorHex, order: order++ });
    }
    for (const t of state.closed || []) for (const s of t.sessions) {
      out.push({ where: 'closed', key: s.key, groupId: t.id, name: tabName(t, s), task: t.title, sheet: t.sheet || '', folder: s.folder, agent: s.starter || s.kind, status: 'stopped', colorHex: t.colorHex, closedAt: t.closedAt, order: order++ });
    }
    return out;
  }
  function search(q) {
    const words = wordsOf(q);
    const found = { open: [], closed: [] };
    if (!words.length) return found;
    for (const e of searchable()) {
      const score = scoreOf(words, [[fold(e.name), 3], [fold(e.task), 2], [fold(e.sheet), 1.5], [fold(e.folder), 1], [fold(e.agent), 0.6]]);
      if (!score) continue;
      (e.where === 'closed' ? found.closed : found.open).push({ ...e, score });
    }
    const rank = (a, b) => b.score - a.score || a.order - b.order;
    found.open.sort(rank);
    found.closed.sort(rank);
    return found;
  }
  /** The name with the parts that match in bold (text only, never markup). */
  function marked(text, words) {
    const span = el('span', 'sname');
    const f = fold(text);
    const on = new Array(text.length).fill(false);
    for (const w of words) { let at = f.indexOf(w); while (at >= 0) { for (let i = at; i < at + w.length && i < on.length; i++) on[i] = true; at = f.indexOf(w, at + w.length); } }
    let i = 0;
    while (i < text.length) {
      let j = i;
      while (j < text.length && on[j] === on[i]) j++;
      span.append(on[i] ? el('b', '', text.slice(i, j)) : document.createTextNode(text.slice(i, j)));
      i = j;
    }
    return span;
  }
  const DAY = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'short' });
  function when(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return 'gesloten';
    const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
    return 'gesloten ' + (days <= 0 ? 'vandaag' : days === 1 ? 'gisteren' : DAY.format(d));
  }
  function openHit(hit) {
    if (!hit) return;
    if (hit.where === 'closed') post({ type: 'reopenSession', id: hit.groupId, key: hit.key });
    else post({ type: 'openSession', key: hit.key });
    finder.value = '';
    alsoClosed = false;
    finder.blur();
    fillSide();
  }
  function hitRow(hit, words, index) {
    const b = btn('hit' + (index === hitAt ? ' sel' : '') + (hit.where === 'closed' ? ' gone' : ''), '', null, () => openHit(hit));
    b.style.setProperty('--c', hit.colorHex || 'var(--faint)');
    b.dataset.key = hit.key;
    b.dataset.where = hit.where;
    const live = hit.status === 'waiting' || hit.status === 'running';
    const top = el('span', 'hline');
    top.append(icon(SESSION_ICON[hit.status] || 'stopped', live ? hit.colorHex : null), marked(hit.name, words));
    const bits = [];
    if (hit.task && fold(hit.task) !== fold(hit.name)) bits.push(hit.task);
    if (hit.sheet) bits.push(hit.sheet);
    if (hit.where === 'elsewhere') bits.push('ander venster');
    if (hit.where === 'closed') bits.push(when(hit.closedAt));
    if (hit.where !== 'here' && hit.folder) bits.push(hit.folder.split(/[\\/]/).filter(Boolean).pop() || hit.folder);
    const sub = el('span', 'hsub', bits.join(' · '));
    b.append(top, sub);
    b.setAttribute('aria-label', hit.name + (bits.length ? ', ' + bits.join(', ') : '') + (hit.where === 'closed' ? ': weer openen' : ': openen'));
    b.title = [hit.name, ...bits].join(' · ');
    b.addEventListener('mousemove', () => { if (hitAt !== index) { hitAt = index; for (const n of app.querySelectorAll('.side .hit')) n.classList.toggle('sel', n === b); } });
    return b;
  }
  /** The results in the side bar, in place of the sheets (or todos) while something is typed. */
  function searchTab(scroll) {
    const q = query();
    const words = wordsOf(q);
    const found = search(q);
    const shown = [...found.open];
    const box = el('section', 'hits');
    box.setAttribute('aria-label', 'Zoekresultaten');
    const head = (text, count) => { const h = el('h3'); h.append(el('span', '', text), el('span', 'count', String(count))); box.append(h); };
    if (found.open.length) head('Open', found.open.length);
    for (const hit of found.open) box.append(hitRow(hit, words, shown.indexOf(hit)));
    const closedToo = !found.open.length || alsoClosed;
    if (found.closed.length && closedToo) {
      head(found.open.length ? 'Gesloten' : 'Niks open, wel gesloten', found.closed.length);
      for (const hit of found.closed.slice(0, 60)) { shown.push(hit); box.append(hitRow(hit, words, shown.length - 1)); }
    } else if (found.closed.length) {
      box.append(btn('more', 'Ook in gesloten sessies (' + found.closed.length + ')', 'Laat ook de gesloten sessies zien die passen', () => { alsoClosed = true; fillSide(); finder.focus(); }));
    }
    if (!shown.length) box.append(el('p', 'notice', 'Niks gevonden voor “' + q + '”, ook niet bij de gesloten sessies.'));
    scroll.append(box);
    scroll.__hits = shown;
    if (hitAt >= shown.length) hitAt = Math.max(0, shown.length - 1);
  }
  function makeFinder() {
    const wrap = el('div', 'find');
    finder = el('input', 'finder');
    finder.type = 'search';
    finder.placeholder = 'Zoek een sessie…  ' + KEY('F', true);
    finder.setAttribute('aria-label', 'Zoek een sessie (naam, taak, werkblad of map). Pijltjes kiezen, Enter opent, Esc wist.');
    finder.spellcheck = false;
    finder.autocomplete = 'off';
    finder.addEventListener('input', () => { hitAt = 0; alsoClosed = false; fillSide(); });
    finder.addEventListener('keydown', e => {
      e.stopPropagation();
      const scroll = app.querySelector('.side .scroll');
      const hits = (scroll && scroll.__hits) || [];
      if (e.key === 'Escape') { e.preventDefault(); if (finder.value) { finder.value = ''; alsoClosed = false; fillSide(); } else finder.blur(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!hits.length) return;
        hitAt = (hitAt + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
        const nodes = [...app.querySelectorAll('.side .hit')];
        nodes.forEach((n, i) => n.classList.toggle('sel', i === hitAt));
        if (nodes[hitAt]) nodes[hitAt].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); openHit(hits[hitAt]); }
    });
    wrap.append(finder);
    return wrap;
  }
  /** Cmd+F: the side bar opens (if it was closed) and the search field gets the keyboard. */
  function focusFinder() {
    if (sideHidden) { sideHidden = false; vscode.setState({ ...(vscode.getState() || {}), sideHidden }); draw(); }
    if (finder) { finder.focus(); finder.select(); }
  }
  /** Redraws only what scrolls in the side bar: typing in the search must not rebuild the terminals. */
  function fillSide() {
    const scroll = app.querySelector('.side .scroll');
    if (!scroll || !state) return;
    scroll.replaceChildren();
    scroll.__hits = null;
    fillScroll(scroll);
  }

  // ---------------------------------------------------------------- todo tab
  const timerOf = todoId => (state.timers || []).find(t => t.taskIds.includes(todoId)) || null;
  /** "12:40", "1:47:05", "+3:12" (over time): the same text as Vandaag shows. */
  function clockOf(t, now) {
    const elapsed = Math.max(0, ((t.pausedAt || now) - t.startedAt) / 1000 - t.pausedTotal);
    const s = t.minutes === null ? elapsed : t.minutes * 60 + t.extra - elapsed;
    const over = t.minutes !== null && s < 0;
    const total = Math.max(0, t.minutes !== null && s >= 0 ? Math.ceil(s) : Math.floor(Math.abs(s)));
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
    const two = n => String(n).padStart(2, '0');
    return { text: (over ? '+' : '') + (h > 0 ? h + ':' + two(m) + ':' + two(sec) : m + ':' + two(sec)), over };
  }
  function tick() {
    const now = Date.now();
    for (const n of app.querySelectorAll('.clock[data-timer]')) {
      const t = (state.timers || []).find(x => x.id === n.dataset.timer);
      if (!t) continue;
      const c = clockOf(t, now);
      if (n.textContent !== c.text) n.textContent = c.text;
      n.classList.toggle('over', c.over);
    }
  }
  setInterval(tick, 1000);

  /** A todo of today: its round ticks it off, a click goes to its work, and on the right is its timer (kept by Vandaag). */
  function todoRow(todo) {
    const wrap = el('div', 'rowwrap todo' + (todo.status === 'done' ? ' dim' : ''));
    wrap.dataset.todo = todo.id;
    const begun = !!todo.groupId;
    let round;
    if (begun) round = roundOf({ id: todo.groupId, title: todo.title, status: todo.status, colorHex: todo.colorHex }, false, wrap);
    else {
      // Not begun: there is nothing to close, so no warning. Ten seconds to take it back, then it is ticked off in Todoist.
      round = undoOf(todo.id, todo.title, wrap) || btn('round', '', 'Afvinken: ' + todo.title, () => {
        armFinish(todo.id, 'tickTodo', Date.now());
        post({ type: 'scored', kind: 'todo', id: todo.id, title: todo.title });     // the party comes at once, not after the ten seconds
        draw();
      });
      if (!round.classList.contains('undo')) round.append(icon('new', null));
    }
    const go = () => post(begun ? { type: 'openGroup', id: todo.groupId } : { type: 'startTask', id: todo.id, sheetId: visible, before: null, ask: true });
    const main = btn('row', '', null, go);
    main.setAttribute('aria-label', todo.title + ', ' + STATUS_TEXT[todo.status] + (begun ? ': naar de sessies' : ': sessie starten'));
    main.title = todo.title;
    main.append(el('span', 'title', todo.title));
    wrap.append(round, main);
    const t = timerOf(todo.id);
    const ask = action => () => post({ type: 'timer', action, id: todo.id });
    if (t) {
      const c = clockOf(t, Date.now());
      const clock = el('span', 'clock' + (c.over ? ' over' : '') + (t.pausedAt ? ' paused' : ''), c.text);
      clock.dataset.timer = t.id;
      clock.title = (t.minutes === null ? 'Stopwatch' : 'Timer') + (t.pausedAt ? ', gepauzeerd' : '') + (t.taskIds.length > 1 ? ', gedeeld met ' + (t.taskIds.length - 1) + (t.taskIds.length === 2 ? ' andere todo' : ' andere todo\u2019s') : '');
      wrap.classList.add('timing');
      wrap.append(clock,
        t.pausedAt ? btn('mini keep', '▶', 'Timer hervatten: ' + todo.title, ask('resume')) : btn('mini keep', '❙❙', 'Timer pauzeren: ' + todo.title, ask('pause')),
        btn('mini keep', '■', 'Timer stoppen: ' + todo.title, ask('stop')));
    } else wrap.append(btn('mini', '▶', 'Timer starten: ' + todo.title, ask('start')));
    return wrap;
  }

  /** Timers for no todo (tea, a call, a break): kept by Vandaag like the others; started here or in Vandaag. */
  function looseBox() {
    const box = el('section', 'loose');
    for (const t of (state.timers || []).filter(x => !x.taskIds.length)) {
      const name = t.minutes === null ? 'Losse stopwatch' : 'Losse timer van ' + Math.round(t.minutes + t.extra / 60) + 'm';
      const wrap = el('div', 'rowwrap todo timing loose');
      wrap.dataset.loose = t.id;
      const c = clockOf(t, Date.now());
      const clock = el('span', 'clock' + (c.over ? ' over' : '') + (t.pausedAt ? ' paused' : ''), c.text);
      clock.dataset.timer = t.id;
      const ask = action => () => post({ type: 'looseTimer', action, id: t.id });
      const row = el('div', 'row');
      row.append(el('span', 'title', name + (t.pausedAt ? ', gepauzeerd' : '')));
      wrap.append(el('span', 'round', '⏱'), row, clock,
        t.pausedAt ? btn('mini keep', '▶', 'Hervatten: ' + name, ask('resume')) : btn('mini keep', '❙❙', 'Pauzeren: ' + name, ask('pause')),
        btn('mini keep', '■', 'Stoppen: ' + name, ask('stop')));
      box.append(wrap);
    }
    const start = el('div', 'loosestart');
    start.append(el('span', 'loosehint', 'Losse timer'));
    for (const m of [5, 15, 25, 45]) start.append(btn('pill', m + 'm', 'Losse timer van ' + m + ' minuten (aan niets gekoppeld)', () => post({ type: 'looseTimer', action: 'start', minutes: m })));
    start.append(btn('pill', 'Stopwatch', 'Losse stopwatch (aan niets gekoppeld)', () => post({ type: 'looseTimer', action: 'start' })));
    box.append(start);
    return box;
  }

  function todoTab(scroll) {
    if (!newTodo) {
      newTodo = el('input', 'newtodo');
      newTodo.type = 'text';
      newTodo.placeholder = 'Nieuwe todo voor vandaag…';
      newTodo.setAttribute('aria-label', 'Nieuwe todo voor vandaag (Enter maakt hem aan)');
      newTodo.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape') { newTodo.value = ''; return; }
        if (e.key !== 'Enter' || !newTodo.value.trim()) return;
        post({ type: 'addTodo', title: newTodo.value.trim() });
        newTodo.value = '';
      });
    }
    scroll.append(newTodo, looseBox());
    const todos = state.todos || [];
    const box = el('section', 'todos');
    for (const todo of todos) box.append(todoRow(todo));
    scroll.append(box);
    if (!todos.length && !state.notice) scroll.append(el('p', 'notice', 'Geen todo\u2019s voor vandaag.'));
  }

  /** The task in a side-bar block that a drop at height y lands before. */
  function beforeIn(block, y, skip) {
    for (const r of block.querySelectorAll('.rowwrap[data-group]')) {
      if (r.dataset.group === skip) continue;
      const box = r.getBoundingClientRect();
      if (y < box.top + box.height / 2) return r.dataset.group;
    }
    return null;
  }

  function sideSheet(sheet) {
    const on = sheet.id === visible;
    const sec = el('section', 'sec' + (on ? ' on' : ''));
    sec.style.setProperty('--c', sheet.colorHex);
    const head = el('div', 'shead');
    head.dataset.vscodeContext = ctx({ webviewSection: 'sheet', id: sheet.id, joined: joined(sheet.id) });
    head.draggable = true;
    head.title = 'Sleep het werkblad op een ander werkblad om ze naast elkaar te zetten';
    head.addEventListener('dragstart', e => startDrag(e, { kind: 'sheet', id: sheet.id, title: sheet.name }, sec));
    const name = btn('name', sheet.name, 'Werkblad ' + sheet.name + ', ' + sheet.rows.length + (sheet.rows.length === 1 ? ' taak' : ' taken') + (sheet.waiting ? ', wacht op jou' : ''), () => showSheet(sheet.id));
    if (on) name.setAttribute('aria-current', 'true');
    name.addEventListener('dblclick', () => post({ type: 'renameSheet', id: sheet.id }));
    head.append(name, el('span', 'count', String(sheet.rows.length)));
    head.append(tag(you(sheet.waiting), 'w', sheet.id));
    head.append(el('span', 'grow'), btn('mini', '＋', 'Nieuwe sessie op ' + sheet.name, () => post({ type: 'newGroup', sheetId: sheet.id })));
    sec.append(head);
    for (const row of sheet.rows) {
      const nodes = sideRow(row, sheet);
      nodes[0].dataset.group = row.id;
      sec.append(...nodes);
    }
    dropZone(sec, {
      accepts: () => true,
      drop: (d, e) => dropOnSheet(d, sheet.id, e.target.closest('.shead') ? null : beforeIn(sec, e.clientY, d.id), 'right'),
    });
    return sec;
  }

  function fillScroll(scroll) {
    if (query()) { searchTab(scroll); return; }
    if (sideTab === 'todo' && state.todosOn !== false) todoTab(scroll);
    else for (const sheet of state.sheets) scroll.append(sideSheet(sheet));
    if (sideTab === 'work' && state.fresh.length) {
      const box = el('section', 'fresh');
      const h = el('h3');
      h.append(el('span', '', 'Vandaag, nog niet begonnen'), el('span', 'count', String(state.fresh.length)));
      box.append(h);
      for (const row of state.fresh) box.append(...sideRow(row, null));
      scroll.append(box);
    }
    if (state.notice) scroll.append(el('p', 'notice', state.notice));
  }

  function drawSide() {
    const side = el('aside', 'side');
    side.setAttribute('aria-label', 'Werkbladen');
    // On top, left: the two tabs of the side bar.
    const tabs = el('div', 'sidetabs');
    tabs.setAttribute('role', 'tablist');
    // Without todos (Windows) the side bar has the work only.
    const sideTabs = [['work', 'Werk', state.sheets.length], ['todo', 'Todo\u2019s', (state.todos || []).length]].filter(([id]) => id === 'work' || state.todosOn !== false);
    for (const [id, name, count] of sideTabs) {
      const b = btn('sidetab' + (sideTab === id ? ' on' : ''), '', null, () => { if (finder && finder.value) { finder.value = ''; alsoClosed = false; } else if (sideTab === id) return; sideTab = id; vscode.setState({ ...(vscode.getState() || {}), sideTab }); draw(); if (id === 'todo' && newTodo) newTodo.focus(); });
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(sideTab === id));
      b.dataset.tab = id;
      b.append(el('span', '', name), el('small', '', String(count)));
      tabs.append(b);
    }
    side.append(tabs);
    if (!finder) side.append(makeFinder()); else side.append(finder.parentNode);
    const scroll = el('div', 'scroll');
    fillScroll(scroll);
    const foot = el('div', 'foot');
    const sheetBtn = btn('', '＋ Werkblad', 'Nieuw werkblad (of sleep er een taak, sessie of samengevoegd werkblad op)', () => post({ type: 'newSheet' }));
    dropZone(sheetBtn, { accepts: d => d.foreign || d.kind !== 'sheet' || joined(d.id), drop: d => dropOnSheet(d, null, null) });
    foot.append(sheetBtn, btn('', '＋ Sessie', 'Een losse sessie op het werkblad dat open staat', () => post({ type: 'newGroup', sheetId: visible })));
    const resize = el('div', 'resize');
    resize.addEventListener('pointerdown', e => {
      resize.setPointerCapture(e.pointerId);
      holdSizing(resize);
      resize.classList.add('on');
      const move = ev => { const w = Math.max(200, Math.min(520, ev.clientX)); document.documentElement.style.setProperty('--side-w', w + 'px'); };
      const up = () => {
        resize.classList.remove('on');
        resize.removeEventListener('pointermove', move);
        vscode.setState({ ...(vscode.getState() || {}), sideW: getComputedStyle(document.documentElement).getPropertyValue('--side-w').trim() });
        fitAll();
      };
      resize.addEventListener('pointermove', move);
      resize.addEventListener('pointerup', up, { once: true });
    });
    side.append(scroll, foot, resize);
    return side;
  }

  // ---------------------------------------------------------------- side bar open or closed
  /** The icon that opens and closes the side bar: on the left of the bar on top (floating when that bar is off). */
  function sideToggle() {
    const b = btn('sidetoggle' + (sideHidden ? '' : ' on'), '', (sideHidden ? 'Zijbalk tonen' : 'Zijbalk verbergen') + ' (' + KEY('E', true) + ')', () => toggleSide());
    b.setAttribute('aria-pressed', String(!sideHidden));
    b.append(el('i', 'panel'));
    return b;
  }
  function toggleSide() {
    sideHidden = !sideHidden;
    vscode.setState({ ...(vscode.getState() || {}), sideHidden });
    draw();
  }

  // ---------------------------------------------------------------- bar on top
  function drawBar() {
    const bar = el('nav', 'bar');
    bar.setAttribute('aria-label', 'Werkbladen');
    bar.append(sideToggle());
    const tabs = el('div', 'tabs');
    for (const screen of screens()) {
      // Sheets that share a screen stand in one frame.
      const into = screen.length > 1 ? tabs.appendChild(el('div', 'pair')) : tabs;
      for (const sheet of screen) into.append(barTab(sheet));
    }
    // Right of the last sheet: a new one. A task or session dropped here starts a sheet; a sheet that shares a screen gets its own again.
    const plus = btn('plus', '＋', 'Nieuw werkblad (of sleep er een taak, sessie of samengevoegd werkblad op)', () => post({ type: 'newSheet' }));
    dropZone(plus, { accepts: d => d.foreign || d.kind !== 'sheet' || joined(d.id), drop: d => dropOnSheet(d, null, null) });
    const acts = el('div', 'acts');
    // The main window opens the second one (for a second screen); the second one says which it is.
    // The project's account, with the reserves chats rotate to by themselves at a limit; an account that is out says so.
    const acc = state.account || { standard: '', backups: [], out: {} };
    if (acc.standard) {
      const out = acc.out || {};
      const backups = acc.backups || [];
      const ring = [acc.standard, ...backups];
      const off = ring.filter(a => out[a]);
      const title = backups.length
        ? `Nieuwe sessies: ${acc.standard}. Zit een account aan zijn limiet, dan gaat de chat verder met het volgende vrije: ${ring.join(' → ')} → ${acc.standard}.`
          + (off.length ? ` Nu op: ${off.map(a => `${a} (tot ${new Date(out[a]).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })})`).join(', ')}.` : '')
        : `Nieuwe sessies: ${acc.standard}. Geen reserve bij een limiet. Klik om reserves te kiezen of een account toe te voegen.`;
      const a = btn('act account', '', title, () => post({ type: 'accountMenu' }));
      const name = el('span', 'accname' + (out[acc.standard] ? ' out' : ''), '◉ ' + acc.standard);
      a.append(name);
      if (backups.length) {
        const r = el('span', 'accbackup', '↻ ');
        backups.forEach((b, i) => { if (i) r.append(', '); r.append(el('span', out[b] ? 'out' : '', b)); });
        a.append(r);
      }
      acts.append(a);
    }
    if (WIN() === 'main') acts.append(btn('act second', '⧉ 2e venster', 'Het 2e venster openen, voor een tweede scherm (rechtsklik op een werkblad: Openen in nieuw venster)', () => post({ type: 'openSecondWindow' })));
    else acts.append(el('span', 'wintag', '2e venster'));
    acts.append(btn('act', '＋ Sessie', 'Een losse sessie op dit werkblad', () => post({ type: 'newGroup', sheetId: visible })));
    bar.append(tabs, plus, acts);
    return bar;
  }

  function barTab(sheet) {
    // A tab is not a button itself: it carries one (its cross), as a tab of a session does.
    const t = el('div', 'tab' + (sheet.id === visible ? ' on' : inView(sheet.id) ? ' near' : ''));
    t.setAttribute('role', 'button');
    t.tabIndex = 0;
    t.addEventListener('click', () => showSheet(sheet.id));
    t.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showSheet(sheet.id); } });
    t.dataset.sheet = sheet.id;
    t.style.setProperty('--c', sheet.colorHex);
    t.setAttribute('aria-label', 'Werkblad ' + sheet.name + (sheet.waiting ? ', wacht op jou' : ''));
    if (sheet.id === visible) t.setAttribute('aria-current', 'true');
    t.dataset.vscodeContext = ctx({ webviewSection: 'sheet', id: sheet.id, joined: joined(sheet.id) });
    t.append(el('span', 'tname', sheet.name), el('small', '', String(sheet.rows.length)));
    const i = state.sheets.indexOf(sheet);
    if (i < 8 || i === state.sheets.length - 1) t.title = 'Werkblad ' + sheet.name + ' (' + KEY(String(i < 8 ? i + 1 : 9), false) + ')';
    t.append(tag(you(sheet.waiting), 'w', sheet.id));
    t.addEventListener('dblclick', () => post({ type: 'renameSheet', id: sheet.id }));
    t.draggable = true;
    t.addEventListener('dragstart', e => startDrag(e, { kind: 'sheet', id: sheet.id, title: sheet.name }, t));
    // The cross closes the sheet with its tasks, as on a tab of a file; a click on it is not a click on the tab.
    const x = btn('tx', '×', (sheet.rows.length ? 'Werkblad sluiten (je todo\u2019s blijven open): ' : 'Werkblad sluiten: ') + sheet.name, e => { e.stopPropagation(); post({ type: 'closeSheet', id: sheet.id }); });
    for (const type of ['dblclick', 'keydown']) x.addEventListener(type, e => e.stopPropagation());
    t.append(x);
    // Held over a tab while dragging: that sheet comes in view, so the drop can be beside one of its tasks.
    let spring = null;
    const calm = () => { clearTimeout(spring); spring = null; };
    dropZone(t, {
      accepts: d => !(d.kind === 'sheet' && d.id === sheet.id),
      over: () => { t.classList.add('drop'); if (!spring && !inView(sheet.id)) spring = setTimeout(() => { spring = null; if (drag) showSheet(sheet.id); }, 650); },
      leave: calm,
      drop: d => { calm(); dropOnSheet(d, sheet.id, null, 'right'); },
    });
    return t;
  }

  // ---------------------------------------------------------------- columns
  function column(sheet, row, index, rows) {
    let rec = cols.get(row.id);
    if (!rec) {
      rec = { groupId: row.id, host: el('div', 'term'), term: null, key: null, viewId: null, attached: false, stopped: false, fitTimer: null, ro: null, webgl: null, hideTimer: null };
      rec.host.addEventListener('mousedown', () => { if (rec.term) setTimeout(() => rec.term && rec.term.focus(), 0); });
      // A column whose session stopped (or could not start) starts again only on a click, never by itself.
      rec.host.addEventListener('click', () => { if (!rec.stopped) return; rec.stopped = false; wantFocus = rec.key; attach(rec); });
      cols.set(row.id, rec);
    }
    rec.sheetId = sheet.id;
    const tint = joined(sheet.id) ? 0.1 : 0.06;       // two sheets on one screen: each ground a little stronger, so they tell apart
    if ((rec.colorHex !== sheet.colorHex || rec.tint !== tint) && rec.term) rec.term.options.theme = theme(sheet.colorHex, tint);    // moved to another sheet, or its sheet got company
    rec.colorHex = sheet.colorHex;
    rec.tint = tint;
    const key = frontOf(row);
    if (rec.key && rec.key !== key) { detach(rec); rec.stopped = false; rec.held = false; }
    rec.key = key;

    const col = el('div', 'col' + (isCur(row) ? ' cur' : ''));
    col.addEventListener('pointerdown', () => select(row.id), true);
    col.style.setProperty('--c', row.status === 'done' ? 'var(--done)' : sheet.colorHex);
    // As wide as the owner dragged it. A task that came after that has no share yet: it gets the average of the others,
    // not the sliver that "1" is beside shares of 33.
    const shares = (state.widths && state.widths[sheet.id]) || {};
    const given = rows.map(r => shares[r.id]).filter(x => x > 0);
    const w = shares[row.id] > 0 ? shares[row.id] : (given.length ? given.reduce((a, b) => a + b, 0) / given.length : 0);
    if (w) col.style.flexGrow = String(w * 100);
    col.dataset.group = row.id;
    const head = el('div', 'colhead');
    head.dataset.vscodeContext = ctx({ webviewSection: 'group', id: row.id, status: row.status });
    const grip = el('span', 'grip', '⋮⋮');
    grip.title = 'Sleep de taak naar een andere plek';
    head.draggable = false;
    grip.draggable = true;
    grip.addEventListener('dragstart', e => startDrag(e, { kind: 'group', id: row.id, title: row.title }, col));
    const tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', row.title);
    for (const s of row.sessions) {
      const t = el('div', 'stab' + (s.key === key ? ' on' : ''));
      t.setAttribute('role', 'tab');
      t.tabIndex = 0;
      t.setAttribute('aria-selected', s.key === key ? 'true' : 'false');
      t.setAttribute('aria-label', tabName(row, s) + ', ' + SESSION_TEXT[s.status]);
      t.title = tabName(row, s) + (row.sessions.length > 1 || tabName(row, s) !== row.title ? ' · ' + row.title : '') + (s.kind === 'claude' && s.starter && s.starter !== tabName(row, s) ? ' · account ' + s.starter : '');
      t.dataset.key = s.key;
      t.dataset.vscodeContext = ctx({ webviewSection: 'session', key: s.key, groupId: row.id, kind: s.kind });
      t.append(tag(icon(SESSION_ICON[s.status], s.status === 'waiting' || s.status === 'running' ? sheet.colorHex : null), 's', s.key), nameBox(row, s));
      const pick = () => {
        if (front.get(row.id) !== s.key || key !== s.key) { front.set(row.id, s.key); keep(); post({ type: 'front', groupId: row.id, key: s.key }); }
        // Already in front with its terminal open: nothing to draw, the keyboard goes straight in (a redraw would leave it nowhere).
        if (key === s.key && rec.term && rec.key === s.key && !rec.stopped) { wantFocus = null; select(row.id); rec.term.focus(); return; }
        wantFocus = s.key;
        draw();
      };
      t.addEventListener('click', pick);
      t.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      t.addEventListener('dblclick', () => post({ type: 'renameSession', key: s.key }));
      t.draggable = true;
      t.addEventListener('dragstart', e => startDrag(e, { kind: 'session', key: s.key, title: tabName(row, s) }, t));
      // The cross closes this session only; a click on it is not a click on the tab.
      const x = btn('sx', '×', 'Sessie sluiten: ' + tabName(row, s), e => { e.stopPropagation(); post({ type: 'closeSession', key: s.key }); });
      for (const type of ['dblclick', 'keydown']) x.addEventListener(type, e => e.stopPropagation());
      // On a tab that was squeezed narrow the cross would cover the tab itself: there it only shows once the tab is in front.
      t.addEventListener('pointerenter', () => t.classList.toggle('tight', t.getBoundingClientRect().width < 96));
      t.append(x);
      tabs.append(t);
    }
    // Among the tabs: a session joins this task at the place it is dropped.
    const tabIndexAt = x => {
      const list = [...tabs.querySelectorAll('.stab')];
      for (let i = 0; i < list.length; i++) { const b = list[i].getBoundingClientRect(); if (x < b.left + b.width / 2) return i; }
      return list.length;
    };
    dropZone(tabs, {
      accepts: d => d.kind === 'session',
      over: e => {
        for (const n of tabs.querySelectorAll('.markl, .markr')) n.classList.remove('markl', 'markr');
        const list = [...tabs.querySelectorAll('.stab')];
        const i = tabIndexAt(e.clientX);
        if (i < list.length) list[i].classList.add('markl'); else if (list.length) list[list.length - 1].classList.add('markr');
        tabs.classList.add('mark');
      },
      leave: () => { tabs.classList.remove('mark'); for (const n of tabs.querySelectorAll('.markl, .markr')) n.classList.remove('markl', 'markr'); },
      drop: (d, e) => post({ type: 'moveSession', key: d.key, groupId: row.id, index: tabIndexAt(e.clientX) }),
    });
    const tools = el('div', 'tools');
    // Hung on a todo: lit, and closing the task asks whether the todo is done too.
    if (state.todosOn !== false) {
    const link = btn('tool link' + (row.todoId ? ' on' : ''), '', row.todoId ? 'Gekoppeld aan todo: ' + row.title + ' (klik om te wijzigen of los te halen)' : 'Aan een todo koppelen', () => post({ type: 'linkTodo', id: row.id }));
    link.append(linkIcon());
    tools.append(link);
    }
    const plus = btn('tool', '＋', 'Sessie erbij (rechtsklik: met…)', () => post({ type: 'addSession', id: row.id }));
    plus.dataset.vscodeContext = ctx({ webviewSection: 'plus', id: row.id });
    tools.append(plus, btn('tool x', '×', row.todoId ? 'Taak sluiten (je kiest of de todo ook af is)' : 'Taak sluiten', () => post({ type: 'closeGroup', id: row.id })));
    head.append(grip, tabs, tools);
    head.addEventListener('dblclick', e => { if (e.target === head || e.target === tabs) post({ type: 'renameGroup', id: row.id }); });

    // On the terminal: left or right edge = a new place beside this task; the middle = into this task.
    let mark = null;
    const zoneAt = (d, x) => {
      const b = col.getBoundingClientRect();
      const f = (x - b.left) / b.width;
      if (f < 0.3) return 'left';
      if (f > 0.7) return 'right';
      return d.kind === 'session' ? 'full' : 'right';
    };
    dropZone(col, {
      // A dragged sheet is not for one column: the whole sheet takes it (left or right half).
      accepts: d => d.kind !== 'sheet',
      over: e => {
        // Its own task: taken (so the sheet behind it does not move it to the end), and nothing happens.
        if (drag.kind === 'group' && drag.id === row.id) return;
        const z = zoneAt(drag, e.clientX);
        if (!mark) { mark = el('div', 'dropmark'); col.append(mark); }
        mark.className = 'dropmark ' + z;
      },
      leave: () => { if (mark) { mark.remove(); mark = null; } },
      drop: (d, e) => {
        if (d.kind === 'group' && d.id === row.id) return;
        const z = zoneAt(d, e.clientX);
        // The only tab of this very column, dropped on its own edge: it stays where it is.
        if (d.kind === 'session' && row.sessions.length === 1 && row.sessions[0].key === d.key) return;
        if (z === 'full') { post({ type: 'moveSession', key: d.key, groupId: row.id, index: 1e6 }); return; }
        const next = rows[index + 1] ? rows[index + 1].id : null;
        dropOnSheet(d, sheet.id, z === 'left' ? row.id : next);
      },
    });

    if (!key) rec.host.replaceChildren(el('div', 'waiting', 'Geen sessie'));
    else if (rec.stopped && !rec.host.querySelector('.waiting')) showStopped(rec, rec.stoppedText);
    col.append(head, rec.host);
    return col;
  }

  /** Two links of a chain, drawn (no emoji: it takes the colour of the button). */
  function linkIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', '14'); svg.setAttribute('height', '14'); svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8', 'M9.4 6.6a2.6 2.6 0 0 0-3.7 0L3.5 8.8a2.6 2.6 0 0 0 3.7 3.7l.8-.8']) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.6'); p.setAttribute('stroke-linecap', 'round');
      svg.append(p);
    }
    return svg;
  }

  function gutter(sheetNode, left, right, sheetId) {
    const g = el('div', 'gutter');
    g.addEventListener('pointerdown', e => {
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      holdSizing(g);
      g.classList.add('on');
      const a = left.getBoundingClientRect(), b = right.getBoundingClientRect();
      const total = a.width + b.width, startX = e.clientX, ga = parseFloat(left.style.flexGrow || '1'), gb = parseFloat(right.style.flexGrow || '1');
      const sum = ga + gb;
      const move = ev => {
        const wa = Math.max(160, Math.min(total - 160, a.width + ev.clientX - startX));
        left.style.flexGrow = String((wa / total) * sum);
        right.style.flexGrow = String(((total - wa) / total) * sum);
      };
      const up = () => {
        g.classList.remove('on');
        g.removeEventListener('pointermove', move);
        const all = [...sheetNode.querySelectorAll('.col')];
        const grow = all.map(c => parseFloat(c.style.flexGrow || '1'));
        const s = grow.reduce((x, y) => x + y, 0) || 1;
        const widths = {};
        all.forEach((c, i) => { widths[c.dataset.group] = grow[i] / s; });
        post({ type: 'widths', sheetId, widths });
        fitAll();
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up, { once: true });
    });
    return g;
  }

  /** The divider between two sheets on one screen: dragged it keeps the widths (each sheet at least 240 px), a double click makes them equal. */
  function sheetGutter(screenNode, left, right, screen) {
    const g = el('div', 'sgutter');
    g.style.setProperty('--c', right.style.getPropertyValue('--c'));    // the line in the colour of the sheet on its right, as before
    g.title = 'Sleep om de breedte te verdelen (dubbelklik: gelijk)';
    const send = () => {
      const all = [...screenNode.querySelectorAll(':scope > .sheet')];
      const grow = all.map(n => parseFloat(n.style.flexGrow || '1'));
      const sum = grow.reduce((x, y) => x + y, 0) || 1;
      const widths = {};
      all.forEach((n, i) => { widths[n.dataset.sheet] = Math.round((grow[i] / sum) * 1000) / 1000; });
      post({ type: 'screenWidths', screen, widths });
      fitAll();
    };
    g.addEventListener('pointerdown', e => {
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      holdSizing(g);
      g.classList.add('on');
      const a = left.getBoundingClientRect(), b = right.getBoundingClientRect();
      const total = a.width + b.width, startX = e.clientX, sum = parseFloat(left.style.flexGrow || '1') + parseFloat(right.style.flexGrow || '1');
      // Each sheet keeps room for its columns (its min-width, see sheetNode).
      // (read from the sheet: the browser gives min(…) back as text, not as pixels)
      const minOf = n => Math.min(Number(n.dataset.min) || 240, ((Number(n.dataset.cap) || 45) / 100) * screenNode.clientWidth);
      const minA = Math.min(minOf(left), total / 2), minB = Math.min(minOf(right), total / 2);
      const move = ev => {
        const wa = Math.max(minA, Math.min(total - minB, a.width + ev.clientX - startX));
        left.style.flexGrow = String((wa / total) * sum);
        right.style.flexGrow = String(((total - wa) / total) * sum);
      };
      const up = ev => {
        g.classList.remove('on');
        g.removeEventListener('pointermove', move);
        if (Math.abs(ev.clientX - startX) > 1) send();
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up, { once: true });
    });
    g.addEventListener('dblclick', () => { for (const n of screenNode.querySelectorAll(':scope > .sheet')) n.style.flexGrow = '1'; send(); });
    return g;
  }

  function sheetNode(sheet) {
    const node = el('section', 'sheet');
    node.dataset.sheet = sheet.id;
    node.style.setProperty('--c', sheet.colorHex);
    node.style.flexGrow = String(Math.max(1, sheet.rows.length));
    // Beside another sheet: never so narrow that its columns are squeezed away (140 px a column, at least 240 px, at most 45 % of the screen).
    if (joined(sheet.id)) {
      // Room for its columns (140 px each), but never more than its part of the screen: they all fit on it.
      const px = Math.max(240, 140 * sheet.rows.length), cap = Math.floor(90 / together(sheet.id).length);
      node.dataset.min = String(px); node.dataset.cap = String(cap);
      node.style.minWidth = `min(${px}px, ${cap}%)`;
    }
    node.setAttribute('aria-label', 'Werkblad ' + sheet.name);
    if (joined(sheet.id)) {
      // Beside another sheet: its name on top, so it is plain which sessions are whose. The name drags the whole sheet.
      const label = el('div', 'slabel');
      label.dataset.vscodeContext = ctx({ webviewSection: 'sheet', id: sheet.id, joined: true });
      label.draggable = true;
      label.title = 'Sleep naar de ＋ om dit werkblad weer een eigen scherm te geven';
      label.addEventListener('dragstart', e => startDrag(e, { kind: 'sheet', id: sheet.id, title: sheet.name }, node));
      label.addEventListener('dblclick', () => post({ type: 'renameSheet', id: sheet.id }));
      label.append(el('span', 'name', sheet.name), el('span', 'grow'), btn('loose', 'Los zetten', 'Dit werkblad weer een eigen scherm geven', () => post({ type: 'splitSheet', id: sheet.id })));
      node.append(label);
    }
    if (!sheet.rows.length) {
      const empty = el('div', 'empty');
      empty.append(el('h2', '', sheet.name), btn('big', '＋ Sessie starten', 'Een losse sessie op dit werkblad', () => post({ type: 'newGroup', sheetId: sheet.id })));
      if (state.fresh.length) {
        const list = el('div', 'list');
        list.append(el('small', '', 'of start een taak van vandaag:'));
        for (const t of state.fresh.slice(0, 8)) {
          const b = btn('', '', 'Sessie starten: ' + t.title, () => post({ type: 'startTask', id: t.id, sheetId: sheet.id, before: null }));
          b.append(icon('new'), el('span', '', t.title));
          list.append(b);
        }
        empty.append(list);
      }
      empty.append(el('small', '', 'Sleep een taak of sessie hierheen om hem op dit werkblad te zetten.'));
      node.append(empty);
    } else {
      const row = el('div', 'cols');
      const made = sheet.rows.map((r, i) => column(sheet, r, i, sheet.rows));
      made.forEach((c, i) => { if (i) row.append(gutter(node, made[i - 1], c, sheet.id)); row.append(c); });
      node.append(row);
    }
    // Past the last column (or on an empty sheet): at the end. Another sheet: beside this one, on the half it is dropped on.
    let half = null;
    const sideAt = x => { const b = node.getBoundingClientRect(); return x < b.left + b.width / 2 ? 'left' : 'right'; };
    const calm = () => { node.classList.remove('dropend'); if (half) { half.remove(); half = null; } };
    dropZone(node, {
      accepts: d => !(d.kind === 'sheet' && d.id === sheet.id),
      over: e => {
        if (drag.kind !== 'sheet') { node.classList.add('dropend'); return; }
        if (!half) { half = el('div', 'dropmark'); node.append(half); }
        half.className = 'dropmark half ' + sideAt(e.clientX);
      },
      leave: calm,
      drop: (d, e) => dropOnSheet(d, sheet.id, null, sideAt(e.clientX)),
    });
    return node;
  }

  // ---------------------------------------------------------------- strip and visibility
  let strip = null;
  let observer = null;
  function showSheet(id, smooth = true) {
    if (!strip) return;
    const node = strip.querySelector(`.sheet[data-sheet="${CSS.escape(id)}"]`);
    if (!node) return;
    setVisible(id);
    scrolling = true;
    strip.scrollTo({ left: Math.max(0, screenIndex(id)) * strip.clientWidth, behavior: smooth ? 'smooth' : 'auto' });
    clearTimeout(showSheet.t);
    showSheet.t = setTimeout(() => { scrolling = false; }, 600);
  }
  function setVisible(id) {
    if (visible === id) return;
    visible = id;
    post({ type: 'show', sheetId: id });
    leaveOutOfView();
    // The marks in the side bar and the bar follow without a full redraw.
    for (const n of app.querySelectorAll('.sec')) n.classList.toggle('on', n.querySelector('.shead .name') && n === sideSecOf(id));
    for (const n of app.querySelectorAll('.bar .tab')) { n.classList.toggle('on', n.dataset.sheet === id); n.classList.toggle('near', n.dataset.sheet !== id && inView(n.dataset.sheet)); }
    attachVisible();
  }
  /**
   * What was selected on a sheet that is no longer in view is not meant any more: Cmd+T and Cmd+W are about what
   * is on screen, and typing must not go to a terminal out of sight.
   */
  function leaveOutOfView() {
    const sel = selected ? rowOf(selected) : null;
    if (selected && (!sel || !inView(sel.sheet.id))) { selected = null; post({ type: 'focusGroup', id: null }); }
    const typing = state.activeKey ? sessionOf(state.activeKey) : null;
    if (typing && !inView(typing.sheet.id)) post({ type: 'focusSession', key: null });
    const active = document.activeElement;
    const sheet = active && active.closest ? active.closest('.sheet') : null;
    if (sheet && active.closest('.term') && !inView(sheet.dataset.sheet)) active.blur();
  }
  /** After a switch by key the keyboard goes along to the first task of the sheet: left behind in a sheet out of view, typing would go there. */
  function keyboardTo(id) {
    const sheet = sheetOf(id);
    const active = document.activeElement;
    if (active && active.closest && active.closest('.term') && !active.closest(`.sheet[data-sheet="${CSS.escape(id)}"]`)) active.blur();
    for (const row of sheet ? sheet.rows : []) {
      const rec = cols.get(row.id);
      if (!rec || rec.stopped) continue;
      if (rec.term && rec.term.textarea) { rec.term.textarea.focus({ preventScroll: true }); return; }
      const key = frontOf(row);
      if (key) { wantFocus = key; return; }
    }
  }
  const sideSecOf = id => { const i = state.sheets.findIndex(s => s.id === id); return app.querySelectorAll('.sec')[i] || null; };

  function onScroll() {
    if (!strip || !state.sheets.length) return;
    const i = Math.round(strip.scrollLeft / Math.max(1, strip.clientWidth));
    const all = screens();
    const sc = all[Math.max(0, Math.min(all.length - 1, i))];
    // A screen with two sheets: the one that was open stays the open one.
    if (sc && !scrolling && !sc.some(s => s.id === visible)) setVisible(sc[0].id);
  }

  // ---------------------------------------------------------------- terminals
  let cell = null;
  /** The ground of a terminal: the pane with the same very light tint of its sheet's colour as the page gives the sheet (6 %). */
  function ground(hex, tint = 0.06) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#191b20';
    const c = parseInt(m[1], 16), base = [0x19, 0x1b, 0x20];
    return '#' + base.map((b, i) => Math.round(b * (1 - tint) + ((c >> (16 - 8 * i)) & 255) * tint).toString(16).padStart(2, '0')).join('');
  }
  function theme(hex, tint) {
    const css = getComputedStyle(document.body);
    // The board is dark whatever the editor's theme: the colours of a light theme would be dark text on this dark ground.
    const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
    const v = (name, fallback) => ((!light && css.getPropertyValue(name).trim()) || fallback);
    const t = { background: ground(hex, tint), foreground: v('--vscode-terminal-foreground', '#c9ccd3'), cursor: v('--vscode-terminalCursor-foreground', '#c9ccd3'), selectionBackground: v('--vscode-terminal-selectionBackground', '#3a4150') };
    for (const c of ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White']) {
      const a = v('--vscode-terminal-ansi' + c, ''); if (a) t[c.toLowerCase()] = a;
      const b = v('--vscode-terminal-ansiBright' + c, ''); if (b) t['bright' + c] = b;
    }
    return t;
  }
  function font() { return { fontFamily: (state && state.font && state.font.family) || 'Menlo, Consolas, monospace', fontSize: (state && state.font && state.font.size) || 13, lineHeight: (state && state.font && state.font.lineHeight) || 1.2 }; }

  function size(rec) {
    const term = rec.term;
    const core = term && term._core;
    const dims = core && core._renderService && core._renderService.dimensions && core._renderService.dimensions.css && core._renderService.dimensions.css.cell;
    const box = rec.host.getBoundingClientRect();
    const w = box.width - 22, h = box.height - 12;
    const cw = dims && dims.width ? dims.width : (cell ? cell.w : 8), ch = dims && dims.height ? dims.height : (cell ? cell.h : 16);
    return { cols: Math.max(2, Math.floor(w / cw)), rows: Math.max(2, Math.floor(h / ch)) };
  }
  function fit(rec) {
    if (!rec.term) return;
    const { cols: c, rows: r } = size(rec);
    if (c !== rec.term.cols || r !== rec.term.rows) {
      rec.term.resize(c, r);
      post({ type: 'resize', viewId: rec.viewId, cols: c, rows: r });
    }
  }
  function fitAll() { for (const rec of cols.values()) if (rec.term) fit(rec); }

  function showStopped(rec, text) {
    rec.stoppedText = text;
    rec.host.replaceChildren(el('div', 'waiting', text));
  }

  function attach(rec) {
    if (rec.attached || rec.stopped || rec.held || !rec.key || !window.Terminal || !rec.host.isConnected) return;
    if (rec.hideTimer) { clearTimeout(rec.hideTimer); rec.hideTimer = null; }
    const term = new window.Terminal({ ...font(), theme: theme(rec.colorHex, rec.tint), cursorBlink: true, allowProposedApi: true, scrollback: 2000, macOptionIsMeta: false, drawBoldTextInBrightColors: false, minimumContrastRatio: 1 });
    rec.host.replaceChildren();
    term.open(rec.host);
    try { if (window.Unicode11Addon) { term.loadAddon(new window.Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = '11'; } } catch { /* optional */ }
    try {
      if (window.WebglAddon && state && state.gpu) {
        const gl = new window.WebglAddon.WebglAddon();
        gl.onContextLoss(() => { try { gl.dispose(); } catch { /* gone */ } });
        term.loadAddon(gl);
        rec.webgl = gl;
      }
    } catch { rec.webgl = null; }
    rec.term = term;
    rec.attached = true;
    const key = rec.key;
    const viewId = WIN() + ':' + rec.groupId + ':' + (++viewSeq);      // the window in front: the views of two pages never share an id
    rec.viewId = viewId;
    byView.set(viewId, rec);
    // Shift+Enter (and Option+Enter) is a new line in Claude Code: the sequence its own terminal setup sends.
    term.attachCustomKeyEventHandler(e => {
      if (e.type === 'keydown' && e.key === 'Enter' && (e.shiftKey || e.altKey) && !e.metaKey && !e.ctrlKey) { post({ type: 'input', viewId, data: '\x1b\r' }); e.preventDefault(); return false; }
      // Windows: Ctrl+C (or Ctrl+Shift+C) with text selected copies it; without a selection Ctrl+C stops the program, as in any terminal.
      if (!IS_MAC && e.type === 'keydown' && e.ctrlKey && !e.altKey && !e.metaKey && (e.key || '').toLowerCase() === 'c' && term.hasSelection()) {
        const text = term.getSelection();
        try { navigator.clipboard.writeText(text).catch(() => document.execCommand('copy')); } catch { document.execCommand('copy'); }
        term.clearSelection();
        e.preventDefault();
        return false;
      }
      // Windows: Ctrl+V (or Ctrl+Shift+V) pastes. Left to the browser, which hands the text to the terminal;
      // the key itself would reach the agent as a control code (Claude Code reads that as "paste an image").
      if (!IS_MAC && e.ctrlKey && !e.altKey && !e.metaKey && (e.key || '').toLowerCase() === 'v') return false;
      return true;
    });
    term.onData(data => post({ type: 'input', viewId, data }));
    term.onBinary(data => post({ type: 'input', viewId, data }));
    term.textarea && term.textarea.addEventListener('focus', () => { select(rec.groupId); if (state.activeKey !== key) post({ type: 'focusSession', key }); });
    const { cols: c, rows: r } = size(rec);
    term.resize(c, r);
    post({ type: 'attach', viewId, key, cols: c, rows: r });
    rec.ro = new ResizeObserver(() => { clearTimeout(rec.fitTimer); rec.fitTimer = setTimeout(() => fit(rec), 40); });
    rec.ro.observe(rec.host);
    if (wantFocus === key) { wantFocus = null; setTimeout(() => term.focus(), 30); }
  }

  function detach(rec) {
    if (rec.hideTimer) { clearTimeout(rec.hideTimer); rec.hideTimer = null; }
    if (!rec.attached) return;
    post({ type: 'detach', viewId: rec.viewId });
    byView.delete(rec.viewId);
    rec.viewId = null;
    rec.attached = false;
    if (rec.ro) { rec.ro.disconnect(); rec.ro = null; }
    try { rec.term && rec.term.dispose(); } catch { /* gone */ }
    rec.term = null;
    rec.webgl = null;
    rec.host.replaceChildren();
  }

  /** The terminals of the screen in view are attached; the others let go a little later (swiping back is cheap). */
  function attachVisible() {
    for (const rec of cols.values()) {
      if (inView(rec.sheetId)) attach(rec);
      else if (rec.attached && !rec.hideTimer) rec.hideTimer = setTimeout(() => { rec.hideTimer = null; if (!inView(rec.sheetId)) detach(rec); }, 4000);
    }
  }

  // ---------------------------------------------------------------- the party when something is finished
  // Confetti from the round that was pressed, a card with the count of today, the combo and the XP bar, and a
  // short chord. Both live outside #app, so a redraw never takes them away. The score itself is kept by the editor.
  const CHEERS = ['Weer eentje!', 'Lekker bezig!', 'Die is binnen!', 'Strak werk!', 'Kassa!', 'Op dreef!', 'Knap gedaan!', 'Afgevinkt!', 'Hop, klaar!'];
  const ON_FIRE = ['Niet te stoppen!', 'On fire!', 'Wat een tempo!', 'Combo-koning!'];
  const CONFETTI = ['#ffd166', '#ff8fab', '#8f84d8', '#6fb3c2', '#5cb88a', '#cf9a6b', '#ffffff', '#f4a261'];
  const calm = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let cheerNode = null, cheerTimer = null, audio = null;
  const pick = list => list[Math.floor(Math.random() * list.length)];

  function originOf(id) {
    const q = id ? CSS.escape(id) : null;
    const n = q && (app.querySelector(`.rowwrap[data-group="${q}"] .round, .rowwrap[data-todo="${q}"] .round`) || app.querySelector(`.col[data-group="${q}"] .colhead`));
    const b = n ? n.getBoundingClientRect() : null;
    return b && b.width ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : { x: window.innerWidth / 2, y: 90 };
  }

  function confetti(from, big) {
    const canvas = el('canvas', 'confetti');
    const dpr = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * dpr; canvas.height = window.innerHeight * dpr;
    document.body.append(canvas);
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    const parts = [];
    const burst = (x, y, n, angle, spread, speed) => {
      for (let i = 0; i < n; i++) {
        const a = angle + (Math.random() - 0.5) * spread, v = speed * (0.45 + Math.random() * 0.75);
        parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.35, w: 5 + Math.random() * 6, h: 3 + Math.random() * 5,
          c: pick(CONFETTI), shape: Math.random() < 0.18 ? 'dot' : Math.random() < 0.12 ? 'star' : 'bit', life: 1500 + Math.random() * 900, wob: Math.random() * 10 });
      }
    };
    burst(from.x, from.y, big ? 170 : 110, -Math.PI / 2, Math.PI * 0.9, big ? 15 : 12);
    if (big) setTimeout(() => { burst(0, window.innerHeight, 90, -Math.PI / 3, 0.7, 19); burst(window.innerWidth, window.innerHeight, 90, -Math.PI * 2 / 3, 0.7, 19); }, 380);
    const t0 = performance.now();
    const star = (x, y, r) => { g.beginPath(); for (let i = 0; i < 10; i++) { const a = (i * Math.PI) / 5, d = i % 2 ? r * 0.45 : r; g.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d); } g.closePath(); g.fill(); };
    const frame = now => {
      const t = now - t0;
      g.clearRect(0, 0, canvas.width, canvas.height);
      let alive = 0;
      for (const p of parts) {
        const age = t - (p.born ??= t);
        if (age > p.life) continue;
        alive++;
        p.vy += 0.32; p.vx *= 0.985; p.vy *= 0.985; p.x += p.vx + Math.sin((age + p.wob * 100) / 120) * 0.6; p.y += p.vy; p.r += p.vr;
        g.globalAlpha = Math.max(0, Math.min(1, (p.life - age) / 400));
        g.fillStyle = p.c;
        g.save(); g.translate(p.x, p.y); g.rotate(p.r);
        if (p.shape === 'dot') { g.beginPath(); g.arc(0, 0, p.h / 1.6, 0, Math.PI * 2); g.fill(); }
        else if (p.shape === 'star') star(0, 0, p.w * 0.8);
        else g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)) + 1);
        g.restore();
      }
      if (alive || t < 500) requestAnimationFrame(frame); else canvas.remove();
    };
    requestAnimationFrame(frame);
    setTimeout(() => canvas.remove(), 3200);      // never left behind
  }

  /** A short rising chord (higher with every step of a combo); a fanfare for a level up. Off with werkplek.sound. */
  function chime(kind, combo, levelUp) {
    if (state && state.sound === false) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      const shift = Math.min(Math.max(combo, 1) - 1, 6) * 2;
      const notes = levelUp ? [0, 4, 7, 12, 7, 12, 16, 19, 24] : kind === 'todo' ? [7, 12] : [0, 4, 7, 12];
      const step = levelUp ? 0.075 : 0.065;
      const out = audio.createGain();
      out.gain.value = 0.16;
      out.connect(audio.destination);
      const t0 = audio.currentTime + 0.02;
      notes.forEach((n, i) => {
        for (const [type, mult, vol] of [['triangle', 1, 1], ['sine', 2, 0.35]]) {
          const o = audio.createOscillator(), v = audio.createGain();
          o.type = type; o.frequency.value = 523.25 * mult * Math.pow(2, (n + shift) / 12);
          const t = t0 + i * step, end = t + (i === notes.length - 1 ? 0.7 : 0.22);
          v.gain.setValueAtTime(0.0001, t); v.gain.exponentialRampToValueAtTime(vol, t + 0.012); v.gain.exponentialRampToValueAtTime(0.0001, end);
          o.connect(v); v.connect(out); o.start(t); o.stop(end + 0.05);
        }
      });
    } catch { /* no sound, still a party */ }
  }

  function hideCheer() {
    clearTimeout(cheerTimer);
    const n = cheerNode;
    cheerNode = null;
    if (!n) return;
    n.classList.add('out');
    setTimeout(() => n.remove(), 240);
  }

  function celebrate(m) {
    const quiet = calm();
    if (!quiet) confetti(originOf(m.id), !!m.levelUp);
    chime(m.kind, m.combo, m.levelUp);
    if (cheerNode) { cheerNode.remove(); cheerNode = null; }
    clearTimeout(cheerTimer);
    const card = el('div', 'cheer' + (m.levelUp ? ' levelup' : '') + (quiet ? ' still' : ''));
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    card.title = 'Klik om te sluiten';
    const badge = el('div', 'badge', m.levelUp ? '★' : '✓');
    const body = el('div', 'body');
    body.append(el('div', 'shout', m.levelUp ? 'LEVEL UP!' : m.combo >= 3 ? pick(ON_FIRE) : pick(CHEERS)));
    if (m.title) body.append(el('div', 'what', m.title));
    const chips = el('div', 'chips');
    chips.append(el('span', 'chip nr', '#' + m.count + ' vandaag'));
    if (m.combo > 1) chips.append(el('span', 'chip combo', 'Combo ×' + m.combo));
    chips.append(el('span', 'chip xp', '+' + m.gained + ' XP'));
    body.append(chips);
    const lvl = el('div', 'lvl');
    lvl.append(el('span', 'lname', 'Level ' + m.level), el('span', 'lnum', m.levelXp + ' / ' + m.nextXp + ' XP'));
    const bar = el('div', 'xpbar');
    const fill = el('i');
    bar.append(fill);
    body.append(lvl, bar);
    card.append(badge, body);
    card.addEventListener('click', hideCheer);
    document.body.append(card);
    cheerNode = card;
    // The bar fills from where it was to where it is now; over a level line it fills up, then starts the new level.
    const to = Math.max(0, Math.min(1, m.levelXp / Math.max(1, m.nextXp)));
    const from = m.levelUp ? Math.max(0, Math.min(0.9, 1 - m.gained / Math.max(1, m.nextXp))) : Math.max(0, Math.min(1, (m.levelXp - m.gained) / Math.max(1, m.nextXp)));
    fill.style.width = (quiet ? to : from) * 100 + '%';
    if (!quiet) {
      setTimeout(() => {
        fill.style.width = (m.levelUp ? 100 : to * 100) + '%';
        if (m.levelUp) setTimeout(() => { fill.classList.add('reset'); fill.style.width = '0%'; requestAnimationFrame(() => requestAnimationFrame(() => { fill.classList.remove('reset'); fill.style.width = to * 100 + '%'; })); }, 800);
      }, 280);
    }
    cheerTimer = setTimeout(hideCheer, m.levelUp ? 3600 : 2600);
  }

  // ---------------------------------------------------------------- drawing
  function draw() {
    if (!state) return;
    if (drag || sizing) { pending = true; return; }
    shape = shapeOf(state);
    const focused = document.activeElement;
    const keepTerm = focused && focused.closest && focused.closest('.term') ? focused : null;
    const scrollLeft = strip ? strip.scrollLeft : 0;
    const sideScroll = app.querySelector('.side .scroll');
    const sideTop = sideScroll ? sideScroll.scrollTop : 0;
    // A sheet with more columns than fit: where the owner scrolled it stays (a redraw makes its row of columns anew).
    const colsLeft = new Map([...app.querySelectorAll('.sheet')].map(n => [n.dataset.sheet, n.querySelector('.cols')]).filter(([, c]) => c && c.scrollLeft > 0).map(([id, c]) => [id, c.scrollLeft]));
    const finderSel = finder ? [finder.selectionStart, finder.selectionEnd] : [0, 0];

    if (!visible || !sheetOf(visible)) {
      visible = state.activeSheet && sheetOf(state.activeSheet) ? state.activeSheet : (state.sheets[0] ? state.sheets[0].id : null);
      // Another sheet than the extension thinks (the open one went to the other window, or was closed): it is told,
      // or the next new task would land on the sheet that left.
      if (visible && visible !== state.activeSheet) post({ type: 'show', sheetId: visible });
    }
    const side = sideHidden ? null : drawSide();
    const main = el('main', 'main');
    if (state.barOn) main.append(drawBar());
    else { const float = sideToggle(); float.classList.add('float'); main.append(float); main.classList.add('nobar'); }
    strip = el('div', 'strip');
    strip.addEventListener('scroll', () => { clearTimeout(onScroll.t); onScroll.t = setTimeout(onScroll, 80); }, { passive: true });
    if (!state.sheets.length) {
      const empty = el('div', 'empty');
      empty.append(el('h2', '', WIN() === '2' ? 'Het 2e venster' : 'Nog geen werkbladen'), btn('big', '＋ Sessie starten', 'Een losse sessie', () => post({ type: 'newGroup', sheetId: null })));
      if (WIN() === '2') empty.append(el('small', '', 'Rechtsklik in het hoofdvenster op een werkblad → Openen in nieuw venster, of sleep een werkblad hierheen.'));
      if (state.fresh.length) {
        const list = el('div', 'list');
        list.append(el('small', '', 'of start een taak van vandaag:'));
        for (const t of state.fresh.slice(0, 8)) { const b = btn('', '', 'Sessie starten: ' + t.title, () => post({ type: 'startTask', id: t.id, sheetId: null, before: null })); b.append(icon('new'), el('span', '', t.title)); list.append(b); }
        empty.append(list);
      }
      strip.append(empty);
    } else for (const sc of screens()) {
      const screen = el('div', 'screen' + (sc.length > 1 ? ' multi' : ''));
      const nodes = sc.map(sheetNode);
      // Sheets side by side: as wide as the owner dragged them (when every one of them has a share), else by their number of tasks.
      const shares = sc.length > 1 && state.screens ? state.screens[sc[0].screen] : null;
      if (shares && sc.every(x => shares[x.id] > 0)) nodes.forEach((n, i) => { n.style.flexGrow = String(shares[sc[i].id] * 100); });
      nodes.forEach((n, i) => { if (i) screen.append(sheetGutter(screen, nodes[i - 1], n, sc[0].screen)); screen.append(n); });
      strip.append(screen);
    }
    main.append(strip);
    const barTabs = main.querySelector('.bar .tabs');

    // Columns of tasks that are gone let go of their terminal.
    const live = new Set(state.sheets.flatMap(s => s.rows.map(r => r.id)));
    const known = new Set([...live, ...(state.todos || []).flatMap(t => [t.id, t.groupId])]);
    // (A todo that was being ticked off stays while the list of today is still empty: right after a reload Todoist was not read yet.)
    for (const [id, wait] of [...finishing]) if (!known.has(id) && !(wait.type === 'tickTodo' && !(state.todos || []).length)) stopFinish(id);
    for (const [id, rec] of cols) if (!live.has(id)) { detach(rec); cols.delete(id); }
    for (const rec of cols.values()) if (rec.stopped && rec.key && !rec.host.querySelector('.waiting')) showStopped(rec, rec.stoppedText);

    if (side) app.replaceChildren(side, main); else app.replaceChildren(main);
    const ns = app.querySelector('.side .scroll');
    if (ns) ns.scrollTop = sideTop;
    for (const [id, left] of colsLeft) { const c = app.querySelector(`.sheet[data-sheet="${CSS.escape(id)}"] .cols`); if (c) c.scrollLeft = left; }
    if (focused && focused === newTodo && newTodo.isConnected) newTodo.focus();
    if (focused && focused === finder && finder.isConnected) { const a = finderSel[0], b = finderSel[1]; finder.focus(); try { finder.setSelectionRange(a, b); } catch { /* fine */ } }
    // Keep the strip where it was; a sheet that moved in the list is followed.
    const idx = visible ? screenIndex(visible) : -1;
    strip.scrollLeft = idx >= 0 ? idx * strip.clientWidth : scrollLeft;
    attachVisible();
    // Without preventScroll the browser scrolls the strip back to a terminal of a sheet that is no longer in view.
    if (keepTerm && keepTerm.isConnected && inView(keepTerm.closest('.sheet') && keepTerm.closest('.sheet').dataset.sheet)) keepTerm.focus({ preventScroll: true });
    // Tabs that do not fit on top fade out at the right: there is more (scroll sideways over them).
    if (barTabs) {
      const more = () => barTabs.classList.toggle('more', barTabs.scrollLeft + barTabs.clientWidth < barTabs.scrollWidth - 2);
      more();
      barTabs.addEventListener('scroll', more, { passive: true });
      const on = barTabs.querySelector('.tab.on');
      if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    requestAnimationFrame(fitAll);
  }

  // ---------------------------------------------------------------- messages
  let drawn = '';
  let shape = '';
  /** Everything that decides what is on screen, except the statuses: when only a status changed, nothing is redrawn. */
  const shapeOf = s => JSON.stringify({ ...s, activeKey: null, todos: (s.todos || []).map(t => ({ ...t, status: t.status === 'done' ? 'done' : '' })), sheets: s.sheets.map(x => ({ ...x, waiting: null, rows: x.rows.map(r => ({ ...r, status: r.status === 'done' ? 'done' : '', colorHex: r.colorHex, sessions: r.sessions.map(y => ({ ...y, status: null })) })) })) });
  function patchStatus() {
    const groupStatus = new Map(), sessionStatus = new Map(), colorOf = new Map();
    for (const sh of state.sheets) for (const r of sh.rows) { groupStatus.set(r.id, r.status); colorOf.set(r.id, r.colorHex); for (const x of r.sessions) { sessionStatus.set(x.key, x.status); colorOf.set(x.key, sh.colorHex); } }
    // A todo whose task stands in another window: its sign in the todo list follows too.
    for (const t of state.todos || []) if (t.groupId && !groupStatus.has(t.groupId)) groupStatus.set(t.groupId, t.status);
    for (const n of app.querySelectorAll('.ic[data-g]')) { const st = groupStatus.get(n.dataset.g); if (st) { n.className = 'ic ' + STATUS_ICON[st]; } }
    for (const n of app.querySelectorAll('.ic[data-s]')) {
      const st = sessionStatus.get(n.dataset.s);
      if (!st) continue;
      n.className = 'ic ' + SESSION_ICON[st];
      n.style.color = st === 'waiting' || st === 'running' ? colorOf.get(n.dataset.s) : '';
    }
    for (const n of app.querySelectorAll('.you[data-w]')) { const sh = sheetOf(n.dataset.w); n.hidden = !(sh && sh.waiting); }
    for (const n of app.querySelectorAll('.rowwrap[data-group]')) { const f = rowOf(n.dataset.group); n.classList.toggle('cur', !!f && f.row.sessions.length === 1 && f.row.sessions[0].key === state.activeKey); }
    for (const n of app.querySelectorAll('.sess')) { const i = n.querySelector('.ic[data-s]'); n.classList.toggle('cur', !!i && i.dataset.s === state.activeKey); }
    markCur();
  }
  window.render = next => {
    const encoded = JSON.stringify(next);
    if (encoded === drawn) return;
    drawn = encoded;
    state = next;
    // Remembered with the page: the editor brings a restored page back in the right window.
    if ((vscode.getState() || {}).win !== WIN()) vscode.setState({ ...(vscode.getState() || {}), win: WIN() });
    if (state.front) for (const [g, k] of Object.entries(state.front)) if (!front.has(g)) front.set(g, k);
    const nextShape = shapeOf(next);
    if (nextShape === shape && !drag) { patchStatus(); return; }
    shape = nextShape;
    draw();
  };
  /** The extension asks to show a sheet (and to give a session the keyboard). The tab in front changes first, then the strip moves. */
  function reveal(m) {
    if (m.focusKey) {
      const found = sessionOf(m.focusKey);
      if (found) {
        // The extension keeps the tab in front too (Cmd+W is about that one): it hears of a change made here.
        if (frontOf(found.row) !== m.focusKey) post({ type: 'front', groupId: found.row.id, key: m.focusKey });
        front.set(found.row.id, m.focusKey); keep(); wantFocus = m.focusKey;
        const rec = cols.get(found.row.id);
        if (rec) rec.stopped = false;       // asked for on purpose: it may start
      }
    }
    draw();
    if (m.sheetId) showSheet(m.sheetId);
    if (m.focusKey) {
      const found = sessionOf(m.focusKey);
      const rec = found && cols.get(found.row.id);
      if (rec && rec.term && rec.key === m.focusKey) { wantFocus = null; setTimeout(() => rec.term && rec.term.focus(), 60); }
    }
  }

  // Cmd+W closes the session that has the keyboard, like its cross (an empty task goes itself); it never closes
  // the board. Cmd+T starts a session in the selected task, as a new tab. Caught here, before the editor sees
  // the key: the page knows which task the keyboard is in.
  window.addEventListener('keydown', e => {
    const k = (e.key || '').toLowerCase();
    // On Windows Ctrl takes the place of Cmd; with Shift where a terminal needs the plain key (Ctrl+E, Ctrl+F, Ctrl+W, Ctrl+T).
    // Cmd+1 … Cmd+8 open the sheet with that number (in the order of the side bar); Cmd+9 the last one, as in a browser.
    const nr = /^Digit[1-9]$/.test(e.code || '') ? Number(e.code.slice(5)) : 0;
    // Cmd+E opens or closes the side bar. The editor may see the key as well: it asks, and toggles once.
    if (e.code === 'KeyE' && mod(e, true)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) post({ type: 'toggleSide' });
      return;
    }
    // Cmd+F: search a session.
    if (e.code === 'KeyF' && mod(e, true)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      focusFinder();
      return;
    }
    if (nr && mod(e, false)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const sheet = state && state.sheets.length ? (nr === 9 ? state.sheets[state.sheets.length - 1] : state.sheets[nr - 1]) : null;
      if (sheet) { showSheet(sheet.id); keyboardTo(sheet.id); }
      return;
    }
    if (!mod(e, true) || (k !== 'w' && k !== 't')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    const at = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.col') : null;
    // Only what is on screen is meant: the session that last had the keyboard may stand on a sheet that was left since.
    const last = state && state.activeKey ? sessionOf(state.activeKey) : null;
    const on = last && inView(last.sheet.id) ? last : null;
    const groupId = (at && at.dataset.group) || (selected && state && rowOf(selected) ? selected : null) || (on ? on.row.id : null);
    if (k === 't') { post({ type: 'addSession', id: groupId, by: 'key' }); return; }
    const rec = groupId ? cols.get(groupId) : null;
    post({ type: 'closeSession', key: rec ? rec.key : (on ? state.activeKey : null), by: 'key' });
  }, true);

  window.addEventListener('message', event => {
    const m = event.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'state') { window.render(m); if (pendingReveal) { const r = pendingReveal; pendingReveal = null; reveal(r); } }
    else if (m.type === 'data') { const rec = byView.get(m.viewId); if (rec && rec.term && rec.viewId === m.viewId) rec.term.write(m.data); }
    else if (m.type === 'ended' || m.type === 'failed') {
      // A view that ended: its session stopped (/exit, exit) or could not start. It comes back only on a click.
      const rec = byView.get(m.viewId);
      if (rec && rec.viewId === m.viewId) {
        detach(rec);
        rec.stopped = true;
        showStopped(rec, m.type === 'failed' ? (m.message || 'Deze sessie kon niet starten.') + ' Klik om het opnieuw te proberen.' : 'Sessie gestopt. Klik om hem te hervatten.');
      }
    } else if (m.type === 'hold') {
      // Its process is being replaced (another account): the terminal lets go and waits, with why.
      for (const rec of cols.values()) {
        if (rec.key !== m.key) continue;
        detach(rec);
        rec.stopped = false;
        rec.held = true;
        rec.host.replaceChildren(el('div', 'waiting', m.text || 'Even geduld…'));
      }
    } else if (m.type === 'release') {
      // The new process runs: the terminal opens on it, the keyboard stays where it was.
      for (const rec of cols.values()) {
        if (rec.key !== m.key || !rec.held) continue;
        rec.held = false;
        rec.host.replaceChildren();
        if (state && state.activeKey === rec.key) wantFocus = rec.key;
        if (inView(rec.sheetId)) attach(rec);
      }
    } else if (m.type === 'celebrate') {
      celebrate(m);
    } else if (m.type === 'toggleSide') {
      toggleSide();
    } else if (m.type === 'finishing') {
      // The owner said yes to the warning: ten seconds to take it back, then the task is finished.
      if (typeof m.id !== 'string' || finishing.has(m.id)) return;
      armFinish(m.id, 'finishNow', Date.now());
      draw();
    } else if (m.type === 'reveal') {
      if (!state) pendingReveal = m; else reveal(m);
    } else if (m.type === 'font') { state = { ...state, font: m.font }; for (const rec of cols.values()) if (rec.term) { Object.assign(rec.term.options, font()); fit(rec); } }
  });
  window.addEventListener('resize', () => { if (strip && visible) strip.scrollLeft = Math.max(0, screenIndex(visible)) * strip.clientWidth; fitAll(); });
  // A theme change in the editor: the terminals follow.
  new MutationObserver(() => { for (const rec of cols.values()) if (rec.term) rec.term.options.theme = theme(rec.colorHex, rec.tint); }).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  if (saved.sideW) document.documentElement.style.setProperty('--side-w', saved.sideW);
  post({ type: 'ready' });
  // What was being finished when the page went away: the rest of its ten seconds, or at once when they passed.
  for (const f of Array.isArray(saved.finishing) ? saved.finishing : []) {
    if (f && typeof f.id === 'string' && (f.type === 'finishNow' || f.type === 'tickTodo') && !finishing.has(f.id)) armFinish(f.id, f.type, Number(f.at) || 0);
  }
})();
