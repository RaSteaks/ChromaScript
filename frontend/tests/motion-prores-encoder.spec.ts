import { test, expect, type Page, type Route } from "./thumbnail-fixture";
import AxeBuilder from "@axe-core/playwright";
import type {
  Capability,
  MotionDeliveryOptions,
  MotionReply,
} from "../src/types";
import { openDelivery } from "./workspace-navigation";

// Discovery is rewritten in the browser only, so both detection outcomes are
// exercised on any machine. Submission is intercepted: no render job is created.
async function setup(page: Page, engineAvailable: boolean) {
  const session = await (await page.request.get("/api/session")).json();
  async function call<T>(operation: string, data: unknown): Promise<T> {
    const reply = await page.request.post(`/api/operations/${operation}`, {
      headers: { Authorization: `Bearer ${session.token}` },
      data,
    });
    expect(reply.ok(), await reply.text()).toBe(true);
    return reply.json();
  }
  await page.route(
    "**/api/operations/get_motion_delivery_options",
    async (route: Route) => {
      const response = await route.fetch();
      const reply = (await response.json()) as MotionDeliveryOptions;
      for (const video of reply.videos)
        for (const encoder of video.encoders || [])
          if (encoder.value === "hardware")
            Object.assign(
              encoder,
              engineAvailable
                ? { available: true, reason: "" }
                : { available: false, reason: "测试：未检测到 ProRes 引擎" },
            );
      await route.fulfill({ response, json: reply });
    },
  );
  const { project } = await call<{ project: { id: string } }>(
    "create_project",
    { name: `ProRes 编码器 ${Date.now()}` },
  );
  const created = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
  });
  const saved = await call<MotionReply>("update_motion_scene", {
    scene_id: created.record.id,
    expected_revision_id: created.revision_id,
    spec: { ...created.scene, width: 320, height: 180, frames: 12 },
  });
  const options = await call<NonNullable<Capability["delivery_export"]>>(
    "get_delivery_export_options",
    {},
  );
  await page.goto("/");
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await page.getByRole("navigation", { name: "创作流程" }).getByRole("button", { name: "代码", exact: true }).click();
  await page
    .getByLabel("当前作品", { exact: true })
    .selectOption(`motion:${saved.record.id}`);
  await openDelivery(page);
  await expect(page.getByLabel("视频输出", { exact: true })).toBeEnabled();
  await page
    .getByLabel("导出位置", { exact: true })
    .fill(options.default_directory);
}

test("ProRes HQ encoder choice shows detection, persists across HQ transfers and is submitted", async ({
  page,
}) => {
  await setup(page, true);
  const video = page.getByLabel("视频输出", { exact: true });
  const encoder = page.getByLabel("ProRes 编码器", { exact: true });
  await expect(encoder).toHaveCount(0);
  await video.selectOption("prores-hq-pq");
  // Historical prores_ks remains the starting choice.
  await expect(encoder).toHaveValue("software");
  await expect(page.locator("#motion-prores-encoder-help")).toContainText(
    "已检测到本机 Apple ProRes 硬件引擎",
  );
  await encoder.selectOption("hardware");
  await video.selectOption("prores-hq-hlg");
  await expect(encoder).toHaveValue("hardware");
  // Leaving HQ resets to the H.264 default; returning starts from software again.
  await video.selectOption("srgb");
  await expect(encoder).toHaveCount(0);
  await expect(page.getByLabel("视频编码", { exact: true })).toHaveValue(
    "auto",
  );
  await video.selectOption("prores-hq-pq");
  await expect(encoder).toHaveValue("software");
  await encoder.selectOption("hardware");

  let submitted: { output?: { video?: string; video_encoder?: string } } = {};
  await page.route("**/api/operations/submit_motion_render", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({
      status: 409,
      json: { error: { code: "test", message: "测试拦截提交" } },
    });
  });
  const exportButton = page.getByRole("button", {
    name: "导出动画",
    exact: true,
  });
  await expect(exportButton).toBeEnabled({ timeout: 15000 });
  await exportButton.click();
  await expect(page.getByRole("alert").first()).toContainText("测试拦截提交");
  expect(submitted.output?.video).toBe("prores-hq-pq");
  expect(submitted.output?.video_encoder).toBe("hardware");
  // A refused submission keeps the explicit choice.
  await expect(encoder).toHaveValue("hardware");

  const delivery = page.locator(".motion-export-layout").first();
  expect(
    (
      await new AxeBuilder({ page })
        .include(".motion-export-layout")
        .exclude("iframe")
        .analyze()
    ).violations,
  ).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await delivery.scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});

test("an undetected ProRes engine is a visible, disabled option with its reason", async ({
  page,
}) => {
  await setup(page, false);
  await page
    .getByLabel("视频输出", { exact: true })
    .selectOption("prores-hq-srgb");
  const encoder = page.getByLabel("ProRes 编码器", { exact: true });
  await expect(encoder).toHaveValue("software");
  await expect(encoder.locator('option[value="hardware"]')).toBeDisabled();
  await expect(encoder.locator('option[value="hardware"]')).toContainText(
    "不可用",
  );
  await expect(page.locator("#motion-prores-encoder-help")).toContainText(
    "测试：未检测到 ProRes 引擎",
  );
  // Software remains a complete, exportable choice.
  await expect(
    page.getByRole("button", { name: "导出动画", exact: true }),
  ).toBeEnabled({ timeout: 15000 });
});
