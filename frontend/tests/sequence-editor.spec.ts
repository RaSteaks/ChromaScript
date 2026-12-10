// The 剪辑 stage: NLE layout, keyboard editing, revision-checked save and clip feedback.
import { test, expect, type Page } from "./thumbnail-fixture";
import AxeBuilder from "@axe-core/playwright";
import type { MotionReply, SceneReply } from "../src/types";

async function setup(page: Page) {
  const session = await (await page.request.get("/api/session")).json();
  async function call<T>(operation: string, args: unknown): Promise<T> {
    const reply = await page.request.post(`/api/operations/${operation}`, {
      headers: { Authorization: `Bearer ${session.token}` },
      data: args,
    });
    expect(reply.ok(), await reply.text()).toBe(true);
    return reply.json();
  }
  const { project } = await call<{ project: { id: string } }>(
    "create_project",
    {
      name: `剪辑 ${Date.now()}`,
    },
  );
  const wgsl = await call<SceneReply>("create_scene", {
    project_id: project.id,
    template_id: "gradient",
  });
  const react = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
    spec: {
      engine: "remotion-sdr-v1",
      name: "React 片头",
      width: 320,
      height: 180,
      frames: 30,
      fps: { numerator: 30, denominator: 1 },
      code: 'import React from "react"; import {useCurrentFrame} from "remotion"; export default function Animation() { return <div style={{color:"white",background:"#243746",height:"100%"}}>Frame {useCurrentFrame()}</div>; }',
    },
  });
  await page.goto("/");
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await page.getByRole("button", { name: "剪辑", exact: true }).click();
  await expect(page.getByRole("toolbar", { name: "剪辑工具" })).toBeVisible();
  return { call, project, wgsl, react };
}

const pool = (page: Page) => page.getByRole("listbox", { name: "素材" });

test("media pool edits clips in with insert/overwrite and razor at the playhead", async ({
  page,
}) => {
  const { call, project, wgsl, react } = await setup(page);
  // Overwrite the React work at frame 0, then insert WGSL at the playhead.
  await pool(page)
    .getByRole("option", { name: /React 片头/ })
    .click();
  await page.keyboard.press(".");
  const clips = page.locator(".timeline-track.video .timeline-clip");
  await expect(clips).toHaveCount(1);
  await expect(page.locator(".viewer-status")).toContainText(
    "SDR 网页截图 · sRGB",
  );
  await page.keyboard.press("End");
  await pool(page)
    .getByRole("option", { name: new RegExp(wgsl.scene.name) })
    .click();
  await page.keyboard.press(",");
  await expect(clips).toHaveCount(2);

  // Razor at frame 10 splits only the clip under the playhead.
  await page.keyboard.press("Home");
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  await expect(clips).toHaveCount(3);
  await expect(page.locator(".timeline-corner")).toHaveText("00:00:00:10");

  // Undo/redo is one step per edit.
  await page.keyboard.press("Meta+z");
  await expect(clips).toHaveCount(2);
  await page.keyboard.press("Meta+Shift+z");
  await expect(clips).toHaveCount(3);

  await page.keyboard.press("Meta+s");
  await expect(page.locator(".sequence-toolbar .save-state")).toContainText(
    "已保存",
  );
  const saved = await call<{
    sequence: {
      tracks: {
        clips: {
          work: { id: string };
          start_frame: number;
          source_start_frame: number;
          duration_frames: number;
        }[];
      }[];
    };
  }>("get_project_sequence", { project_id: project.id });
  const spans = saved.sequence.tracks[0].clips.map((c) => [
    c.work.id,
    c.start_frame,
    c.source_start_frame,
    c.duration_frames,
  ]);
  expect(spans).toEqual([
    [react.record.id, 0, 0, 10],
    [react.record.id, 10, 10, 20],
    [wgsl.record.id, 30, 0, 150],
  ]);
});

test("selected clip sends feedback that the agent queue can read", async ({
  page,
}) => {
  const { call, project, react } = await setup(page);
  await pool(page)
    .getByRole("option", { name: /React 片头/ })
    .click();
  await page.keyboard.press(".");
  await page.locator(".timeline-track.video .timeline-clip").first().click();
  const inspector = page.getByRole("region", { name: "片段属性与反馈" });
  await inspector.getByLabel("反馈内容").fill("把背景改成深红色");
  await inspector.getByRole("button", { name: /保存序列并发送/ }).click();
  await expect(inspector.locator(".feedback-item")).toContainText("等待 Agent");
  const queued = await call<{
    items: { message: string; work: { id: string }; status: string }[];
  }>("list_clip_feedback", { project_id: project.id });
  expect(queued.items[0]).toMatchObject({
    message: "把背景改成深红色",
    work: { id: react.record.id },
    status: "pending",
  });
  await page.getByRole("button", { name: "作品", exact: true }).click();
  await page.getByRole("button", { name: /Agent · 1 等待/ }).click();
  await page.getByRole("button", { name: /把背景改成深红色/ }).click();
  const clip = page.locator(".timeline-clip").first();
  await expect(clip).toHaveAttribute("aria-pressed", "true");
  await expect(clip).toContainText("等待");
  await expect(inspector).toBeVisible();
});

test("sequence editor accessibility", async ({ page }) => {
  await setup(page);
  const results = await new AxeBuilder({ page })
    .include(".sequence-editor")
    .analyze();
  expect(results.violations).toEqual([]);
});

test("pointer: drag media onto a track, trim the tail and move with snapping", async ({
  page,
}) => {
  await setup(page);
  const track = page.locator(".timeline-track.video").first();
  await pool(page)
    .getByRole("option", { name: /React 片头/ })
    .dragTo(track, { targetPosition: { x: 5, y: 20 } });
  const clip = page.locator(".timeline-track.video .timeline-clip").first();
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute("aria-label", /00:00:00:00 起，30 帧/);
  // WebKit under Playwright swallows the first mousedown after a simulated
  // HTML5 drag; a plain click (which also selects the clip) clears that state.
  await clip.click();
  // Drag the tail handle left by ~10 frames (zoom is px per frame).
  const box = (await clip.boundingBox())!;
  const perFrame = box.width / 30;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width - 2 - perFrame * 10,
    box.y + box.height / 2,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect(clip).toHaveAttribute("aria-label", /20 帧/);
  // Undo restores the full length in one step.
  await page.keyboard.press("Meta+z");
  await expect(clip).toHaveAttribute("aria-label", /30 帧/);
});

test("whole-sequence delivery freezes the saved revision (submission intercepted)", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  const seq = await call<{
    revision_id: string;
    sequence: Record<string, unknown>;
  }>("get_project_sequence", { project_id: project.id });
  const saved = await call<{ revision_id: string }>("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: seq.revision_id,
    sequence: {
      ...seq.sequence,
      tracks: [
        {
          name: "V1",
          enabled: true,
          clips: [
            {
              id: "c_one",
              work: { kind: "scene", id: wgsl.record.id },
              start_frame: 0,
              source_start_frame: 0,
              duration_frames: 30,
              label: "",
            },
          ],
        },
      ],
    },
  });
  // Never start a real render from UI tests: capture the frozen request instead.
  let request: Record<string, unknown> | null = null;
  await page.route(
    "**/api/operations/submit_sequence_render",
    async (route) => {
      request = route.request().postDataJSON();
      await route.fulfill({
        status: 400,
        json: { error: { code: "test_intercepted", message: "测试拦截" } },
      });
    },
  );
  await page.reload();
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await page.getByRole("button", { name: "交付", exact: true }).click();
  const panel = page.getByRole("region", { name: "整片交付（序列）" });
  await expect(panel).toContainText("1 个 · WGSL");
  await expect(panel).toContainText("00:00:01:00");
  await expect(panel.getByText(/预计目标需/)).toBeVisible({ timeout: 20000 });
  const quality = panel.getByLabel("编码质量", { exact: true });
  await quality.selectOption("balanced");
  await page.getByRole("button", { name: /^单个作品 ·/ }).click();
  await expect(panel).toBeHidden();
  await expect(
    page.getByRole("heading", { name: /^单个作品交付/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "整片序列", exact: true }).click();
  await expect(quality).toHaveValue("balanced");
  await panel.getByRole("button", { name: /提交整片交付/ }).click();
  await expect(panel).toContainText("测试拦截");
  expect(request).toMatchObject({
    project_id: project.id,
    expected_revision_id: saved.revision_id,
    output: {
      video: "srgb",
      master_bit_depth: null,
      video_quality: "balanced",
      render_scale: 1,
      render_workers: 1,
    },
  });
  // Leaving the stage unmounts the panel (regression: duplicate sibling keys).
  await page.getByRole("button", { name: "代码", exact: true }).click();
  await expect(page.locator(".sequence-delivery")).toHaveCount(0);
});

test("python engine previews through the daemon in the program monitor", async ({
  page,
}) => {
  const { call, project } = await setup(page);
  const py = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
    template_id: "python",
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await pool(page)
    .getByRole("option", { name: new RegExp(py.scene.name) })
    .click();
  await page.keyboard.press(".");
  await expect(page.locator(".timeline-clip.engine-python")).toHaveCount(1);
  await expect(page.locator(".sequence-viewer img.viewer-image")).toBeVisible({
    timeout: 30000,
  });
});

test("ladder persists and page shortcuts leave editable controls alone", async ({
  page,
}) => {
  const { project } = await setup(page);
  const ladder = page.getByRole("radiogroup", { name: "监视器背景" });
  await ladder.getByRole("radio", { name: "N8", exact: true }).check();
  await expect(page.locator(".viewer-picture")).toHaveCSS(
    "background-color",
    "rgb(200, 200, 200)",
  );
  await page.reload();
  await expect(
    ladder.getByRole("radio", { name: "N8", exact: true }),
  ).toBeChecked();
  await page.getByLabel("当前项目").selectOption(project.id);
  const tabs = page.getByRole("navigation", { name: "创作流程" });
  await tabs.getByRole("button", { name: "剪辑", exact: true }).focus();
  await page.keyboard.press("Shift+Digit3");
  await expect(
    tabs.getByRole("button", { name: "代码", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  const selector = page.getByLabel("当前作品", { exact: true });
  await selector.focus();
  await page.keyboard.press("Shift+Digit5");
  await expect(selector).toBeFocused();
  await expect(page.locator(".preview-stage")).toHaveCSS(
    "background-color",
    "rgb(200, 200, 200)",
  );
});

test("unseen revisions survive navigation until their clip is presented", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  await pool(page)
    .getByRole("option", { name: new RegExp(wgsl.scene.name) })
    .click();
  await page.keyboard.press(".");
  // Inserting a pool item reads its source asynchronously; save the inserted
  // sequence only after the normal toolbar reports an editable draft.
  await page.getByRole("button", { name: "保存序列", exact: true }).click();
  await expect(page.locator(".viewer-picture img")).toBeVisible();
  await expect(page.locator(".viewer-status")).toContainText(
    "sRGB 显示预览 · ACES 2.0",
  );
  await page.keyboard.press("End");
  await expect(page.getByText("空白 · 无片段")).toBeVisible();
  await call("update_scene", {
    scene_id: wgsl.record.id,
    expected_revision_id: wgsl.revision_id,
    spec: { ...wgsl.scene, code: wgsl.scene.code + "\n// updated" },
  });
  const clip = page.locator(".timeline-clip").first();
  await expect(clip).toContainText("新修订", { timeout: 10000 });
  await page.reload();
  await page.getByLabel("当前项目").selectOption(project.id);
  await expect(page.locator(".viewer-picture img")).toBeVisible();
  await expect(clip).not.toContainText("新修订");
});

test("toast stack preserves layout, pauses on hover and keeps errors dismissible", async ({
  page,
}) => {
  await setup(page);
  await page.getByRole("button", { name: "作品", exact: true }).click();
  const table = page.getByRole("table", { name: "作品列表" });
  await expect(table.getByRole("row")).toHaveCount(3);
  const top = (await table.boundingBox())!.y;
  await page.getByRole("button", { name: "刷新作品列表" }).click();
  const status = page
    .locator("#workspace-toasts")
    .getByRole("status")
    .filter({ hasText: "刷新作品已完成" });
  await status.hover();
  await page.waitForTimeout(4150);
  await expect(status).toBeVisible();
  expect((await table.boundingBox())!.y).toBe(top);
  await page.mouse.move(3, 100);
  await expect(status).toHaveCount(0);
  await page.route("**/api/operations/duplicate_work", (route) =>
    route.fulfill({
      status: 409,
      json: { error: { message: "复制失败，请重试。" } },
    }),
  );
  await table.getByRole("button", { name: "复制为独立作品" }).first().click();
  const error = page.locator("#workspace-toasts").getByRole("alert");
  await expect(error).toContainText("复制失败");
  await page.waitForTimeout(4100);
  await error.getByRole("button", { name: "关闭提示" }).click();
  await expect(error).toHaveCount(0);
});

test("question mark opens shortcut help outside editors and restores the opener", async ({
  page,
}) => {
  await setup(page);
  const trigger = page.getByRole("button", { name: "快捷键 ?" });
  await trigger.focus();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "快捷键" });
  await expect(help).toBeVisible();
  for (const group of ["全局", "剪辑", "播放"])
    await expect(
      help.getByRole("heading", { name: group, exact: true }),
    ).toBeVisible();
  expect(
    (await new AxeBuilder({ page }).include("dialog[open]").analyze())
      .violations,
  ).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.getByLabel("搜索媒体").fill("?");
  await page.keyboard.press("?");
  await expect(help).not.toBeVisible();
});

test("work table sorts names and dates, duplicates independently and opens a keyboard row", async ({
  page,
}) => {
  const { wgsl } = await setup(page);
  await page.getByRole("button", { name: "作品", exact: true }).click();
  const table = page.getByRole("table", { name: "作品列表" });
  await expect(table.locator("tbody tr")).toHaveCount(2);
  const name = table.getByRole("columnheader", { name: "名称" });
  await name.getByRole("button").click();
  await expect(name).toHaveAttribute("aria-sort", "ascending");
  const names = await table
    .locator("tbody tr td:nth-child(2)")
    .allTextContents();
  await name.getByRole("button").click();
  await expect(table.locator("tbody tr td:nth-child(2)")).toHaveText(
    names.reverse(),
  );
  await table.getByRole("button", { name: "更新时间" }).click();
  await expect(
    table.getByRole("columnheader", { name: "更新时间" }),
  ).toHaveAttribute("aria-sort", "descending");
  const row = table.getByRole("row").filter({
    has: page.getByRole("button", { name: wgsl.scene.name, exact: true }),
  });
  await row.getByRole("button", { name: "复制为独立作品" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#workflow-title")).toHaveText("代码");
  await expect(page.getByLabel("当前作品", { exact: true })).toHaveValue(
    "wgsl:" + wgsl.record.id,
  );
});

test("agent queue selects the feedback clip and seeks its attached sequence frame", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  const clip = {
    id: "clip_feedback_target",
    work: { kind: "scene", id: wgsl.record.id },
    start_frame: 24,
    source_start_frame: 3,
    duration_frames: 24,
    label: "目标片段",
  };
  const saved = await call<{ revision_id: string }>("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: "0",
    sequence: {
      width: 320,
      height: 180,
      fps: { numerator: 30, denominator: 1 },
      tracks: [{ name: "V1", enabled: true, clips: [clip] }],
    },
  });
  await call("send_clip_feedback", {
    project_id: project.id,
    sequence_revision_id: saved.revision_id,
    clip_id: clip.id,
    frame: 31,
    message: "检查附帧",
  });
  await page.reload();
  await page.getByLabel("当前项目").selectOption(project.id);
  await page.getByRole("button", { name: "作品", exact: true }).click();
  const trigger = page.getByRole("button", { name: /Agent · 1 等待/ });
  await trigger.click();
  const row = page.getByRole("button", { name: /目标片段.*检查附帧/ });
  await row.focus();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await row.click();
  await expect(page.locator("#workflow-title")).toHaveText("剪辑");
  await expect(page.locator(".timeline-clip[aria-pressed=true]")).toContainText(
    "目标片段",
  );
  await expect(page.locator(".timeline-corner")).toHaveText("00:00:01:01");
  await expect(page.locator(".viewer-status")).toContainText("源帧 10");
});

test("visible filmstrip decodes source tiles and collapses below one tile", async ({
  page,
}) => {
  const { wgsl } = await setup(page);
  await pool(page)
    .getByRole("option", { name: new RegExp(wgsl.scene.name) })
    .click();
  await page.keyboard.press(".");
  const clip = page.locator(".timeline-clip.engine-wgsl");
  const first = clip.locator(".work-thumbnails img").first();
  await expect(first).toBeVisible();
  expect(
    await first.evaluate((image) => (image as HTMLImageElement).naturalHeight),
  ).toBe(32);
  const shrink = page.getByRole("button", { name: /缩小时间线/ });
  for (let i = 0; i < 12; i++) await shrink.click();
  await expect(clip.locator(".work-thumbnails")).toHaveCount(0);
  await expect(clip.locator(".clip-title")).toHaveText(wgsl.scene.name);
});

test("reopened cut saves cleanly and guards only unsaved edits", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  await call("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: "0",
    sequence: {
      width: 1920,
      height: 1080,
      tracks: [
        {
          clips: [
            {
              id: "shot",
              work: { kind: "scene", id: wgsl.record.id },
              start_frame: 0,
              source_start_frame: 41,
              duration_frames: 20,
            },
          ],
        },
      ],
    },
  });
  const rendered = page.waitForRequest(
    (req) =>
      req.url().endsWith("/render_live_preview") &&
      req.postDataJSON()?.request.frame === 41,
  );
  await page.reload();
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await page.getByRole("button", { name: "剪辑", exact: true }).click();
  expect((await rendered).postDataJSON().request).toMatchObject({
    width: 1920,
    height: 1080,
  });
  await page.locator(".timeline-clip.engine-wgsl").click();
  await page.getByLabel("片段名称").fill("Renamed");
  await page.getByLabel("片段名称").press("Enter");
  const warns = () =>
    page.evaluate(
      () =>
        !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    );
  await expect.poll(warns).toBe(true);
  await page.getByRole("button", { name: "保存序列", exact: true }).click();
  await expect(page.locator(".sequence-toolbar .save-state")).toContainText(
    "已保存",
  );
  await expect.poll(warns).toBe(false);
  await page.getByRole("button", { name: "交付整片" }).click();
  await expect(
    page.getByRole("button", { name: "提交整片交付" }),
  ).toBeEnabled();
});

test("draft soundtrack previews new assets and survives pool refresh", async ({
  page,
}) => {
  const { call, project } = await setup(page);
  const createTone = (name: string) =>
    call<{ asset: { id: string } }>("create_audio", {
      project_id: project.id,
      name,
      spec: {
        duration_seconds: 5,
        events: [{ waveform: "sine", frequency_hz: 220, duration_seconds: 5 }],
      },
    });
  await page.getByRole("button", { name: "声音", exact: true }).click();
  const { asset } = await createTone("Draft tone");
  await page.getByRole("button", { name: "剪辑", exact: true }).click();
  await pool(page)
    .getByRole("option", { name: /Draft tone/ })
    .click();
  await page.keyboard.press(".");
  const media = page.locator(".sequence-editor .preview-audio audio");
  await expect(media).toHaveAttribute("src", "/api/artifacts/" + asset.id);
  expect(
    (
      await call<{ timeline: { clips: unknown[] } }>("get_project_audio", {
        project_id: project.id,
      })
    ).timeline.clips,
  ).toHaveLength(0);
  await expect.poll(() => media.evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThan(1);
  await page.getByRole("button", { name: "播放（空格）", exact: true }).click();
  await expect.poll(() => media.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0.1);
  await page.getByRole("button", { name: "暂停（空格）", exact: true }).click();
  await createTone("Second tone");
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await expect(
    pool(page).getByRole("option", { name: /Second tone/ }),
  ).toBeVisible();
  await expect(media).toHaveCount(1);
  await page
    .locator(".timeline-clip")
    .filter({ hasText: "Draft tone" })
    .click();
  await page.keyboard.press("Backspace");
  await expect(media).toHaveCount(0);
});

test("Python uses sequence frame and canvas, and exports without a browser renderer", async ({
  page,
}) => {
  await page.route(
    "**/api/operations/get_motion_capabilities",
    async (route) => {
      const caps = await (await route.fetch()).json();
      await route.fulfill({
        json: { ...caps, render_available: false, browser: null },
      });
    },
  );
  const { call, project } = await setup(page);
  const work = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
    spec: {
      engine: "python-float-v1",
      name: "frame witness",
      frames: 12,
      width: 64,
      height: 32,
      fps: { numerator: 24, denominator: 1 },
      source_color_space: "ACEScg",
      code: "import numpy as np\n\ndef render(t, frame, width, height):\n    return np.full((height,width,3), frame, dtype=np.float32)",
    },
  });
  await call("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: "0",
    sequence: {
      width: 32,
      height: 16,
      fps: { numerator: 30, denominator: 1 },
      tracks: [
        {
          clips: [
            {
              id: "cut",
              work: { kind: "motion_scene", id: work.record.id },
              start_frame: 0,
              source_start_frame: 30,
              duration_frames: 2,
            },
          ],
        },
      ],
    },
  });
  const frame = page.waitForResponse(
    (res) =>
      res.url().endsWith("/render_motion_frame") &&
      res.request().postDataJSON().spec.name === "frame witness" &&
      res.request().postDataJSON().spec.width === 32,
  );
  const rendered = await frame;
  expect(rendered.request().postDataJSON()).toMatchObject({
    spec: {
      width: 32,
      height: 16,
      frames: 32,
      fps: { numerator: 30, denominator: 1 },
    },
    frame: 30,
  });
  expect((await rendered.json()).maximum[0]).toBe(30);
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await pool(page)
    .getByRole("option", { name: /frame witness/ })
    .dblclick();
  await expect(page.locator("#workflow-title")).toHaveText("代码");
  await page.getByRole("button", { name: "交付", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "导出动画", exact: true }),
  ).toBeEnabled();
});
