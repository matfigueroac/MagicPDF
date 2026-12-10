import { test, expect } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import fs from "node:fs/promises";
import path from "node:path";
async function clean(filename: string) {
  if (!filename) return;
  await fs.rm(path.join("storage/uploads", filename), { force: true });
  for (const name of await fs.readdir("storage/temp"))
    if (name.startsWith(`render_${path.basename(filename, ".pdf")}_`))
      await fs.rm(path.join("storage/temp", name), { force: true });
}
test("Pro Lite: editable forms, undo/redo, text layout and overflow validation", async ({
  page,
  request,
}, info) => {
  const pdf = await PDFDocument.create(),
    p = pdf.addPage(),
    font = await pdf.embedFont(StandardFonts.Helvetica);
  p.drawText("Pro Lite form", { x: 50, y: 790, size: 22, font });
  const form = pdf.getForm();
  form
    .createTextField("Nombre")
    .addToPage(p, { x: 50, y: 700, width: 250, height: 25 });
  form
    .createCheckBox("Acepto")
    .addToPage(p, { x: 50, y: 650, width: 20, height: 20 });
  const list = form.createDropdown("País");
  list.addOptions(["Chile", "Argentina"]);
  list.select("Chile");
  list.addToPage(p, { x: 50, y: 600, width: 150, height: 25 });
  let filename = "";
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto("/");
    const uploaded = page.waitForResponse((r) =>
      r.url().endsWith("/api/upload"),
    );
    await page
      .locator("input[type=file]")
      .first()
      .setInputFiles({
        name: "pro-form-test.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from(await pdf.save()),
      });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.getByLabel("Herramientas").click();
    await page.getByRole("button", { name: "Formulario", exact: true }).click();
    await page.getByLabel("Nombre", { exact: true }).fill("Matías Pro Lite");
    await page.getByLabel("Acepto", { exact: true }).check();
    await page.getByLabel("País", { exact: true }).selectOption("Argentina");
    const applied = page.waitForResponse(
      (r) => r.url().endsWith("/api/forms") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Aplicar formulario" }).click();
    expect((await applied).ok()).toBeTruthy();
    const download = async () =>
      PDFDocument.load(
        await (await request.get(`/api/download/${filename}`)).body(),
      );
    expect((await download()).getForm().getTextField("Nombre").getText()).toBe(
      "Matías Pro Lite",
    );
    expect(
      (await download()).getForm().getCheckBox("Acepto").isChecked(),
    ).toBeTruthy();
    await page.getByLabel("Herramientas").click();
    await expect(
      page.getByRole("button", { name: "Deshacer", exact: true }),
    ).toBeEnabled();
    const undo = page.waitForResponse(response =>
      response.url().endsWith("/api/history/undo") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Deshacer", exact: true }).click();
    const undoResponse = await undo;
    expect(undoResponse.ok(), await undoResponse.text()).toBeTruthy();
    await expect
      .poll(
        async () =>
          (await download()).getForm().getTextField("Nombre").getText() || "",
      )
      .toBe("");
    await page.getByLabel("Herramientas").click();
    await expect(
      page.getByRole("button", { name: "Rehacer", exact: true }),
    ).toBeEnabled();
    const redo = page.waitForResponse(response =>
      response.url().endsWith("/api/history/redo") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Rehacer", exact: true }).click();
    const redoResponse = await redo;
    expect(redoResponse.ok(), await redoResponse.text()).toBeTruthy();
    await expect
      .poll(async () =>
        (await download()).getForm().getTextField("Nombre").getText(),
      )
      .toBe("Matías Pro Lite");
    await page.getByRole("button", { name: "Cerrar panel" }).click();
    // Retain coverage of the legacy layout API without a duplicate text menu.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("magicpdf:tool", { detail: "layout" })));
    await page
      .getByLabel("Contenido", { exact: true })
      .fill("Precise layout with automatic wrapping and alignment.");
    await page.getByLabel("Alineación", { exact: true }).selectOption("center");
    const layout = page.waitForResponse((r) => r.url().endsWith("/api/layout"));
    await page.getByRole("button", { name: "Insertar cuadro", exact: true }).click();
    expect((await layout).ok()).toBeTruthy();
    const lines = await (await request.get(`/api/lines/${filename}/1`)).json();
    expect(JSON.stringify(lines)).toContain("Precise layout");
    const invalid = await request.post("/api/layout", {
      data: {
        filename,
        page: 1,
        text: "Too much text",
        x: 20,
        y: 20,
        width: 10,
        height: 10,
        size: 40,
        font: "sans",
        align: "left",
        color: "#222226",
      },
    });
    expect(invalid.status()).toBe(400);
    await expect(page.locator(".reader-loading")).toHaveCount(0);
    await expect(page.locator(".reader .textLayer").first()).toContainText(
      "Precise layout",
    );
    await page.screenshot({ path: info.outputPath("pro-lite-verified.png") });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await expect
      .poll(async () => {
        const h = await (await request.get("/api/info/__health")).json();
        return h.renders.active + h.renders.queued;
      })
      .toBe(0);
    await clean(filename);
  }
});

test("offline OCR turns a scanned page into searchable PDF and can be undone", async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  let filename = "";
  try {
    await page.goto("/");
    const png = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 1190;
      c.height = 1684;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = "black";
      ctx.font = "48px Arial";
      ctx.fillText("MAGICPDF OCR TEST", 100, 180);
      ctx.font = "32px Arial";
      ctx.fillText("Documento escaneado en espanol.", 100, 260);
      return c.toDataURL("image/png").split(",")[1];
    });
    const pdf = await PDFDocument.create(),
      image = await pdf.embedPng(Buffer.from(png, "base64"));
    pdf
      .addPage([595, 842])
      .drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
    pdf.addPage([595, 842]).drawText("Texto digital existente", { x: 60, y: 760 });
    const uploaded = page.waitForResponse((r) =>
      r.url().endsWith("/api/upload"),
    );
    await page
      .locator("input[type=file]")
      .first()
      .setInputFiles({
        name: "pro-scan-test.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from(await pdf.save()),
      });
    filename = (await (await uploaded).json()).documents[0].filename;
    await page.locator(".scan-hint").getByRole("button", { name: "Reconocer texto" }).click();
    await page.getByLabel("Idioma", { exact: true }).selectOption("eng");
    await page.getByPlaceholder("1-3, 5").fill("1-2");
    const ocr = page.waitForResponse((r) => r.url().endsWith("/api/ocr"), {
      timeout: 75000,
    });
    await page.getByRole("button", { name: "Reconocer páginas" }).click();
    const response = await ocr;
    const data = await response.json();
    expect(data.error || response.status()).toBe(200);
    expect(data.results[0].text).toContain("MAGICPDF OCR TEST");
    expect(data.results[1].text).toContain("Página omitida");
    await expect(page.locator(".reader .textLayer").first()).toContainText(
      "MAGICPDF",
    );
    const lines = await (await request.get(`/api/lines/${filename}/1`)).json();
    expect(JSON.stringify(lines)).toContain("MAGICPDF");
    await page.getByRole("button", { name: "Cerrar panel", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Deshacer", exact: true }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "Deshacer", exact: true }).click();
    await expect
      .poll(async () => {
        const result = await (
          await request.get(`/api/lines/${filename}/1`)
        ).json();
        return result.lines.length;
      })
      .toBe(0);
    const images = await (
      await request.get(`/api/images/${filename}/1`)
    ).json();
    const moved = await request.post("/api/image-edit", {
      data: {
        filename,
        page: 1,
        image: images.images[0].image,
        action: "move",
        rect: [20, 20, 300, 420],
      },
    });
    expect(moved.ok(), await moved.text()).toBeTruthy();
    const movedImages = await (
      await request.get(`/api/images/${filename}/1`)
    ).json();
    expect(movedImages.images[0].box.map(Math.round)).toEqual([
      20, 20, 300, 420,
    ]);
  } finally {
    await page.close();
    await expect
      .poll(async () => {
        const h = await (await request.get("/api/info/__health")).json();
        return h.renders.active + h.renders.queued;
      })
      .toBe(0);
    await clean(filename);
  }
});

test("editing a scan replaces its visible letters in the same viewer", async ({ page }) => {
  test.setTimeout(90000);
  await page.goto("/");
  const imageBytes = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1000;
    canvas.height = 800;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "black";
    context.font = "60px Arial";
    context.fillText("TEXTO ORIGINAL", 100, 180);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(Buffer.from(imageBytes, "base64"));
  pdf.addPage([500, 400]).drawImage(image, { x: 0, y: 0, width: 500, height: 400 });
  const uploaded = page.waitForResponse(r => r.url().endsWith("/api/upload"));
  await page.locator("input[type=file]").first().setInputFiles({
    name: "escaneo-visible.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()),
  });
  const filename = (await (await uploaded).json()).documents[0].filename;
  try {
    const canvas = page.locator(".reader .canvasWrapper canvas").first();
    await expect(canvas).toBeVisible();
    const pixels = () => canvas.evaluate(el => {
      const surface = el as HTMLCanvasElement;
      const { data } = surface.getContext("2d")!.getImageData(0, 0, surface.width, surface.height);
      return data.reduce((hash, byte) => Math.imul(hash ^ byte, 16777619), 2166136261);
    });
    // A visible canvas can still be blank while PDF.js decodes the scan.
    const hasInk = () => canvas.evaluate(el => {
      const surface = el as HTMLCanvasElement;
      const { data } = surface.getContext("2d")!.getImageData(0, 0, surface.width, surface.height);
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 255 && data[i] < 100) return true;
      }
      return false;
    });
    await expect.poll(hasInk).toBe(true);
    const before = await pixels();
    await page.getByRole("button", { name: "Editar PDF", exact: true }).click();
    const recognized = page.waitForResponse(response => response.url().endsWith("/api/ocr"));
    await page.getByRole("button", { name: "Reconocer y editar" }).click();
    const response = await recognized;
    const data = await response.json();
    expect(data.error || response.status()).toBe(200);
    expect(data.results[0].words, data.results[0].text).toBeGreaterThan(0);
    const target = page.getByRole("button", { name: /^Editar texto: .*ORIGINAL/ });
    await target.click();
    await expect.poll(hasInk).toBe(true);
    expect(await pixels()).toBe(before);
    const input = page.getByRole("textbox", { name: "Editar texto del PDF" });
    await input.fill((await input.inputValue()).replace("ORIGINAL", "NUEVO"));
    await input.press("Control+Enter");
    await expect(page.locator(".reader .textLayer").first()).toContainText("NUEVO");
    await expect(page.locator(".reader .textLayer").first()).not.toContainText("ORIGINAL");
    await expect.poll(hasInk).toBe(true);
    await expect.poll(pixels).not.toBe(before);
  } finally {
    await page.close();
    await clean(filename);
  }
});
