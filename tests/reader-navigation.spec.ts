import { test, expect } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import fs from "node:fs/promises";
import path from "node:path";

test("búsqueda bajo demanda, filtros y navegación en un PDF largo", async ({ page, request }) => {
  const pdf = await PDFDocument.create();
  for (let n = 1; n <= 120; n++) {
    const sheet = pdf.addPage([595, 842]);
    sheet.drawText(n === 1 ? "Café cafe cafes CAFÉ" : "Hoja " + n, { x: 50, y: 740 });
  }
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    // Count PDF.js text reads, including those for pages never displayed.
    const send = Worker.prototype.postMessage;
    (window as any).textReads = 0;
    Worker.prototype.postMessage = function (...args: Parameters<typeof send>) {
      if (args[0]?.action === "GetTextContent") (window as any).textReads++;
      return Reflect.apply(send, this, args);
    };
  });
  let filename = "";
  try {
    await page.goto("/");
    const upload = page.waitForResponse(r => r.url().endsWith("/api/upload"));
    await page.locator("input[type=file]").first().setInputFiles({
      name: "Busqueda.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()),
    });
    filename = (await (await upload).json()).documents[0].filename;
    await expect(page.locator(".textLayer").first()).toContainText("Café");
    await page.getByRole("button", { name: "Mostrar páginas", exact: true }).click();
    const rail = page.getByLabel("Páginas del documento");
    const current = rail.locator('[aria-current="page"]');
    await expect(current).toBeInViewport();
    expect(await rail.locator("button").count()).toBeLessThan(12);
    await current.press("End");
    await expect(current).toHaveText("120");
    await expect(current).toBeFocused();
    await expect(current).toBeInViewport();
    await current.press("ArrowUp");
    await expect(current).toHaveText("119");
    await current.press("Home");
    await expect(current).toHaveText("1");
    await expect(current).toBeInViewport();

    await page.keyboard.press("Control+f");
    const field = page.getByRole("textbox", { name: "Buscar texto" });
    const count = page.locator(".reader-search [aria-live]");
    await expect(field).toBeFocused();
    await field.fill("   ");
    await expect(count).toBeEmpty();
    await expect(rail.locator("img").first()).toHaveJSProperty("complete", true);
    const reads = () => page.evaluate(() => (window as any).textReads);
    expect(await reads()).toBeLessThan(30);
    await field.fill("cafe");
    await expect(count).toHaveText("1 / 4");
    await expect.poll(reads).toBeGreaterThanOrEqual(120);
    await field.press("Enter");
    await expect(count).toHaveText("2 / 4");
    await field.press("Shift+Enter");
    await expect(count).toHaveText("1 / 4");
    await page.getByLabel("Palabra completa").check();
    await expect(count).toHaveText("1 / 3");
    await page.getByLabel("Distinguir tildes").check();
    await expect(count).toHaveText("1 / 1");
    await page.getByLabel("Mayúsculas", { exact: true }).check();
    await field.fill("CAFE");
    await expect(count).toHaveText("Sin resultados");
    await expect(page.getByLabel("Siguiente coincidencia")).toBeDisabled();
    await field.fill("CAFÉ");
    await expect(count).toHaveText("1 / 1");
    await field.press("Escape");
    await expect(page.getByRole("button", { name: "Buscar", exact: true })).toBeFocused();
    await expect(page.locator(".textLayer .highlight")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await expect.poll(async () => {
      const { renders } = await (await request.get("/api/info/__health")).json();
      return renders.active + renders.queued;
    }).toBe(0);
    if (filename) {
      await fs.rm(path.join("storage/uploads", filename), { force: true });
      for (const name of await fs.readdir("storage/temp")) {
        if (name.startsWith("render_" + path.basename(filename, ".pdf") + "_"))
          await fs.rm(path.join("storage/temp", name), { force: true });
      }
    }
  }
});
