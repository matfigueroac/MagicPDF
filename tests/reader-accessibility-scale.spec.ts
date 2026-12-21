import { expect, test } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

test('accessible reader in forced colors with a 500-page PDF', async ({ page, browser }) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= 500; n++)
    pdf.addPage([595, 842]).drawText(`MagicPDF escala ${n}`, { x: 48, y: 770, size: 18, font });
  const buffer = Buffer.from(await pdf.save());
  const cdp = await page.context().newCDPSession(page);
  const system = await browser.newBrowserCDPSession();
  await cdp.send('Performance.enable');
  const memory = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    const heap = metrics.find(metric => metric.name === 'JSHeapUsedSize')?.value;
    const { processInfo } = await system.send('SystemInfo.getProcessInfo');
    const ids = processInfo.filter(proc => proc.type.toLowerCase() === 'renderer').map(proc => proc.id);
    const privateBytes = ids.length && process.platform === 'win32' ? Number((await promisify(execFile)(
      'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum`],
    )).stdout.trim()) : null;
    return { jsHeapMiB: Math.round((heap ?? 0) / 1024 ** 2), rendererPrivateMiB: privateBytes === null ? null : Math.round(privateBytes / 1024 ** 2) };
  };
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/');
  let filename = '';
  const pageText = (n: number) => page.locator(`.page[data-page-number="${n}"] .textLayer`).getByText(`MagicPDF escala ${n}`, { exact: true });
  try {
    const upload = page.waitForResponse(res => res.url().endsWith('/api/upload'));
    const start = performance.now();
    await page.locator('input[type=file]').first().setInputFiles({ name: 'Escala.pdf', mimeType: 'application/pdf', buffer });
    const result = await (await upload).json();
    expect(result.success).toBe(true);
    filename = result.documents[0].filename;
    await expect(pageText(1)).toBeVisible();
    const openMs = Math.round(performance.now() - start);
    const initialMemory = await memory();
    const reader = page.getByRole('region', { name: 'Lectura de Escala.pdf' });
    const number = page.getByRole('spinbutton', { name: 'Número de página' });
    const announcement = page.getByRole('status').filter({ hasText: /^Página \d+ de 500$/ });
    await expect(announcement).toHaveText('Página 1 de 500');
    await expect(reader.locator('.page[data-page-number="1"]')).toMatchAriaSnapshot(`
      - region:
        - text: MagicPDF escala 1
    `);
    await reader.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(reader).toBeFocused();
    await expect(reader).toHaveCSS('outline-style', 'solid');
    await expect(reader.locator('.page').first()).toHaveCSS('filter', 'none');
    const before = await reader.evaluate(el => el.scrollTop);
    const scrollStart = performance.now();
    await reader.press('PageDown');
    await expect(pageText(2)).toBeVisible();
    await expect.poll(() => reader.evaluate(el => el.scrollTop)).toBeGreaterThan(before);
    const scrollMs = Math.round(performance.now() - scrollStart);
    const jumpsMs: Record<number, number> = {};
    for (const n of [100, 250, 500]) {
      const jumpStart = performance.now();
      await number.fill(String(n));
      await expect(pageText(n)).toBeVisible();
      await expect(announcement).toHaveText(`Página ${n} de 500`);
      jumpsMs[n] = Math.round(performance.now() - jumpStart);
    }
    await expect(page.getByRole('button', { name: 'Página siguiente', exact: true })).toBeDisabled();
    const canvases = await reader.locator('canvas').count();
    expect(canvases).toBeLessThan(30);
    await expect(reader.locator('.page[data-page-number="500"] .annotation-overlay')).toHaveCount(1);
    expect(await reader.locator('.annotation-overlay').count()).toBeLessThan(30);
    console.log(JSON.stringify({ pages: 500, pdfBytes: buffer.length, openMs, scrollMs, jumpsMs, canvases, initialMemory, finalMemory: await memory() }));
  } finally {
    if (filename) {
      await page.close();
      await fs.rm(path.join('storage/uploads', filename), { force: true });
    }
  }
});

test('zoom por ráfagas y aviso de OCR al volver a una página sin texto', async ({ page }) => {
  const pdf = await PDFDocument.create();
  pdf.addPage([595, 842]).drawText('Texto digital', { x: 60, y: 720 });
  pdf.addPage([595, 842]).drawRectangle({ x: 30, y: 400, width: 200, height: 80 });
  let filename = '';
  try {
    await page.goto('/');
    const upload = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'Mixto.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await upload).json()).documents[0].filename;
    const text = page.locator('.page[data-page-number="1"] .textLayer');
    await expect(text).toContainText('Texto digital');
    const zoom = page.getByLabel('Zoom', { exact: true });
    await zoom.selectOption('1');
    await page.getByRole('button', { name: 'Acercar', exact: true }).click();
    await expect(zoom.locator('option:disabled')).toHaveText('120%');
    await page.getByRole('button', { name: 'Alejar', exact: true }).click();
    await expect(zoom.locator('option:disabled')).toHaveText('100%');
    const changes = await page.locator('.reader-scroll').evaluate(async host => {
      const viewer = host.querySelector('.pdfViewer')!;
      let count = 0;
      const observer = new MutationObserver(records => { count += records.length; });
      observer.observe(viewer, { attributeFilter: ['style'] });
      for (let i = 0; i < 8; i++) {
        host.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -10,
          clientX: 400, clientY: 300, cancelable: true, bubbles: true }));
      }
      await new Promise(requestAnimationFrame);
      observer.disconnect();
      return count;
    });
    expect(changes).toBe(1);
    await expect(zoom.locator('option:disabled')).toHaveText('117%');
    await expect(text).toBeVisible();
    const hint = page.getByRole('button', { name: 'Reconocer texto', exact: true });
    const number = page.getByLabel('Número de página', { exact: true });
    for (const n of [2, 1, 2]) {
      await number.fill(String(n));
      await expect(hint).toHaveCount(n === 2 ? 1 : 0);
    }
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), { force: true });
  }
});
