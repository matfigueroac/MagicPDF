import { test, expect } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import fs from "node:fs/promises";
import path from "node:path";

test("home, grouped document tools and linked day/night paper", async ({ page, request }) => {
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([595, 842]).drawText("Menus y papel sincronizados", { x: 60, y: 740, size: 20, font });
  let filename = "";
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      localStorage.setItem("magicpdf_theme", "light");
      localStorage.setItem("magicpdf.reading", "sepia");
    });
    await page.goto("/");
    const bar = page.getByRole("banner", { name: "Barra principal" });
    const open = page.getByRole("main").getByRole("button", { name: "Abrir PDF", exact: true });
    const home = bar.getByLabel("Inicio", { exact: true });
    const toggle = bar.getByRole("button", { name: "Cambiar tema", exact: true });
    await expect(open).toBeVisible();
    await expect(bar.getByText(/Versión /)).toBeHidden();
    await expect(bar.getByRole("button", { name: "Abrir PDF", exact: true })).toHaveCount(0);
    await home.click();
    await expect(bar.getByText(/MagicPDF Pro · Versión \d/)).toBeVisible();
    await home.click();
    const upload = page.waitForResponse(r => r.url().endsWith("/api/upload"));
    await page.locator("input[type=file]").first().setInputFiles({ name: "toolbar-theme-test.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) });
    filename = (await (await upload).json()).documents[0].filename;
    await expect(page.locator(".reader .textLayer").first()).toContainText("Menus y papel");
    await expect(bar.getByRole("tab", { selected: true })).toHaveText("toolbar-theme-test.pdf");
    expect(await page.locator(".workspace-bar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    const canvas = await page.locator(".reader canvas").first().elementHandle();
    const pages = page.getByRole("button", { name: "Mostrar páginas", exact: true });
    const layers = page.getByRole("button", { name: "Capas", exact: true });
    const tools = page.getByLabel("Herramientas", { exact: true });
    const options = page.getByLabel("Opciones de lectura", { exact: true });
    await pages.click();
    await expect(page.getByLabel("Páginas del documento")).toBeVisible();
    await pages.click();
    await expect(page.getByLabel("Páginas del documento")).toHaveCount(0);
    await tools.click();
    await layers.click();
    await expect(page.getByLabel("Panel de capas", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cerrar panel de capas", exact: true }).click();
    await expect(page.getByLabel("Panel de capas", { exact: true })).toHaveCount(0);

    const paper = page.getByLabel("Color de lectura"), scroll = page.locator(".reader-scroll");
    await expect(paper).toHaveValue("sepia");
    await toggle.click();
    await expect(paper).toHaveValue("night");
    await expect(scroll).toHaveClass(/reading-night/);
    await expect.poll(() => page.locator(".reader .page").first().evaluate(el => getComputedStyle(el).filter)).toContain("invert");
    await page.screenshot({ path: "work/toolbar-night-verified.png" });
    await toggle.click();
    await expect(paper).toHaveValue("sepia");
    await expect(scroll).toHaveClass(/reading-sepia/);
    await options.click();
    await paper.selectOption("normal");
    await toggle.click();
    await expect(paper).toHaveValue("night");
    await toggle.click();
    await expect(paper).toHaveValue("normal");
    await expect(scroll).toHaveClass(/reading-normal/);
    await options.click();
    await paper.selectOption("night");
    await expect(page.locator("html")).toHaveClass(/dark/);
    await paper.selectOption("sepia");
    await expect(page.locator("html")).not.toHaveClass(/dark/);
    expect(await canvas!.evaluate(el => el === document.querySelector(".reader canvas"))).toBeTruthy();

    await tools.click();
    await expect(options.locator("..")).not.toHaveAttribute("open", "");
    await expect(page.getByRole("button", { name: "OCR local", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Formulario", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cuadro de texto", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Insertar cuadro de texto", exact: true })).toHaveCount(1);
    await page.getByRole("button", { name: "Unir PDF", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Unir Múltiples PDFs en Uno Solo" })).toBeVisible();
    await tools.click();
    await page.locator(".workspace-bar").getByRole("button", { name: "Dividir PDF", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dividir PDF en Partes" })).toBeVisible();
    await tools.click();
    await page.getByRole("button", { name: "Organizar páginas", exact: true }).click();
    await expect(page.getByRole("button", { name: "Rotar Todo 90°" })).toBeVisible();
    await page.getByRole("button", { name: "Volver a lectura", exact: true }).click();
    await expect(paper).toHaveValue("sepia");
    await expect(page.locator(".reader .textLayer").first()).toContainText("Menus y papel");
    await expect(page.locator(".reader-loading")).toHaveCount(0);
    await page.screenshot({ path: "work/toolbar-day-verified.png" });
    for (const width of [1440, 1280, 1100, 960]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.locator(".workspace-bar").evaluate(el => el.scrollWidth <= el.clientWidth), `Toolbar fits ${width}px`).toBeTruthy();
    }
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await expect.poll(async () => {
      const health = await (await request.get("/api/info/__health")).json();
      return health.renders.active + health.renders.queued;
    }).toBe(0);
    if (filename) {
      await fs.rm(path.join("storage/uploads", filename), { force: true });
      for (const name of await fs.readdir("storage/temp"))
        if (name.startsWith(`render_${path.basename(filename, ".pdf")}_`)) await fs.rm(path.join("storage/temp", name), { force: true });
    }
  }
});
