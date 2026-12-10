import * as fs from 'node:fs';
import * as path from 'node:path';

/** The files of xterm.js the page needs, as the editor itself ships them (no copy of our own in the extension). */
const VENDOR: [string, string][] = [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-webgl/lib/addon-webgl.js', 'addon-webgl.js'],
  ['@xterm/addon-unicode11/lib/addon-unicode11.js', 'addon-unicode11.js'],
];

/** Copies xterm.js out of the editor's archive into a folder the page may load from. Again only when the editor changed. */
export function prepareVendor(appRoot: string, target: string, version: string): void {
  const stamp = path.join(target, 'version.txt');
  try { if (fs.readFileSync(stamp, 'utf8') === version && VENDOR.every(([, to]) => fs.existsSync(path.join(target, to)))) return; } catch { /* first time */ }
  fs.mkdirSync(target, { recursive: true });
  for (const [from, to] of VENDOR) {
    try {
      // Temp file + rename: another window that starts at the same time never loads half a file.
      const tmp = path.join(target, `.${to}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, fs.readFileSync(path.join(appRoot, 'node_modules.asar', from)));
      fs.renameSync(tmp, path.join(target, to));
    }
    catch { if (to === 'xterm.js' || to === 'xterm.css') throw new Error(`xterm.js niet gevonden in de editor (${from})`); }
  }
  fs.writeFileSync(`${stamp}.${process.pid}.tmp`, version);
  fs.renameSync(`${stamp}.${process.pid}.tmp`, stamp);
}
