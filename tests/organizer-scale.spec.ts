import { test, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import fs from 'node:fs/promises';

test('organizar mil páginas mantiene acotada la cuadrícula', async ({ page }) => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 1000; i++) pdf.addPage([300, 400]);
  // Isolate layout and input cost from PDFCraft rasterization.
  await page.route('**/api/page-image/**', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"/>',
  }));
  await page.goto('/');
  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /^Organizar páginas/ }).click();
  const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
  await (await picker).setFiles({ name: 'Mil.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  const file = (await (await uploaded).json()).documents[0].filename;
  try {
    const cards = page.getByTitle('Rotar 90°', { exact: true });
    await expect(cards.first()).toBeVisible();
    const mounted = await cards.count();
    const timings = await page.evaluate(async () => {
      const samples = [];
      for (let n = 0; n < 9; n++) {
        const start = performance.now();
        document.querySelector<HTMLButtonElement>('[title="Rotar 90°"]')!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        document.body.getBoundingClientRect();
        samples.push(performance.now() - start);
      }
      return samples.sort((a,b) => a-b)[4];
    });
    console.log({ mounted, medianMs: timings });
    expect(mounted).toBeLessThan(45);
    const select = (n: number) => page.getByRole('button', { name: 'Seleccionar página ' + n, exact: true });
    await select(1).click();
    await select(1).press('End');
    await expect(select(1000)).toBeFocused();
    await expect(select(1000)).toBeInViewport();
    await select(1000).click({ modifiers: ['Shift'] });
    await expect(page.getByText('1000 en selección')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Eliminar selección' })).toBeDisabled();
    await page.setViewportSize({width: 850, height: 620});
    await select(1000).press('Home');
    await expect(select(1)).toBeInViewport();
    await expect(select(1)).toHaveAttribute('aria-pressed', 'true');
    expect(await cards.count()).toBeLessThan(25);
    expect(await page.locator('.organizer').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  } finally {
    await page.close();
    await fs.rm('storage/uploads/' + file, { force: true });
  }
});
