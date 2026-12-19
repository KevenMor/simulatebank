/**
 * Interação humanizada para portais com antibot (reCAPTCHA v3 pontua o comportamento da página).
 * Mouse em curva Bézier com jitter, clique em ponto aleatório do elemento, digitação com atraso variável,
 * rolagem e pausas. Usado no Chrome real do Mac do escritório (IP local).
 */
import type { Locator, Page } from "playwright";

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const pause = (page: Page, a: number, b: number) => page.waitForTimeout(Math.round(rnd(a, b)));

const pos = new WeakMap<Page, { x: number; y: number }>();

export async function humanMove(page: Page, x: number, y: number): Promise<void> {
  const from = pos.get(page) ?? { x: rnd(80, 400), y: rnd(80, 300) };
  const c1 = { x: from.x + rnd(-120, 200), y: from.y + rnd(-120, 200) };
  const c2 = { x: x + rnd(-80, 80), y: y + rnd(-80, 80) };
  const steps = Math.round(rnd(18, 34));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const px = u ** 3 * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * x + rnd(-1.2, 1.2);
    const py = u ** 3 * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * y + rnd(-1.2, 1.2);
    await page.mouse.move(px, py);
    // mais devagar no começo e no fim do trajeto
    await page.waitForTimeout(Math.round(rnd(4, 14) * (1 + 1.5 * Math.abs(0.5 - t))));
  }
  pos.set(page, { x, y });
}

export async function humanClick(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded().catch(() => {});
  const box = await target.boundingBox();
  if (!box) {
    await target.click();
    return;
  }
  await humanMove(page, box.x + box.width * rnd(0.25, 0.75), box.y + box.height * rnd(0.3, 0.7));
  await pause(page, 80, 260);
  await page.mouse.down();
  await pause(page, 40, 120);
  await page.mouse.up();
  await pause(page, 250, 800);
}

export async function humanType(page: Page, target: Locator, text: string): Promise<void> {
  await humanClick(page, target);
  for (const ch of text) {
    await page.keyboard.type(ch);
    await pause(page, 60, 180);
    if (Math.random() < 0.06) await pause(page, 250, 700);
  }
  await pause(page, 300, 900);
}

/** Comportamento de leitura: passeia o mouse, rola um pouco e volta. Alimenta o score do reCAPTCHA v3. */
export async function humanBrowse(page: Page, ms = 4000): Promise<void> {
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await humanMove(page, rnd(60, vp.width - 60), rnd(60, vp.height - 60));
    if (Math.random() < 0.5) await page.mouse.wheel(0, Math.round(rnd(-160, 260)));
    await pause(page, 300, 1100);
  }
}
