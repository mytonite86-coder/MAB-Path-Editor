import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = 'http://127.0.0.1:4173/MAB-Path-Editor/';
const source = 'G21 G90\nG0 X0 Y0\nG1 X10\nM30\n';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ acceptDownloads: true });
  let offline = false;
  let validations = 0;
  let releases = 0;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/classroom/')) {
      const headers = {
        'access-control-allow-origin': 'http://127.0.0.1:4173',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'POST, OPTIONS',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const action = url.pathname.split('/').at(-1);
      const body = route.request().postDataJSON();
      if (offline) return route.abort();
      if (action === 'challenge') {
        assert.deepEqual(body, { code: 'CLASSROOM-BROWSER-FIXTURE', seat: 2 });
        return route.fulfill({ headers, json: { key: 'classroom-test-key' } });
      }
      assert.equal(body.key, 'classroom-test-key');
      if (action === 'validate') validations += 1;
      if (action === 'release') releases += 1;
      return route.fulfill({ headers, json: { seat: 2, capacity: 4, valid_until: new Date(Date.now() + 60_000).toISOString() } });
    }
    return url.hostname === '127.0.0.1' || url.protocol === 'blob:' ? route.continue() : route.abort();
  });
  await page.goto(root);
  await page.getByRole('button', { name: 'Classroom seat', exact: true }).click();
  await page.getByLabel('Classroom license code', { exact: true }).fill('classroom-browser-fixture');
  await page.getByLabel('Seat number', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Activate seat', exact: true }).click();
  await page.getByText('Classroom seat 2 of 4', { exact: true }).waitFor();

  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Import CNC File/ }).click();
  await (await picker).setFiles({ name: 'classroom.nc', mimeType: 'text/plain', buffer: Buffer.from(source) });
  await page.getByText('4. M30', { exact: true }).waitFor();
  offline = true;
  const downloadButton = page.getByText('Export', { exact: true });
  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  await downloadButton.click();
  await page.getByText('Connect to the classroom service before exporting.', { exact: true }).waitFor();
  assert.equal(downloads, 0);

  offline = false;
  const download = page.waitForEvent('download');
  await downloadButton.click();
  const stream = await (await download).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), source);
  assert.equal(validations, 1);
  offline = true;
  await page.getByRole('button', { name: 'Sign out of classroom seat', exact: true }).click();
  await page.getByText(/Sign-out could not be confirmed/).waitFor();
  offline = false;
  await page.getByRole('button', { name: 'Retry classroom sign-out', exact: true }).click();
  await page.getByRole('button', { name: 'Classroom seat', exact: true }).waitFor();
  assert.equal(releases, 1);
  console.log('Classroom browser activation, online export and sign-out retry passed');
} finally {
  await browser.close();
}
