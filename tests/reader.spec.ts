import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts, PDFName, PDFArray, PDFDict, degrees, rgb, setCharacterSpacing } from 'pdf-lib';
import fs from 'node:fs/promises';
import path from 'node:path';

test('edit native text in the same viewer, preserving zoom, position and searchable content', async ({page,request}, info) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const sheet = pdf.addPage([640, 800]);
  sheet.setCropBox(25, 30, 580, 730);
  sheet.drawRectangle({ x: 55, y: 400, width: 340, height: 90, color: rgb(.94, .97, 1) });
  sheet.drawText('Texto original del PDF', { x: 75, y: 450, size: 22, font, color: rgb(.15, .3, .5) });
  sheet.drawLine({ start: { x: 60, y: 446 }, end: { x: 360, y: 446 }, thickness: 0.55, color: rgb(.15, .3, .5) });
  sheet.drawText('Otro texto intacto', { x: 75, y: 380, size: 18, font });
  const rotated = pdf.addPage([580, 580]);
  rotated.setRotation(degrees(90));
  rotated.drawText('Texto en página girada', { x: 75, y: 495, size: 20, font });
  let filename = '';
  const requests: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'native-edit-test.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByLabel('Zoom', {exact: true}).selectOption('1.5');
    const first = page.locator('.reader .page[data-page-number="1"]');
    const original = first.locator('.textLayer span').filter({hasText: /^Texto original del PDF$/}).first();
    await original.scrollIntoViewIfNeeded();
    await first.evaluate(el => el.dataset.editTest = 'same-page');
    const beforeView = await page.locator('.reader-scroll').evaluate(el => el.scrollTop);
    const before = (await (await request.get(`/api/paragraphs/${filename}/1`)).json()).paragraphs[0];
    page.on('request', r => requests.push(r.url()));

    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    await expect(first).toHaveAttribute('data-edit-test', 'same-page');
    expect(await page.locator('.reader-scroll').evaluate(el => el.scrollTop)).toBe(beforeView);
    await expect(page.getByLabel('Zoom', {exact: true}).locator('option:disabled')).toHaveText('150%');
    await page.getByRole('button', {name: 'Editar texto: Texto original del PDF', exact: true}).click();
    const editor = page.getByRole('textbox', {name: 'Editar texto del PDF', exact: true});
    await expect(editor).toBeFocused();
    const originalBox = (await original.boundingBox())!;
    const editorBox = (await editor.boundingBox())!;
    expect(Math.abs(editorBox.x - originalBox.x)).toBeLessThan(3);
    expect(Math.abs(editorBox.y - originalBox.y)).toBeLessThan(10);
    const extended = 'Texto editado aquí con más letras';
    const preview = page.waitForResponse(r => r.url().endsWith('/api/edit-text-preview'));
    await editor.fill(extended);
    expect((await editor.boundingBox())!.width).toBeGreaterThan(editorBox.width + 20);
    expect(await editor.evaluate(el => ({
      outline: getComputedStyle(el).outlineStyle,
      overflow: getComputedStyle(el).overflow,
      hasExtraLine: el.scrollHeight > el.clientHeight + 1,
    }))).toEqual({ outline: 'solid', overflow: 'hidden', hasExtraLine: false });
    const draftResponse = await preview;
    expect(draftResponse.ok(), draftResponse.ok() ? undefined : await draftResponse.text()).toBe(true);
    await expect(first.locator('.pdf-inline-preview')).toBeVisible();
    expect(await first.evaluate(el => {
      const original = el.querySelector<HTMLCanvasElement>('.canvasWrapper canvas:not(.pdf-inline-preview)')!;
      const draft = el.querySelector<HTMLCanvasElement>('.pdf-inline-preview')!;
      const x = Math.round((100 - 25) * original.width / 580);
      const y = Math.round((760 - 446) * original.height / 730);
      const pixels = (canvas: HTMLCanvasElement) =>
        canvas.getContext('2d')!.getImageData(x, y - 2, 70, 5).data;
      const hasRule = (canvas: HTMLCanvasElement) => {
        const data = pixels(canvas);
        return [0, 1, 2, 3, 4].some(row =>
          Array.from({ length: 70 }, (_, col) => data[(row * 70 + col) * 4]).every(red => red < 200));
      };
      return hasRule(original) && hasRule(draft);
    })).toBe(true);
    await first.screenshot({path: info.outputPath('edicion-en-contexto.png')});
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect(first.locator('.pdf-inline-preview')).toHaveCount(0);
    await expect(original).toBeVisible();
    await page.getByRole('button', {name: 'Editar texto: Texto original del PDF', exact: true}).click();
    const unedited = await (await request.get(`/api/download/${filename}`)).body();
    await editor.fill('Texto que sobrepasa el ancho de página '.repeat(40));
    await editor.press('Enter');
    await expect(page.getByRole('alert')).toContainText('El texto no cabe en una sola línea');
    expect((await (await request.get(`/api/download/${filename}`)).body()).equals(unedited)).toBe(true);
    await editor.fill(extended);
    await editor.press('Enter');
    await expect(first.locator('.textLayer')).toContainText(extended);
    await expect(first.locator('.textLayer')).not.toContainText('Texto original del PDF');
    const after = (await (await request.get(`/api/paragraphs/${filename}/1`)).json()).paragraphs;
    expect(after[0].rect.slice(0, 2)).toEqual(before.rect.slice(0, 2));
    expect(after[0].font).toBe(before.font);
    expect(after[0].size).toBe(before.size);
    expect(after[0].rows).toHaveLength(1);
    expect(after[1].text).toBe('Otro texto intacto');
    expect(requests.some(url => /\/api\/(page-image|ocr)(\/|$)/.test(url))).toBe(false);
    const saved = await request.get(`/api/download/${filename}`);
    expect(saved.ok()).toBe(true);
    const savedBytes = await saved.body();
    await fs.writeFile(info.outputPath('edicion-nativa.pdf'), savedBytes);
    const savedPdf = await PDFDocument.load(savedBytes);
    expect(savedPdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.keys() || []).toHaveLength(0);

    await page.getByRole('button', {name: 'Página siguiente', exact: true}).click();
    await page.getByRole('button', {name: 'Editar texto: Texto en página girada', exact: true}).click();
    await expect(editor).toHaveValue('Texto en página girada');
    await editor.fill('Giro intacto');
    const rotationSaved = page.waitForResponse(response => response.url().endsWith('/api/edit-text'));
    await page.getByRole('button', {name: 'Volver a lectura', exact: true}).click();
    const rotationResult = await rotationSaved;
    expect(rotationResult.ok(), JSON.stringify({ error: await rotationResult.json(), width: rotationResult.request().postDataJSON().lineWidth })).toBe(true);
    await expect(page.locator('.reader .page[data-page-number="2"] .textLayer')).toContainText('Giro intacto');
    await expect(page.getByRole('button', {name: 'Editar PDF', exact: true})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Insertar cuadro de texto', exact: true})).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('missing glyphs use the original full face supplied in Format', async ({page, request}) => {
  const fixtures = path.join('tests', 'fixtures', 'edit-fonts');
  let filename = '';
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(response => response.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles(path.join(fixtures, 'subset.pdf'));
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    await page.getByRole('button', {name: 'Editar texto: Texto mono', exact: true}).click();
    const field = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    const toolbar = page.getByRole('toolbar', {name: 'Cambios de texto'});
    const before = await (await request.get(`/api/download/${filename}`)).body();
    const missingPreview = page.waitForResponse(response => response.url().endsWith('/api/edit-text-preview'));
    await field.fill('Texto mono ZZ');
    const rejectedPreview = await missingPreview;
    expect(rejectedPreview.status(), await rejectedPreview.text()).toBe(422);
    await expect(page.getByRole('alert')).toContainText('no incluye todas las letras');
    const missingCommit = page.waitForResponse(response => response.url().endsWith('/api/edit-text'));
    await toolbar.getByRole('button', {name: 'Aplicar texto', exact: true}).click();
    const rejectedCommit = await missingCommit;
    expect(rejectedCommit.status(), await rejectedCommit.text()).toBe(422);
    await expect(page.getByRole('alert')).toContainText('no incluye todas las letras');
    expect((await (await request.get(`/api/download/${filename}`)).body()).equals(before)).toBe(true);

    await toolbar.getByRole('button', {name: 'Formato'}).click();
    await page.getByLabel('Cargar fuente original').setInputFiles(path.join(fixtures, 'MagicTestMono-Regular.ttf'));
    await expect(page.getByText('MagicTestMono-Regular.ttf', {exact: true})).toBeVisible();
    await expect(page.locator('.pdf-inline-preview')).toBeVisible();
    await toolbar.getByRole('button', {name: 'Aplicar texto', exact: true}).click();
    await expect(page.locator('.textLayer')).toContainText('Texto mono ZZ');
    await expect(toolbar).toHaveCount(0);
    const bytes = await (await request.get(`/api/download/${filename}`)).body();
    const saved = await PDFDocument.load(bytes);
    const fonts = saved.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
    const names = fonts?.entries().map(([, entry]) =>
      saved.context.lookup(entry, PDFDict).lookup(PDFName.of('BaseFont'), PDFName).decodeText());
    expect(names).toContain('MagicTestMono-Regular');
    expect(names).not.toContain('Courier');
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('editing recovers the exact full face from another page automatically', async ({request}) => {
  const fixtures = path.join('tests', 'fixtures', 'edit-fonts');
  const pdf = await PDFDocument.load(await fs.readFile(path.join(fixtures, 'subset.pdf')));
  const key = PDFName.of;
  const fonts = pdf.getPage(0).node.Resources()!.lookup(key('Font'), PDFDict);
  const fullFont = fonts.lookup(key('original'), PDFDict).clone(pdf.context);
  const fullName = key('MagicTestMono-Regular');
  const cidFont = fullFont.lookup(key('DescendantFonts'), PDFArray).lookup(0, PDFDict).clone(pdf.context);
  const descriptor = cidFont.lookup(key('FontDescriptor'), PDFDict).clone(pdf.context);
  const fullBytes = await fs.readFile(path.join(fixtures, 'MagicTestMono-Regular.ttf'));
  descriptor.set(key('FontName'), fullName);
  descriptor.set(key('FontFile2'), pdf.context.register(pdf.context.flateStream(fullBytes, {Length1: fullBytes.length})));
  cidFont.set(key('FontDescriptor'), pdf.context.register(descriptor));
  cidFont.set(key('BaseFont'), fullName);
  fullFont.set(key('BaseFont'), fullName);
  fullFont.set(key('DescendantFonts'), pdf.context.obj([pdf.context.register(cidFont)]));
  pdf.addPage().node.set(key('Resources'), pdf.context.obj({Font: {complete: pdf.context.register(fullFont)}}));
  const uploaded = await request.post('/api/upload', {
    multipart: { files: { name: 'embedded-font.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) } },
  });
  expect(uploaded.ok(), await uploaded.text()).toBe(true);
  const { filename } = (await uploaded.json()).documents[0];
  try {
    const data = {filename, page: 1, paragraph: 1, text: 'Texto mono ZZ'};
    const before = await (await request.get(`/api/download/${filename}`)).body();
    const preview = await request.post('/api/edit-text-preview', { data });
    expect(preview.ok(), `Preview HTTP ${preview.status()}`).toBe(true);
    expect((await (await request.get(`/api/download/${filename}`)).body()).equals(before)).toBe(true);
    const edited = await request.post('/api/edit-text', { data });
    expect(edited.ok(), await edited.text()).toBe(true);
    const saved = await PDFDocument.load(await (await request.get(`/api/download/${filename}`)).body());
    const savedFonts = saved.getPage(0).node.Resources()!.lookup(key('Font'), PDFDict);
    const names = savedFonts.entries().map(([, ref]) =>
      saved.context.lookup(ref, PDFDict).lookup(key('BaseFont'), PDFName).decodeText());
    expect(names).toContain('MagicTestMono-Regular');
    expect(names).not.toContain('Courier');
  } finally {
    await fs.rm(path.join('storage/uploads', filename), { force: true });
  }
});

test('multiline Liberation Sans edits recover the regular and bold faces offline', async ({page, request}) => {
  let filename = '';
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(response => response.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles(
      path.join('tests', 'fixtures', 'edit-fonts', 'liberation-mixed.pdf'),
    );
    filename = (await (await uploaded).json()).documents[0].filename;
    const original = await (await request.get(`/api/download/${filename}`)).body();
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    await page.getByRole('button', {name: /Editar texto: Training:.*Languages:/s}).click();
    const editor = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    const preview = page.waitForResponse(response => response.url().endsWith('/api/edit-text-preview'));
    await editor.fill('Résumé: Solar design and operation\nLanguages: Español Ñü');
    const draft = await preview;
    expect(draft.ok(), draft.ok() ? undefined : await draft.text()).toBe(true);
    await expect(page.locator('.pdf-inline-preview')).toBeVisible();
    expect((await (await request.get(`/api/download/${filename}`)).body()).equals(original)).toBe(true);

    const toolbar = page.getByRole('toolbar', {name: 'Cambios de texto'});
    await toolbar.getByRole('button', {name: 'Formato'}).click();
    const manualPreview = page.waitForResponse(response => response.url().endsWith('/api/edit-text-preview'));
    const fontFolder = path.join('assets', 'fonts', 'liberation');
    await page.getByLabel('Cargar fuente original').setInputFiles([
      path.join(fontFolder, 'LiberationSans-Bold.ttf'),
      path.join(fontFolder, 'LiberationSans-Regular.ttf'),
    ]);
    await expect(page.getByText('LiberationSans-Bold.ttf, LiberationSans-Regular.ttf', {exact: true})).toBeVisible();
    const manual = await manualPreview;
    expect(manual.ok(), manual.ok() ? undefined : await manual.text()).toBe(true);
    const saved = page.waitForResponse(response => response.url().endsWith('/api/edit-text'));
    await toolbar.getByRole('button', {name: 'Aplicar texto', exact: true}).click();
    const commit = await saved;
    expect(commit.ok(), await commit.text()).toBe(true);
    await expect(toolbar).toHaveCount(0);
    await expect(page.locator('.textLayer')).toContainText('Español Ñü');
    const { lines } = await (await request.get(`/api/lines/${filename}/1`)).json();
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({text: expect.stringContaining('Résumé:'), font: expect.stringMatching(/^(?:[A-Z]{6}\+)?LiberationSans-Bold$/)}),
      expect.objectContaining({text: expect.stringContaining('Español Ñü'), font: expect.stringMatching(/^(?:[A-Z]{6}\+)?LiberationSans$/)}),
      expect.objectContaining({text: 'Separate paragraph'}),
    ]));
    expect(lines.every((line: { font?: string }) => !line.font?.startsWith('Helvetica'))).toBe(true);
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), { force: true });
  }
});

test('mixed-family edits recover each exact face from different sources', async ({request}) => {
  const uploaded = await request.post('/api/upload', {
    multipart: { files: { name: 'mixed-sources.pdf', mimeType: 'application/pdf', buffer: await fs.readFile(
      path.join('tests', 'fixtures', 'edit-fonts', 'mixed-sources.pdf'),
    ) } },
  });
  expect(uploaded.ok(), await uploaded.text()).toBe(true);
  const { filename } = (await uploaded.json()).documents[0];
  try {
    const data = {filename, page: 1, paragraph: 1, text: 'Résumé: Texto mono\nNotes: Texto mono ZZ'};
    const before = await (await request.get(`/api/download/${filename}`)).body();
    const preview = await request.post('/api/edit-text-preview', { data });
    expect(preview.ok(), `Preview HTTP ${preview.status()}`).toBe(true);
    expect((await (await request.get(`/api/download/${filename}`)).body()).equals(before)).toBe(true);
    const saved = await request.post('/api/edit-text', { data });
    expect(saved.ok(), await saved.text()).toBe(true);
    const { lines } = await (await request.get(`/api/lines/${filename}/1`)).json();
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({text: expect.stringContaining('Résumé:'), font: 'LiberationSans-Bold'}),
      expect.objectContaining({text: 'ZZ', font: 'MagicTestMono-Regular'}),
    ]));
  } finally {
    await fs.rm(path.join('storage/uploads', filename), { force: true });
  }
});

test('native PDF caret follows glyph positions for click, delete and insertion', async ({page}) => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const sheet = pdf.addPage([550, 650]);
  const original = 'WiWiWi', size = 34, spacing = 3.2;
  sheet.pushOperators(setCharacterSpacing(spacing));
  sheet.drawText(original, { x: 60, y: 524, size, font });
  let filename = '';
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'cursor-test.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByLabel('Zoom', {exact: true}).selectOption('1.5');
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    const target = page.getByRole('button', {name: 'Editar texto: WiWiWi', exact: true});
    const field = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    const caret = page.locator('.pdf-edit-caret');
    const canvas = page.locator('.reader .page .canvasWrapper canvas').first();
    const bounds = (await canvas.boundingBox())!;
    const scale = bounds.width / 550;
    const x = bounds.x + (60 + font.widthOfTextAtSize('WiW', size) + spacing * 3) * scale;
    const y = bounds.y + (650 - 524 - 14) * scale;
    await expect(target).toBeVisible();
    await page.mouse.click(x, y);
    await expect(caret).toBeVisible();
    await expect.poll(() => field.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(3);
    expect(Math.abs((await caret.boundingBox())!.x - x)).toBeLessThan(3);
    await field.press('Backspace');
    await expect(field).toHaveValue('WiiWi');
    await field.press('Delete');
    await expect(field).toHaveValue('WiWi');
    await page.keyboard.insertText('ñ');
    await expect(field).toHaveValue('WiñWi');
    await expect(page.locator('.pdf-inline-preview')).toBeVisible();
    await expect(field).toHaveAttribute('data-pdf-caret', '');
    const cursor = (await caret.boundingBox())!;
    await page.mouse.click(cursor.x, cursor.y + cursor.height / 2);
    await expect.poll(() => field.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(3);
    await field.press('Shift+ArrowLeft');
    await expect(page.locator('.pdf-edit-selection')).toBeVisible();
    expect(await field.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(2);
    await field.press('Enter');
    await expect(page.locator('.reader .textLayer')).toContainText('WiñWi');
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('edit inside the visible frame and append after the last PDF glyph', async ({page}) => {
  const title = 'ENGINEERING DRAWINGS';
  const subtitle = 'permit design • equipment elevations';
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const sheet = pdf.addPage([560, 350]);
  sheet.drawText(title, {x: 30, y: 280, size: 28, font});
  sheet.drawText(subtitle, {x: 30, y: 244, size: 13, font});
  let resumePreview!: () => void;
  const pause = new Promise<void>(resolve => { resumePreview = resolve; });
  await page.route('**/api/edit-text-preview', async route => { await pause; await route.continue(); });
  let filename = '';
  try {
    await page.goto('/');
    await page.getByRole('button', {name: /Editar texto e imágenes/}).click();
    const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'editing-frame.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByLabel('Zoom', {exact: true}).selectOption('2');
    await expect(page.getByRole('button', {name: 'Volver a lectura', exact: true})).toHaveCount(0);
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    const target = page.getByRole('button', {name: `Editar texto: ${title}`, exact: true});
    const targetBox = (await target.boundingBox())!;
    await target.click();
    const field = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    await expect(field).toHaveAttribute('data-pdf-caret', '');
    await expect(page.locator('.pdf-edit-baseline')).toBeVisible();
    await expect(field).toHaveCSS('outline-style', 'solid');
    const frame = (await field.boundingBox())!;
    expect(frame.x + frame.width).toBeGreaterThan(targetBox.x + targetBox.width + 10);
    const resize = page.getByRole('button', {name: 'Ajustar ancho del recuadro'});
    const grip = (await resize.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 100, grip.y + grip.height / 2, {steps: 4});
    await page.mouse.up();
    const widened = (await field.boundingBox())!;
    expect(widened.width).toBeGreaterThan(frame.width + 70);
    expect(widened.height).toBe(frame.height);
    expect(widened.x).toBe(frame.x);
    const tail = {x: widened.x + widened.width - 4, y: widened.y + widened.height / 2};
    await page.mouse.click(tail.x, tail.y);
    const offset = () => field.evaluate(el => (el as HTMLTextAreaElement).selectionStart);
    await expect.poll(offset).toBe(title.length);
    const caret = page.locator('.pdf-edit-caret');
    const originalCaret = (await caret.boundingBox())!;
    await page.keyboard.insertText(' TEST');
    await expect(field).toHaveValue(`${title} TEST`);
    await expect(caret).toHaveCount(0);
    await expect(page.locator('.pdf-edit-baseline')).toBeVisible();
    resumePreview();
    await expect(caret).toBeVisible();
    const newCaret = (await caret.boundingBox())!;
    expect(newCaret.x).toBeGreaterThan(originalCaret.x + 40);
    expect(newCaret.y + newCaret.height).toBeLessThanOrEqual(widened.y + widened.height);
    await field.press('Home');
    await expect.poll(offset).toBe(0);
    await field.press('End');
    await expect.poll(offset).toBe(title.length + 5);
    await field.press('Backspace');
    await expect(field).toHaveValue(`${title} TES`);
    await field.press('Enter');
    await expect(page.locator('.reader .textLayer')).toContainText(`${title} TES`);
    await expect(page.locator('.reader .textLayer')).toContainText(subtitle);
  } finally {
    resumePreview();
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('text actions follow the edit frame and stay inside the reader', async ({page}) => {
  const line = 'permit design and equipment elevations';
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([560, 1100]).drawText(line, {x: 175, y: 570, size: 14, font});
  let filename = '';
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'inline-text-actions.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await uploaded).json()).documents[0].filename;
    const zoom = page.getByLabel('Zoom', {exact: true});
    await zoom.selectOption('2');
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    await page.getByRole('button', {name: `Editar texto: ${line}`, exact: true}).click();
    const field = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    const toolbar = page.getByRole('toolbar', {name: 'Cambios de texto'});
    const dock = page.locator('.pdf-text-dock');
    const positionField = (spaceBelow: number) => field.evaluate((el, space) => {
      const reader = el.closest('.reader-scroll')!;
      const bottom = reader.getBoundingClientRect().top + reader.clientHeight;
      reader.scrollTop += el.getBoundingClientRect().bottom - (bottom - space);
    }, spaceBelow);
    const expectAlignedBelow = async () => {
      await expect(dock).toHaveAttribute('data-side', 'below');
      await expect.poll(async () => {
        const [bar, frame] = await Promise.all([toolbar.boundingBox(), field.boundingBox()]);
        if (!bar || !frame) return null;
        return [Math.round(bar.y - frame.y - frame.height), Math.round(bar.x + bar.width - frame.x - frame.width)];
      }).toEqual([12, 0]);
    };
    await positionField(350);
    await expectAlignedBelow();
    // Even when enlarged by the reader, the controls stay the same size.
    const barHeight = (await toolbar.boundingBox())!.height;
    await zoom.selectOption('1.5');
    await positionField(350);
    await expectAlignedBelow();
    expect((await toolbar.boundingBox())!.height).toBe(barHeight);

    await positionField(18);
    await expect(dock).toHaveAttribute('data-side', 'above');
    await expect.poll(async () => {
      const [bar, frame] = await Promise.all([toolbar.boundingBox(), field.boundingBox()]);
      return bar && frame ? Math.round(frame.y - bar.y - bar.height) : null;
    }).toBe(12);
    const format = toolbar.getByRole('button', {name: 'Formato'});
    await format.click();
    const fontInput = page.getByRole('combobox', {name: 'Fuente', exact: true});
    await expect(fontInput).toBeFocused();
    await expect.poll(() => dock.evaluate(el => {
      const panel = el.querySelector('.pdf-text-format')!.getBoundingClientRect();
      const bar = el.querySelector('.pdf-text-toolbar')!.getBoundingClientRect();
      const reader = el.parentElement!.querySelector('.reader-scroll')!.getBoundingClientRect();
      return panel.top >= reader.top + 8 && panel.bottom < bar.top;
    })).toBe(true);
    await fontInput.press('Escape');
    await expect(format).toBeFocused();
    await expect(fontInput).toBeHidden();

    await field.press('End');
    await page.keyboard.insertText(' update');
    await toolbar.getByRole('button', {name: 'Aplicar texto', exact: true}).click();
    await expect(page.locator('.textLayer')).toContainText(`${line} update`);
    await expect(toolbar).toHaveCount(0);
    await page.getByRole('button', {name: `Editar texto: ${line} update`, exact: true}).click();
    await field.fill('Cancelled edition');
    await toolbar.getByRole('button', {name: 'Cancelar', exact: true}).click();
    await expect(toolbar).toHaveCount(0);
    await expect(page.locator('.textLayer')).toContainText(`${line} update`);
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('PDF caret advances across the last letter, spaces and an underscore', async ({page}) => {
  const label = 'solar + storage';
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([560, 350]).drawText(label, {x: 35, y: 280, size: 19, font});
  let filename = '';
  try {
    await page.goto('/');
    const uploaded = page.waitForResponse(r => r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'caret-spaces.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByLabel('Zoom', {exact: true}).selectOption('2');
    await page.getByRole('button', {name: 'Editar PDF', exact: true}).click();
    await page.getByRole('button', {name: `Editar texto: ${label}`, exact: true}).click();
    const field = page.getByRole('textbox', {name: 'Editar texto del PDF'});
    const caret = page.locator('.pdf-edit-caret');
    const offset = () => field.evaluate(el => (el as HTMLTextAreaElement).selectionStart);
    const caretX = async () => (await caret.boundingBox())?.x ?? -1;
    await field.press('End');
    await expect(caret).toBeVisible();
    const end = await caretX();
    await field.press('ArrowLeft');
    await expect.poll(offset).toBe(label.length - 1);
    await expect.poll(caretX).toBeLessThan(end - 3);
    await field.press('ArrowRight');
    await expect.poll(offset).toBe(label.length);
    await expect.poll(caretX).toBe(end);
    await field.press('Space');
    await expect(field).toHaveValue(`${label} `);
    await expect.poll(caretX).toBeGreaterThan(end + 4);
    const oneSpace = await caretX();
    await field.press('Space');
    await expect.poll(caretX).toBeGreaterThan(oneSpace + 4);
    const twoSpaces = await caretX();
    await field.press('ArrowLeft');
    await expect.poll(caretX).toBe(oneSpace);
    await field.press('ArrowRight');
    await expect.poll(caretX).toBe(twoSpaces);
    await page.keyboard.insertText('_X');
    await expect(field).toHaveValue(`${label}  _X`);
    await expect.poll(caretX).toBeGreaterThan(twoSpaces + 4);
    const last = (await caret.boundingBox())!;
    await page.mouse.click(last.x + 3, last.y + last.height / 2);
    await expect.poll(offset).toBe(label.length + 4);
    await field.press('ArrowLeft');
    await field.press('Backspace');
    await expect(field).toHaveValue(`${label}  X`);
    await page.keyboard.insertText('_');
    await expect(field).toHaveValue(`${label}  _X`);
    await field.press('Enter');
    await expect(page.locator('.reader .textLayer')).toContainText(/solar \+ storage\s+_X/);
  } finally {
    await page.close();
    if (filename) await fs.rm(path.join('storage/uploads', filename), {force: true});
  }
});

test('read, search, select, embed highlight, edit and reopen PDF', async ({page,request}, info)=>{
  const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);
  for(let i=0;i<3;i++){const p=pdf.addPage([595,842]);p.drawText(`MagicPDF page ${i+1}`,{x:60,y:760,size:24,font});p.drawText('Select this text and highlight it.',{x:60,y:700,size:16,font});}
  const bytes=await pdf.save(),errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  let filename='';
  try {
    await page.goto('/');
    const uploaded=page.waitForResponse(r=>r.url().endsWith('/api/upload'));
    await page.locator('input[type=file]').first().setInputFiles({name:'reader-automated-test.pdf',mimeType:'application/pdf',buffer:Buffer.from(bytes)});
    filename=(await (await uploaded).json()).documents[0].filename;
    await expect(page.locator('.reader .textLayer').first()).toContainText('MagicPDF page 1');
    await expect(page.getByRole('status').filter({hasText:'Preparando'})).toHaveCount(0);
    await page.getByLabel('Zoom',{exact:true}).selectOption('2');
    const sheet = page.locator('.reader .page').first();
    const viewportWidth = await page.evaluate(()=>document.documentElement.clientWidth);
    const pdfWidth = await sheet.evaluate(el=>el.getBoundingClientRect().width);
    const anchor = {x:700,y:420};
    const documentPoint = await sheet.evaluate((el,p)=>{
      const r=el.getBoundingClientRect();return [(p.x-r.left)/r.width,(p.y-r.top)/r.height];
    },anchor);
    await page.mouse.move(anchor.x,anchor.y);
    await page.keyboard.down('Control'); await page.mouse.wheel(0,-120); await page.keyboard.up('Control');
    await expect.poll(()=>sheet.evaluate(el=>el.getBoundingClientRect().width)).toBeGreaterThan(pdfWidth);
    const afterPoint = await sheet.evaluate((el,p)=>{
      const r=el.getBoundingClientRect();return [(p.x-r.left)/r.width,(p.y-r.top)/r.height];
    },anchor);
    afterPoint.forEach((value,i)=>expect(value).toBeCloseTo(documentPoint[i],2));
    expect(await page.evaluate(()=>document.documentElement.clientWidth)).toBe(viewportWidth);
    await page.keyboard.down('Control'); await page.mouse.wheel(0,120); await page.keyboard.up('Control');
    await expect.poll(()=>sheet.evaluate(el=>Math.round(el.getBoundingClientRect().width))).toBeCloseTo(pdfWidth,0);
    // Repeated wheel input stops at the same limits as the toolbar (25–400%).
    for (const [delta,expected] of [[-240,4],[240,0.25]]) {
      await page.locator('.reader-scroll').evaluate((el,dy)=>{
        for(let i=0;i<12;i++)el.dispatchEvent(new WheelEvent('wheel',{deltaY:dy,ctrlKey:true,bubbles:true,cancelable:true}));
      },delta);
      await expect(page.getByLabel('Zoom',{exact:true}).locator('option:disabled')).toHaveText(`${expected*100}%`);
    }
    await page.getByLabel('Zoom',{exact:true}).selectOption('1');
    await page.getByRole('button',{name:'Buscar',exact:true}).click();
    await page.getByRole('textbox',{name:'Buscar texto'}).fill('Select this');
    await expect(page.locator('.reader-search [aria-live]')).toHaveText('1 / 3');
    await page.getByRole('button',{name:'Cerrar búsqueda'}).click();
    await page.locator('.reader .textLayer').first().evaluate(el=>{
      const span=Array.from(el.querySelectorAll('span')).find(e=>e.textContent?.includes('Select this'))!;
      const range=document.createRange();range.selectNodeContents(span);window.getSelection()!.removeAllRanges();window.getSelection()!.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
    });
    await page.getByRole('button',{name:'Resaltar selección'}).click();
    await expect(page.locator('.reader-notice')).toContainText('Resaltado incorporado');
    await expect(page.locator('.reader-loading')).toHaveCount(0);
    const saved=await request.get(`/api/download/${filename}`);
    const reopened=await PDFDocument.load(await saved.body());
    const annots=reopened.getPage(0).node.lookup(PDFName.of('Annots'),PDFArray);
    expect(annots.size()).toBeGreaterThan(0);
    await page.getByLabel('Opciones de lectura',{exact:true}).click();
    await page.getByRole('button',{name:'Marcar página',exact:true}).click();
    await expect(page.getByRole('button',{name:'Marcar página',exact:true})).toHaveAttribute('aria-pressed','true');
    await page.getByLabel('Color de lectura').selectOption('sepia');
    const options=page.getByLabel('Opciones de lectura',{exact:true});
    if(!await options.evaluate(el=>(el.closest('details') as HTMLDetailsElement).open))await options.click();
    await page.getByRole('button',{name:'Ampliar zoom'}).click();
    await page.getByRole('button',{name:'Girar vista',exact:true}).click();
    await expect(page.locator('.reader .page').first()).toHaveAttribute('data-loaded','true');
    // Return to portrait at 100% for a useful visual checkpoint.
    for(let i=0;i<3;i++) await page.getByRole('button',{name:'Girar vista',exact:true}).click();
    await page.getByLabel('Zoom',{exact:true}).selectOption('1');
    await expect(page.locator('.reader .textLayer').first()).toContainText('MagicPDF page 1');
    await page.locator('.reader .page canvas').first().evaluate(canvas=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await page.screenshot({path: info.outputPath('reader-verified.png')});
    const paragraphs=await (await request.get(`/api/paragraphs/${filename}/1`)).json();
    expect(paragraphs.paragraphs.length).toBeGreaterThan(0);
    const renderUrl=`/api/page-image/${filename}/1?dpi=120`;
    const renders=await Promise.all([request.get(renderUrl),request.get(renderUrl)]);
    const before=await renders[0].body();
    expect(before.equals(await renders[1].body())).toBeTruthy();
    const edited=await request.post('/api/edit-text',{data:{filename,page:1,paragraph:paragraphs.paragraphs[0].paragraph,text:'Edited with MagicPDF',font:'helvetica',size:24,color:'#222226'}});
    expect(edited.ok()).toBeTruthy();
    const lines=await (await request.get(`/api/lines/${filename}/1`)).json();
    expect(JSON.stringify(lines)).toContain('Edited with MagicPDF');
    const after=await request.get(renderUrl);
    expect(before.equals(await after.body())).toBeFalsy();
    const editedPdf=await PDFDocument.load(await (await request.get(`/api/download/${filename}`)).body());
    expect(editedPdf.getPage(0).node.lookup(PDFName.of('Annots'),PDFArray).size()).toBeGreaterThan(0);
    const bad=await request.post('/api/highlight',{data:{filename:'../invalid.pdf',page:1,rects:[],color:'#fde047',text:''}});
    expect(bad.status()).toBe(400);
    const blocked=await request.post('/api/highlight',{headers:{Origin:'https://example.com'},data:{}});expect(blocked.status()).toBe(403);
    expect(errors).toEqual([]);
  } finally {
    // Only this test's uploaded copy and renders, after consumers have stopped.
    await page.close();
    await expect.poll(async()=>{const h=await(await request.get('/api/info/__health')).json();return h.renders.active+h.renders.queued;}).toBe(0);
    if(filename){await fs.rm(path.join('storage/uploads',filename),{force:true});for(const name of await fs.readdir('storage/temp'))if(name.startsWith(`render_${path.basename(filename,'.pdf')}_`))await fs.rm(path.join('storage/temp',name),{force:true});}
  }
});
