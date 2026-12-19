// The 剪辑 stage: NLE layout, keyboard editing, revision-checked save and clip feedback.
import { test, expect, type Page } from "./thumbnail-fixture";
import AxeBuilder from "@axe-core/playwright";
import type { SequenceReply } from "../src/sequence";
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

test("portrait first edit matches the draft, undoes atomically and fits both monitors", async ({
  page,
}, testInfo) => {
  const { call, project } = await setup(page);
  await call("create_motion_scene", {
    project_id: project.id,
    spec: {
      engine: "remotion-sdr-v1",
      name: "竖屏画幅",
      width: 1080,
      height: 1920,
      frames: 4632,
      fps: { numerator: 24, denominator: 1 },
      code: `export default function Picture() {
        return <div data-picture="" style={{width:"100%",height:"100%",background:"#345b59",
          border:"24px solid #d6c39f",boxSizing:"border-box",display:"grid",placeItems:"center",
          color:"white",fontSize:112}}>画幅</div>;
      }`,
    },
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  const work = pool(page).getByRole("option", { name: /竖屏画幅/ });
  await work.click();
  await page.keyboard.press(",");
  const toolbar = page.getByRole("toolbar", { name: "剪辑工具" });
  const raster = toolbar.getByRole("combobox", { name: "画幅", exact: true });
  const clock = toolbar.getByRole("combobox", { name: "帧率", exact: true });
  const monitor = page.locator(".program-monitor");
  const clip = page.locator(".timeline-clip.engine-react");
  const toast = page
    .locator(".workspace-toast")
    .filter({ hasText: "序列画幅已匹配作品：1080×1920 · 24 fps" });
  await expect(raster).toHaveValue("1080x1920");
  await expect(clock).toHaveValue("24/1");
  await expect(clip).toHaveCount(1);
  expect(
    (
      await call<SequenceReply>("get_project_sequence", {
        project_id: project.id,
      })
    ).revision_id,
  ).toBe("0");
  await toast.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(clip).toHaveCount(0);
  await expect(raster).toHaveValue("1920x1080");
  await expect(clock).toHaveValue("30/1");
  // Overwrite takes the same path. The source's 4632 authored frames stay 4632.
  await work.click();
  await page.keyboard.press(".");
  await expect(clock).toHaveValue("24/1");
  await page.getByRole("button", { name: "保存序列", exact: true }).click();
  await expect(toolbar.locator(".save-state")).toContainText("已保存");
  const saved = await call<SequenceReply>("get_project_sequence", {
    project_id: project.id,
  });
  expect(saved.sequence).toMatchObject({
    width: 1080,
    height: 1920,
    fps: { numerator: 24, denominator: 1 },
    tracks: [{ clips: [{ duration_frames: 4632 }] }],
  });
  // Measure the actual composition inside the real player, including its black bars.
  const iframe = monitor.locator('iframe[title="动画画面"]');
  const picture = iframe.contentFrame().locator("[data-picture]");
  async function checkFit(ratio: number, filename: string) {
    await expect
      .poll(async () => {
        const box = await picture.boundingBox();
        const holder = await iframe.boundingBox();
        const available = await monitor.locator(".viewer-picture").boundingBox();
        if (!box || !holder || !available) return Infinity;
        const height = Math.min(holder.height, holder.width / ratio);
        const width = height * ratio;
        return Math.max(
          // A nested toolbar or status row must not shrink the fitted preview.
          Math.abs(available.height - holder.height - 8), // 4px surround on each edge
          Math.abs(box.width - width),
          Math.abs(box.height - height),
          Math.abs(box.x - holder.x - (holder.width - width) / 2),
          Math.abs(box.y - holder.y - (holder.height - height) / 2),
        );
      })
      .toBeLessThan(2);
    const overflow = await monitor
      .locator(
        ".sequence-viewer, .viewer-picture, .viewer-layer:visible, .motion-preview-panel:visible",
      )
      .evaluateAll((nodes) =>
        nodes.some(
          (node) =>
            node.scrollHeight > node.clientHeight + 1 ||
            node.scrollWidth > node.clientWidth + 1,
        ),
      );
    expect(overflow).toBe(false);
    expect(
      await monitor.evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(filename + ".png") });
  }
  await expect(iframe).toBeVisible({ timeout: 20000 });
  await expect(toast).toBeHidden();
  for (const [width, height] of [
    [1000, 580],
    [1440, 900],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    await checkFit(9 / 16, `portrait-${width}x${height}`);
    await monitor.getByRole("button", { name: "大屏查看" }).click();
    const expanded = page.getByRole("dialog", { name: "节目监视器 · 大屏查看" });
    await expect(expanded).toBeVisible();
    expect(await expanded.boundingBox()).toMatchObject({ x: 0, y: 0, width, height });
    await expect(expanded.getByRole("group", { name: "播放控制" })).toBeInViewport();
    await checkFit(9 / 16, `expanded-${width}x${height}`);
    await picture.click(); // Escape from the sandbox must close the monitor too.
    await page.keyboard.press("Escape");
    await expect(expanded).toHaveCount(0);
  }
  // A deliberate landscape canvas still governs rendering. The inspector action
  // changes the entire draft's raster without moving edit points or its clock.
  await page.setViewportSize({ width: 1440, height: 900 });
  await raster.selectOption("1920x1080");
  await checkFit(16 / 9, "landscape-1440x900");
  await page.getByRole("button", { name: "将序列画幅改为 1080×1920" }).click();
  await expect(raster).toHaveValue("1080x1920");
  await expect(clock).toHaveValue("24/1");
  await toolbar.getByRole("button", { name: /撤销/ }).click();
  await expect(raster).toHaveValue("1920x1080");
});

test("first video edit stays on the audio cue across clock changes and undo", async ({
  page,
}) => {
  const { call, project, react } = await setup(page);
  const { asset } = await call<{ asset: { id: string } }>("create_audio", {
    project_id: project.id,
    name: "5 秒提示音",
    spec: { duration_seconds: 5, events: [{ duration_seconds: 5 }] },
  });
  await call("set_project_audio", {
    project_id: project.id,
    expected_revision_id: "0",
    timeline: { clips: [{ asset_id: asset.id }] },
  });
  await call("update_motion_scene", {
    scene_id: react.record.id,
    expected_revision_id: react.revision_id,
    spec: { ...react.scene, fps: { numerator: 24, denominator: 1 } },
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await expect(page.locator(".timeline-clip.audio")).toHaveCount(1);
  await pool(page)
    .getByRole("option", { name: /React 片头/ })
    .click();
  for (let frame = 0; frame < 7; frame++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.press("i");
  await page.keyboard.press("End");
  await page.keyboard.press("o");
  const playhead = page.getByRole("slider", { name: "时间线播放头" });
  const marks = page.locator(".transport-time.muted");
  await expect(playhead).toHaveAttribute("aria-valuenow", "150");
  await page.keyboard.press(",");
  await expect(playhead).toHaveAttribute("aria-valuenow", "120");
  await expect(marks).toContainText("入 00:00:00:06 出 00:00:05:00");
  const toolbar = page.getByRole("toolbar", { name: "剪辑工具" });
  await toolbar.getByRole("button", { name: /撤销/ }).click();
  await expect(playhead).toHaveAttribute("aria-valuenow", "150");
  // Frame 7 at 30 fps lies between frames on the 24 fps clock.
  await expect(marks).toContainText("入 00:00:00:07 出 00:00:05:00");
  await toolbar.getByRole("button", { name: /重做/ }).click();
  await expect(playhead).toHaveAttribute("aria-valuenow", "120");
  await toolbar.getByRole("button", { name: "保存序列", exact: true }).click();
  await expect(toolbar.locator(".save-state")).toContainText("已保存");
  const saved = await call<SequenceReply>("get_project_sequence", {
    project_id: project.id,
  });
  expect(saved.sequence).toMatchObject({
    fps: { numerator: 24, denominator: 1 },
    tracks: [{ clips: [{ start_frame: 120, duration_frames: 30 }] }],
  });
});

test("a first edit after undo takes the current work revision", async ({
  page,
}) => {
  const { call, react } = await setup(page);
  const toolbar = page.getByRole("toolbar", { name: "剪辑工具" });
  const raster = toolbar.getByRole("combobox", { name: "画幅" });
  const work = pool(page).getByRole("option", { name: /React 片头/ });
  await work.click();
  await page.keyboard.press(".");
  await expect(raster).toHaveValue("320x180");
  await toolbar.getByRole("button", { name: /撤销/ }).click();
  await call("update_motion_scene", {
    scene_id: react.record.id,
    expected_revision_id: react.revision_id,
    spec: {
      ...react.scene,
      width: 360,
      height: 640,
      fps: { numerator: 25, denominator: 1 },
      frames: 125,
    },
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await expect(work).toContainText("125 帧");
  await work.click();
  await page.keyboard.press(",");
  await expect(raster).toHaveValue("360x640");
  await expect(toolbar.getByRole("combobox", { name: "帧率" })).toHaveValue(
    "25/1",
  );
  await expect(page.locator(".timeline-clip.engine-react")).toHaveAttribute(
    "aria-label",
    /125 帧/,
  );
});

test("explicit or saved empty format survives the first video edit", async ({
  page,
}) => {
  const { call, project } = await setup(page);
  const toolbar = page.getByRole("toolbar", { name: "剪辑工具" });
  const clock = toolbar.getByRole("combobox", { name: "帧率", exact: true });
  const raster = toolbar.getByRole("combobox", { name: "画幅", exact: true });
  await clock.selectOption("25/1");
  await clock.selectOption("30/1");
  const save = toolbar.getByRole("button", { name: "保存序列", exact: true });
  await expect(save).toBeEnabled();
  const work = pool(page).getByRole("option", { name: /React 片头/ });
  await work.click();
  await page.keyboard.press(".");
  await expect(page.locator(".timeline-clip.engine-react")).toHaveCount(1);
  await expect(raster).toHaveValue("1920x1080");
  await toolbar.getByRole("button", { name: /撤销/ }).click();
  await save.click();
  await expect(toolbar.locator(".save-state")).toContainText("已保存");
  const saved = await call<SequenceReply>("get_project_sequence", {
    project_id: project.id,
  });
  expect(saved.sequence).toMatchObject({
    width: 1920,
    height: 1080,
    fps: { numerator: 30, denominator: 1 },
    tracks: [{ clips: [] }],
  });
  await call("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: saved.revision_id,
    sequence: {
      width: 1080,
      height: 1920,
      fps: { numerator: 25, denominator: 1 },
    },
  });
  await page.reload();
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await expect(clock).toHaveValue("25/1");
  await work.click();
  await page.keyboard.press(",");
  await page.getByRole("button", { name: "将序列画幅改为 320×180" }).click();
  await expect(raster).toHaveValue("320x180");
  await expect(clock).toHaveValue("25/1");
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

test("a Python revision with identical PNG bytes is marked seen", async ({
  page,
}) => {
  const { call, project } = await setup(page);
  const py = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
    template_id: "python",
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await pool(page).getByRole("option", { name: py.scene.name }).click();
  await page.keyboard.press(".");
  await page.getByRole("button", { name: "保存序列", exact: true }).click();
  await page.keyboard.press("Home");
  const image = page.locator(".sequence-viewer img.viewer-image");
  await expect(image).toBeVisible();
  const seen = () =>
    page.evaluate(
      ({ pid, id }) =>
        JSON.parse(localStorage.getItem("chromascript.seen." + pid) ?? "{}")[
          "motion_scene:" + id
        ],
      { pid: project.id, id: py.record.id },
    );
  await expect.poll(seen).toBe(py.revision_id);
  const original = await image.getAttribute("src");
  const update = await call<MotionReply>("update_motion_scene", {
    scene_id: py.record.id,
    expected_revision_id: py.revision_id,
    spec: { ...py.scene, code: py.scene.code + "\n# comment-only edit\n" },
  });
  await expect.poll(seen, { timeout: 12000 }).toBe(update.revision_id);
  await expect(image).toHaveAttribute("src", original!);
  await expect(page.locator(".timeline-clip.engine-python")).not.toContainText(
    "新修订",
  );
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
  // After reload the page can switch before the project finishes loading.
  // WebKit silently ignores focus() on a disabled native select.
  await expect(selector).toBeEnabled();
  await selector.focus();
  await expect(selector).toBeFocused();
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

test("a legacy SDR sequence from an older daemon still opens", async ({
  page,
}) => {
  const { call, project, react } = await setup(page);
  const work = { kind: "motion_scene", id: react.record.id };
  await call("set_project_sequence", {
    project_id: project.id,
    expected_revision_id: "0",
    sequence: {
      width: 320,
      height: 180,
      tracks: [
        {
          clips: [
            {
              id: "legacy",
              work,
              start_frame: 0,
              source_start_frame: 0,
              duration_frames: 30,
            },
          ],
        },
      ],
    },
  });
  await page.route("**/api/operations/get_project_sequence", async (route) => {
    const response = await route.fetch();
    const body: SequenceReply = await response.json();
    if (body.project_id === project.id)
      body.works["motion_scene:" + work.id].engine = null;
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await expect(page.locator(".timeline-clip.engine-react")).toBeVisible();
  await expect(page.locator(".viewer-status")).toContainText("React SDR");
});

test("external sequence and audio revisions invalidate whole-timeline history", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  const project_id = project.id;
  await pool(page)
    .getByRole("option", { name: new RegExp(wgsl.scene.name) })
    .click();
  await page.keyboard.press(".");
  const save = page.getByRole("button", { name: "保存序列", exact: true });
  const toolbar = page.getByRole("toolbar", { name: "剪辑工具" });
  const undo = toolbar.getByRole("button", { name: /撤销/ });
  const redo = toolbar.getByRole("button", { name: /重做/ });
  await save.click();
  await expect(toolbar.locator(".save-state")).toContainText("已保存");
  const clips = page.locator(".timeline-track.video .timeline-clip");
  await clips.first().click();
  const name = page.getByLabel("片段名称");
  await name.fill("Temporary");
  await name.press("Enter");
  await undo.click();
  await expect(undo).toBeEnabled();
  await expect(redo).toBeEnabled();
  await expect(save).toBeDisabled();

  const saved = await call<SequenceReply>("get_project_sequence", {
    project_id,
  });
  const first = saved.sequence.tracks[0].clips[0];
  saved.sequence.tracks[0].clips.push({
    ...first,
    id: "external",
    label: "Remote edit",
    start_frame: first.duration_frames,
  });
  await call("set_project_sequence", {
    project_id,
    expected_revision_id: saved.revision_id,
    sequence: saved.sequence,
  });
  await expect(clips).toHaveCount(2, { timeout: 10000 });
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await page.keyboard.press("Meta+z");
  await expect(clips.last()).toContainText("Remote edit");

  // Even an undo of a video-only edit could restore an older soundtrack.
  await clips.first().click();
  await name.fill("Local edit");
  await name.press("Enter");
  await save.click();
  await expect(toolbar.locator(".save-state")).toContainText("已保存");
  await expect(undo).toBeEnabled();
  const { asset } = await call<{ asset: { id: string } }>("create_audio", {
    project_id,
    name: "Remote soundtrack",
    spec: { duration_seconds: 2 },
  });
  await call("set_project_audio", {
    project_id,
    expected_revision_id: "0",
    timeline: { clips: [{ asset_id: asset.id }] },
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  const audio = page
    .locator(".timeline-clip")
    .filter({ hasText: "Remote soundtrack" });
  await expect(audio).toBeVisible();
  await expect(undo).toBeDisabled();
  await page.keyboard.press("Meta+z");
  await expect(audio).toBeVisible();
  await expect(save).toBeDisabled();
});

test("a failed monitor source waits for retry on the same revision", async ({
  page,
}) => {
  const { wgsl } = await setup(page);
  let reads = 0;
  await page.route("**/api/operations/get_scene", (route) => {
    // The media pool also reads the current work to establish its metadata.
    if (route.request().postDataJSON().revision_id !== wgsl.revision_id)
      return route.continue();
    if (++reads > 1) return route.continue();
    return route.fulfill({
      status: 503,
      json: { error: { message: "读取作品暂不可用" } },
    });
  });
  await pool(page)
    .getByRole("option", { name: new RegExp(wgsl.scene.name) })
    .click();
  await page.keyboard.press(".");
  const retry = page.getByRole("button", { name: "重试读取作品" });
  await expect(retry).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".viewer-status")).toContainText("源帧 1");
  await expect(retry).toBeVisible();
  expect(reads).toBe(1);
  await retry.click();
  await expect(page.locator(".viewer-picture img")).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(reads).toBe(2);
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

test("the retained media pool respects the latest draft after sorting the work table", async ({
  page,
}) => {
  const { call, project, wgsl } = await setup(page);
  for (const name of ["镜头 2", "镜头 10"]) {
    await call("create_scene", {
      project_id: project.id,
      spec: { ...wgsl.scene, name },
    });
  }
  await page.getByRole("button", { name: "作品", exact: true }).click();
  await page.getByRole("button", { name: "刷新作品列表" }).click();
  const table = page.getByRole("table", { name: "作品列表" });
  await expect(table.locator("tbody tr")).toHaveCount(4);
  await table.getByRole("button", { name: "名称", exact: true }).click();
  await expect(table.getByRole("button", { name: /^镜头 / })).toHaveText([
    "镜头 2",
    "镜头 10",
  ]);
  await table.getByRole("button", { name: "镜头 2", exact: true }).click();
  const editor = page.getByLabel("WGSL 场景代码");
  const draft = wgsl.scene.code + "\n// retained while editing the sequence";
  await editor.fill(draft);
  await expect(page.getByRole("button", { name: "保存作品" })).toBeEnabled();
  // The pool was mounted before the draft existed. Its double-click must
  // use the current guard even if no catalog entries have changed since.
  await page.getByRole("button", { name: "剪辑", exact: true }).click();
  await pool(page).getByRole("option", { name: /镜头 10/ }).dblclick();
  await expect(page.getByRole("dialog", { name: "保留未保存修改" })).toBeVisible();
  await page.getByRole("button", { name: "继续编辑", exact: true }).click();
  await page.getByRole("button", { name: "代码", exact: true }).click();
  await expect(editor).toHaveText(draft, { useInnerText: true });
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

test("Python chapter files load, preview and save with engine-specific paths", async ({
  page,
}) => {
  const { call, project } = await setup(page);
  const work = await call<MotionReply>("create_motion_scene", {
    project_id: project.id,
    spec: {
      engine: "python-float-v1",
      name: "Modular Python",
      width: 160,
      height: 90,
      frames: 2,
      code: `import numpy as np
from chapter import level

def render(t, frame, width, height):
    return np.full((height, width, 3), level, dtype=np.float32)`,
      files: { "chapter.py": "level = 0.5" },
    },
  });
  await page.getByRole("button", { name: "刷新媒体池" }).click();
  await pool(page)
    .getByRole("option", { name: /Modular Python/ })
    .dblclick();
  await expect(page.locator(".python-frame img")).toBeVisible();
  await page.locator("summary").filter({ hasText: "源码设置" }).click();
  await page.getByRole("button", { name: "添加分章文件" }).click();
  const input = page.getByLabel("分章文件路径", { exact: true });
  const add = page.getByRole("button", { name: "添加文件", exact: true });
  for (const path of ["part.ts", "intro-2.py", "1bad.py", "animation.py"]) {
    await input.fill(path);
    await add.click();
    await expect(input).toHaveAttribute("aria-invalid", "true");
  }
  await input.fill("chapters/intro_2.py");
  await add.click();
  await expect(page.getByLabel("源码文件", { exact: true })).toHaveValue(
    "chapters/intro_2.py",
  );
  const updated = page.waitForResponse((response) =>
    response.url().endsWith("/update_motion_scene"),
  );
  await page.getByRole("button", { name: "保存作品", exact: true }).click();
  expect((await updated).ok()).toBe(true);
  const saved = await call<MotionReply>("get_motion_scene", {
    scene_id: work.record.id,
  });
  expect(Object.keys(saved.scene.files ?? {}).sort()).toEqual([
    "chapter.py",
    "chapters/intro_2.py",
  ]);
  expect(saved.scene.files?.["chapter.py"]).toBe("level = 0.5");
});

test("Python uses sequence frame and canvas, and exports without a browser renderer", async ({
  page,
}, testInfo) => {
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
      width: 1200,
      height: 240,
      fps: { numerator: 24, denominator: 1 },
      source_color_space: "ACEScg",
      code: `import numpy as np

def render(t, frame, width, height):
    image = np.full((height, width, 3), frame, dtype=np.float32)
    image[:max(1, height // 8), :, 1] = 1
    image[-max(1, height // 8):, :, 2] = 1
    return image`,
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
  await page.setViewportSize({ width: 390, height: 844 });
  const preview = page.locator(".python-frame");
  const image = preview.getByRole("img");
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  expect(
    await preview.evaluate((node) => node.scrollHeight - node.clientHeight),
  ).toBeLessThanOrEqual(1);
  await preview.screenshot({ path: testInfo.outputPath("wide-python-frame.png") });
  await page.getByRole("button", { name: "交付", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "导出动画", exact: true }),
  ).toBeEnabled();
  const samples = page.getByLabel("时间采样", { exact: true });
  await expect(samples.locator("option")).toHaveCount(1);
  await expect(samples).toHaveValue("1");
  await expect(samples).toBeDisabled();
  const mode = page.getByLabel("导出模式", { exact: true });
  const depth = page.getByLabel("EXR 母版精度", { exact: true });
  await depth.selectOption("16");
  await mode.selectOption("video-only");
  await expect(depth).toHaveCount(0);
  await expect(page.getByLabel("视频输出", { exact: true })).toHaveValue(
    "srgb",
  );
  await expect(page.locator(".motion-storage-estimate")).toContainText(
    "CPU 参考路径",
  );
  await mode.selectOption("master");
  await expect(depth).toHaveValue("16");
});
