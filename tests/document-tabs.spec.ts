import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs/promises';
import path from 'node:path';

test('PDF tabs switch documents and close only the requested file', async ({ page, request }) => {
  const longName = 'Tercero - Informe de inspección y seguimiento de instalaciones del proyecto - Rev-42.pdf';
  const files = [];
  for (const name of ['Primero', 'Segundo', 'Tercero']) {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= (name === 'Primero' ? 3 : 1); i++) {
      pdf.addPage().drawText(`${name} pagina ${i}`, { x: 50, y: 750, font });
    }
    files.push({ name: name === 'Tercero' ? longName : `${name}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  }
  const filenames: string[] = [];
  const uploads: Promise<void>[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.url().endsWith('/api/upload')) uploads.push(response.json().then(data => {
      filenames.push(...data.documents.map((d: { filename: string }) => d.filename));
    }));
  });
  try {
    await page.goto('/');
    await page.locator('input[type=file]').first().setInputFiles(files);
    await expect(page.getByRole('tab')).toHaveCount(3);
    await expect(page.getByRole('tab', { name: 'Primero.pdf', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.reader .textLayer').first()).toContainText('Primero pagina 1');
    await page.getByRole('tab', { selected: true }).press('End');
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(longName);
    await expect(page.getByRole('tab', { selected: true })).toBeFocused();
    await page.getByRole('tab', { selected: true }).press('Home');
    await expect(page.getByRole('tab', { selected: true })).toHaveText('Primero.pdf');
    await page.setViewportSize({ width: 960, height: 800 });
    const activeTab = page.getByRole('tab', { selected: true });
    await expect(page.getByRole('tab')).toHaveCount(1);
    expect((await activeTab.boundingBox())!.width).toBeGreaterThan(220);
    await page.getByLabel('Cambiar de PDF', { exact: true }).click();
    const menuFile = page.getByRole('button', { name: longName, exact: true });
    await expect(menuFile.locator('.document-name')).toHaveText(/^Tercero .*….*Rev-42\.pdf$/);
    await menuFile.click();
    await expect(activeTab).toHaveText(/^Tercero .*….*Rev-42\.pdf$/);
    await expect(activeTab).toHaveAccessibleName(longName);
    await expect(activeTab).toHaveAttribute('title', longName);
    expect(await activeTab.locator('.document-name').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(activeTab).toBeFocused();
    await activeTab.press('Home');
    await expect(activeTab).toHaveText('Primero.pdf');
    await expect(activeTab).toBeFocused();

    await page.getByLabel('Inicio', { exact: true }).click();
    await page.getByRole('button', { name: 'Ir al inicio', exact: true }).click();
    const opened = page.getByRole('region', { name: 'Documentos abiertos (3)' });
    const longCard = opened.getByRole('button', { name: longName, exact: true });
    const cardName = longCard.locator('.document-name');
    await expect(cardName).toHaveText(/^Tercero .*….*Rev-42\.pdf$/);
    await expect(longCard).toHaveAttribute('title', longName);
    await expect(longCard).toHaveAccessibleDescription(/^1 página · /);
    expect(await cardName.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(opened.getByRole('button', { name: 'Primero.pdf', exact: true }).locator('.document-name')).toHaveText('Primero.pdf');
    await longCard.click();
    await expect(page.locator('.reader .textLayer').first()).toContainText('Tercero pagina 1');
    await activeTab.press('Home');
    await expect(activeTab).toHaveText('Primero.pdf');

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByLabel('Número de página', { exact: true }).fill('3');
    await expect(page.getByLabel('Número de página', { exact: true })).toHaveValue('3');

    // Canceling a native save prompt must keep every tab and the active PDF.
    await page.evaluate(() => {
      (window as any).tabConfirmations = [];
      (window as any).allowTabClose = false;
      window.electronAPI = {
        confirmDocuments: async documents => {
          (window as any).tabConfirmations.push(documents.map(d => d.name));
          return (window as any).allowTabClose;
        },
      } as NonNullable<Window['electronAPI']>;
    });
    await page.getByRole('button', { name: 'Cerrar Segundo.pdf', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).tabConfirmations)).toEqual([['Segundo.pdf']]);
    await expect(page.getByRole('tab')).toHaveCount(3);
    await expect(page.getByRole('tab', { selected: true })).toHaveText('Primero.pdf');
    await page.evaluate(() => { (window as any).allowTabClose = true; });

    await page.getByRole('tab', { name: 'Segundo.pdf', exact: true }).click();
    await expect(page.locator('.reader .textLayer').first()).toContainText('Segundo pagina 1');
    await page.getByRole('button', { name: 'Editar PDF', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Editar texto: Segundo pagina 1', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cerrar Segundo.pdf', exact: true }).click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(longName);
    await expect(page.getByRole('button', { name: 'Editar PDF', exact: true })).toBeVisible();
    await expect(page.getByLabel('Número de página', { exact: true })).toHaveValue('1');
    await expect(page.locator('.reader .textLayer').first()).toContainText('Tercero pagina 1');
    // Closing a background tab must leave the current PDF untouched.
    await page.getByRole('button', { name: 'Cerrar Primero.pdf', exact: true }).click();
    await expect(page.getByRole('tab')).toHaveCount(1);
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(longName);
    await expect(page.locator('.reader .textLayer').first()).toContainText('Tercero pagina 1');
    await page.getByRole('button', { name: `Cerrar ${longName}`, exact: true }).click();
    await expect(page.getByRole('tab')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Área de trabajo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Abrir PDF', exact: true }).first()).toBeFocused();
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(uploads);
    await page.close();
    await expect.poll(async () => {
      const health = await (await request.get('/api/info/__health')).json();
      return health.renders.active + health.renders.queued;
    }).toBe(0);
    for (const filename of filenames) {
      await fs.rm(path.join('storage/uploads', filename), { force: true });
      for (const name of await fs.readdir('storage/temp')) {
        if (name.startsWith(`render_${path.basename(filename, '.pdf')}_`)) await fs.rm(path.join('storage/temp', name), { force: true });
      }
    }
  }
});
