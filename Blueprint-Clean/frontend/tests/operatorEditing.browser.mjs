import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = 'http://127.0.0.1:4173/MAB-Path-Editor/';
const program = 'G21 G90\r\nG00 X10 Y10\r\nM3\nG01 X20 Y20\r\nG01 X0 Y0\r\nM30';
const inserted = program.replace('M3\n', 'M3\nG01 X15 Y15\n');
const corrected = inserted.replace('G01 X0 Y0\r\n', '');
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {}) });
try {
  for (const width of [1100, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width < 500, isMobile: width < 500, acceptDownloads: true });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === 'http://127.0.0.1:4173' && url.pathname === '/MAB-Path-Editor/path') {
        return route.fulfill({ response: await route.fetch({ url: root + 'path.html' }) });
      }
      if (url.pathname === '/api/auth/me') {
        const headers = {
          'access-control-allow-origin': 'http://127.0.0.1:4173',
          'access-control-allow-headers': 'authorization',
          'access-control-allow-methods': 'GET, OPTIONS',
        };
        return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers }) : route.fulfill({ headers, json: { id: 'local', email: 'fixture@example.invalid', username: 'Fixture', is_premium: true } });
      }
      return url.hostname === '127.0.0.1' || url.protocol === 'blob:' ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      if (location.hostname !== '127.0.0.1') return;
      sessionStorage.setItem('authToken', 'local-browser-fixture');
      sessionStorage.setItem('user', JSON.stringify({ id: 'local', email: 'fixture@example.invalid', username: 'Fixture', is_premium: true }));
    });
    await page.goto(root + 'path?checkout=cancel');
    await page.getByText('Premium access confirmed. Copy and export are unlocked.', { exact: true }).waitFor();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Import CNC File/ }).click();
    await (await chooser).setFiles({ name: 'operator.nc', mimeType: 'text/plain', buffer: Buffer.from(program) });
    const exportSource = async () => {
      const download = page.waitForEvent('download');
      await page.getByText('Export', { exact: true }).click();
      const chunks = [];
      for await (const chunk of await (await download).createReadStream()) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    };
    assert.equal(await exportSource(), program);
    const activate = async locator => width < 500 ? locator.tap() : locator.click();
    // User-reported regression: delete the selected physical line first, with
    // a focused edit field; exercise real touch activation on the mobile run.
    await activate(page.getByText('5. G01 X0 Y0', { exact: true }));
    await page.getByLabel('Source X', { exact: true }).fill('0');
    await activate(page.getByTestId('delete-source-line'));
    await page.getByText('Deleted source line 5. 5 lines remaining. Undo is available.', { exact: true }).waitFor();
    assert.equal(await page.getByText('5. G01 X0 Y0', { exact: true }).count(), 0);
    await page.getByText('5. M30', { exact: true }).waitFor();
    assert.equal(await exportSource(), program.replace('G01 X0 Y0\r\n', ''));
    await activate(page.getByText('Undo', { exact: true }));
    await page.getByText('5. G01 X0 Y0', { exact: true }).waitFor();
    assert.equal(await exportSource(), program);
    await page.getByText('3. M3', { exact: true }).click();
    await page.getByText('Add Line', { exact: true }).click();
    await page.getByText(/Guided preview unavailable: M3/).waitFor();
    await page.getByRole('radio', { name: /Lead-in/ }).click();
    await page.getByLabel('G-code to insert', { exact: true }).fill('G01 X15 Y15');
    await page.getByRole('button', { name: 'Insert source line', exact: true }).click();
    await page.getByText('4. G01 X15 Y15', { exact: true }).waitFor();
    assert.equal(await exportSource(), inserted);
    await page.getByText('6. G01 X0 Y0', { exact: true }).click();
    await page.getByText('Selected line: 6', { exact: true }).waitFor();
    await activate(page.getByRole('button', { name: 'Delete Line', exact: true }));
    await page.getByText('Deleted source line 6. 6 lines remaining. Undo is available.', { exact: true }).waitFor();
    await page.getByText('6. M30', { exact: true }).waitFor();
    assert.equal(await exportSource(), corrected);
    await page.getByText('Undo', { exact: true }).click();
    await page.getByText('6. G01 X0 Y0', { exact: true }).waitFor();
    assert.equal(await exportSource(), inserted);
    await page.getByText('Undo', { exact: true }).click();
    await page.getByText('Selected line: 3', { exact: true }).waitFor();
    assert.equal(await exportSource(), program);
    await page.getByRole('button', { name: 'Edit source line', exact: true }).click();
    await page.getByLabel('Source G-code line', { exact: true }).fill('M123');
    await page.getByRole('button', { name: 'Apply source line', exact: true }).click();
    await page.getByText('3. M123', { exact: true }).waitFor();
    assert.equal(await exportSource(), program.replace('M3\n', 'M123\n'));
    await page.getByText('Undo', { exact: true }).click();
    assert.equal(await exportSource(), program);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);
    await page.close();
    console.log(`Operator editing, undo, exact export and responsive layout passed at ${width}px.`);
  }
} finally { await browser.close(); }
