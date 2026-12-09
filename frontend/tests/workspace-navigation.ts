// Six-stage navigation: the 剪辑 sequence stage precedes per-work editing; Sound precedes delivery.
import type { Page } from "@playwright/test";

/** Examples remain optional and collapsed in the shared library for every engine. */
export async function openExamples(page: Page) {
  await page.getByRole("navigation", { name: "创作流程" }).getByRole("button", { name: "作品", exact: true }).click();
  const disclosure = page.locator(".workspace-library details");
  if ((await disclosure.getAttribute("open")) === null)
    await disclosure.locator("summary").click();
}

/** Navigate through the same common stage controls used by every source adapter. */
export async function openDelivery(page: Page) {
  await page.getByRole("button", { name: "交付", exact: true }).click();
}
export async function openPreview(page: Page) {
  await page
    .getByRole("button", { name: "代码", exact: true })
    .click();
}
