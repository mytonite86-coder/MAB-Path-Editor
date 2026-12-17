import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = 'http://127.0.0.1:4173/MAB-Path-Editor/';
const program = 'G21 G90\nG0 X0 Y0\nG1 X10\nY10\nX0\nY0\nG0 X14 Y0\nG1 X24\nY10\nX14\nY0\nM30\n';

const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1100, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, acceptDownloads: true });
    let premium = true;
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
        return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers })
          : route.fulfill({ headers, json: {
            id: 'local', email: 'fixture@example.invalid', username: 'Fixture', is_premium: premium,
          } });
      }
      return url.hostname === '127.0.0.1' || url.protocol === 'blob:' ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      if (location.hostname !== '127.0.0.1') return;
      sessionStorage.setItem('authToken', 'local-browser-fixture');
      sessionStorage.setItem('user', JSON.stringify({ id: 'local', email: 'fixture@example.invalid',
        username: 'Fixture', is_premium: true }));
    });
    await page.goto(root + 'path?checkout=cancel');
    await page.getByText('Path Edit', { exact: true }).waitFor();
    await page.getByText('Premium access confirmed. Copy and export are unlocked.', { exact: true }).waitFor();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Import CNC File/ }).click();
    await (await chooser).setFiles({ name: 'checker.nc', mimeType: 'text/plain', buffer: Buffer.from(program) });
    await page.getByRole('button', { name: 'Open educational checker' }).click();
    const run = () => page.getByRole('button', { name: 'Run checks' }).click();
    const flag = page.getByText('FLAG · Part spacing', { exact: true });
    const passes = page.getByText('PASS · Part spacing', { exact: true });

    await run();
    await page.getByText('PASS · Path closure', { exact: true }).first().waitFor();
    await page.getByText('UNVERIFIABLE · Part spacing', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Millimeters' }).click();
    await page.getByLabel('Plate thickness (mm)', { exact: true }).fill('5');
    await page.getByRole('button', { name: 'Finished edges' }).click();
    await run();
    await flag.waitFor();
    await page.locator('[data-testid^="checker-warning-"]').first().waitFor();
    const overflowing = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflowing, false, 'horizontal overflow at width ' + width);

    const exported = page.waitForEvent('download');
    await page.getByText('Export', { exact: true }).click();
    const stream = await (await exported).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), program);

    if (width === 1100) {
      await page.getByRole('button', { name: 'Torch centerlines' }).click();
      await page.getByRole('button', { name: 'Show process and contour inputs' }).click();
      await page.getByLabel('Manual kerf override (mm)', { exact: true }).fill('0.5');
      await page.getByLabel('First exterior start line', { exact: true }).fill('3');
      await page.getByLabel('Second exterior start line', { exact: true }).fill('8');
      await run();
      await flag.waitFor();
      await page.getByLabel('Manual kerf override (mm)', { exact: true }).fill('3');
      await run();
      await passes.waitFor();
      await page.getByRole('button', { name: 'Inches', exact: true }).click();
      await run();
      await passes.waitFor();
      await page.getByRole('button', { name: 'Finished edges' }).click();
      await run();
      await flag.waitFor();
      await page.getByRole('button', { name: 'Show FLAG', exact: true }).click();
      await page.getByRole('button', { name: 'Go to line 3', exact: true }).first().click();
      await page.getByText('Selected line: 3', { exact: true }).waitFor();
      await page.getByLabel('Source X', { exact: true }).fill('8');
      await page.getByText('Apply Changes', { exact: true }).click();
      await flag.waitFor({ state: 'detached' });
      assert.equal(await page.locator('[data-testid^="checker-warning-"]').count(), 0);
      await run();
      await passes.waitFor();
      await page.getByRole('button', { name: 'Go to line 3', exact: true }).first().click();
      await page.getByLabel('Source X', { exact: true }).fill('10');
      await page.getByText('Apply Changes', { exact: true }).click();
      await run();
      await flag.waitFor();
      const restoredExport = page.waitForEvent('download');
      await page.getByText('Export', { exact: true }).click();
      assert.equal((await restoredExport).suggestedFilename(), 'checker.nc');
      const ripChooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: /Import CNC File/ }).click();
      await (await ripChooser).setFiles({ name: 'rip.nc', mimeType: 'text/plain',
        buffer: Buffer.from('G21 G90\nG0 X0 Y0\nG1 X10\nM30\n') });
      await page.getByText('4. M30', { exact: true }).waitFor();
      await page.getByLabel('First cutting line', { exact: true }).fill('3');
      await page.getByRole('button', { name: 'Intentional rip cut', exact: true }).click();
      await page.getByRole('button', { name: 'Save contour evidence', exact: true }).click();
      await page.getByRole('button', { name: 'Remove evidence for line 3', exact: true }).waitFor();
      await run();
      await page.getByText('The open path is a confirmed intentional rip cut.', { exact: true }).waitFor();
    }
    const phoenixProgram = [
      'M19', 'G20', 'G91', 'M36 T1', 'M37 T1', 'G00 X1 Y1',
      'G59 V507 F38', 'G59 V504 F400', 'G43 X0.148', 'G41', 'M07',
      'F85', 'G01 X2', 'Y2', 'X-2', 'Y-2', 'M08', 'G40', 'M02', '',
    ].join('\n');
    const phoenixChooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Import CNC File/ }).click();
    await (await phoenixChooser).setFiles({ name: 'phoenix.nc', mimeType: 'text/plain', buffer: Buffer.from(phoenixProgram) });
    await page.getByText('Recognized Hypertherm Phoenix-style M07 / M08 commands.', { exact: true }).waitFor();
    await page.getByText(/Phoenix cut-chart selection declares 1 in plate/).waitFor();
    await page.getByRole('button', { name: 'Inches', exact: true }).click();
    await page.getByLabel('Plate thickness (in)', { exact: true }).fill('');
    await page.getByRole('button', { name: 'Finished edges' }).click();
    await run();
    await page.getByText('PASS · Path closure', { exact: true }).first().waitFor();
    if (width === 1100) {
      const toggle = page.getByRole('button', { name: 'Show process and contour inputs' });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByText(/Plasma 1 current \(A\) \(V504\) = 400/).waitFor();
      await page.getByText(/programmed kerf 0.148 in/).waitFor();
      await page.getByText(/programmed feed 85 in\/min/).waitFor();
    }
    const phoenixExport = page.waitForEvent('download');
    await page.getByText('Export', { exact: true }).click();
    const phoenixStream = await (await phoenixExport).createReadStream();
    const phoenixChunks = [];
    for await (const chunk of phoenixStream) phoenixChunks.push(chunk);
    assert.equal(Buffer.concat(phoenixChunks).toString(), phoenixProgram);
    let staleDownloads = 0;
    page.on('download', () => { staleDownloads += 1; });
    premium = false;
    await page.getByText('Export', { exact: true }).click();
    await page.waitForURL('**/upgrade');
    assert.equal(staleDownloads, 0);
    console.log('Checker and fresh export authorization passed at ' + width + ' px');
    await page.close();
  }
} finally {
  await browser.close();
}

