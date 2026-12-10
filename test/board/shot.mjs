import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv[2]; const w = Number(process.argv[3] || 1440), h = Number(process.argv[4] || 860);
const state = JSON.parse(fs.readFileSync(path.join(here, 'state.json'), 'utf8'));
const screens = {
  s1: '\x1b[1m> pas ze allemaal aan in de stijl van /voor\x1b[0m\r\n\r\n\x1b[37m⏺\x1b[0m Ik neem de opbouw van /voor over: kaart bovenaan,\r\n  beloning direct in beeld.\r\n\r\n⏺ Update(Probeer.jsx)\r\n  ⎿ 31 regels gewijzigd\r\n\r\n\x1b[33m✻ Bezig… (1m 12s)\x1b[0m',
  s3: '\x1b[1m> laat hem blauw, passend bij de site\x1b[0m\r\n\r\n⏺ De kaart is nu donkerblauw met nigiri op een plank.\r\n  Vol toont hij "Kaart vol!".\r\n\r\n⏺ Zal ik hem ook op /stempelkaart zetten?\r\n\r\n\x1b[1m> \x1b[0m',
  s6: '\x1b[1m> net wat groter, beloning erop\x1b[0m\r\n\r\n⏺ De kaart staat hoger en is 12% groter; de beloning\r\n  past nu in beeld op de telefoon.\r\n\r\n\x1b[33m✻ Schermafbeeldingen… (24s)\x1b[0m',
};
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, colorScheme: 'dark' })).newPage();
page.on('pageerror', e => console.log('PAGE ERROR', e.message));
page.on('console', m => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
await page.goto(pathToFileURL(path.join(here, 'harness.html')).href);
await page.evaluate(s => { window.__screens = s; window.__noWebgl = true; }, screens);
await page.evaluate(s => window.postMessage(s, '*'), state);
await page.waitForTimeout(700);
await page.screenshot({ path: out });
console.log(JSON.stringify((await page.evaluate(() => window.__posted)).map(m => m.type + (m.key ? ':' + m.key : '') + (m.cols ? ' ' + m.cols + 'x' + m.rows : ''))));
await browser.close();
