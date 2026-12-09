import { test as base } from "@playwright/test";
export { expect, type Page, type Locator, type Route } from "@playwright/test";

// Motion strips are display decorations. Browser tests exercise the real UI
// with a PNG fixture, without starting a second production rendering browser.
const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=";
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.route(
      "**/api/operations/render_work_thumbnails",
      async (route) => {
        const args = route.request().postDataJSON();
        if (args.kind === "scene") return route.continue();
        await route.fulfill({
          json: {
            work: { kind: args.kind, id: args.work_id },
            revision_id: args.revision_id,
            frames: args.frames.map((frame: number) => ({
              frame,
              width: 1,
              height: 1,
              mime_type: "image/png",
              data: pixel,
            })),
          },
        });
      },
    );
    await use(page);
  },
});
