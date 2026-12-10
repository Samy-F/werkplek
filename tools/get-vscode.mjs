import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import os from 'node:os'; import path from 'node:path';
const cachePath = path.join(os.homedir(), 'Library/Caches/werkplek-vscode-test');
const version = process.argv[2] || 'stable';
console.log(await downloadAndUnzipVSCode({ version, cachePath }));
