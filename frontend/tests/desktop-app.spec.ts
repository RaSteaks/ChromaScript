import { test, expect, type Page } from "./thumbnail-fixture";
import {
  capture,
  desktopCalls,
  emitDesktop,
  failed,
  installDesktopMock,
  ready,
  setDesktopResponse,
} from "./desktop-mock";
import {
  WEB_COMMAND_IDS,
  type MenuCommandState,
  type WebCommandId,
} from "../src/desktopTypes";
import type { MotionReply, SceneReply } from "../src/types";
import { shortcutGroups } from "../src/commandKeys";

test.use({ viewport: { width: 1440, height: 900 } });
async function setup(
  page: Page,
  options: {
    browser?: boolean;
    fullscreen?: boolean;
    motion?: "three-float-v1" | "remotion-sdr-v1";
  } = {},
) {
  const session = await (await page.request.get("/api/session")).json();
  async function operation<T>(name: string, args: unknown): Promise<T> {
    const r = await page.request.post("/api/operations/" + name, {
      headers: { Authorization: "Bearer " + session.token },
      data: args,
    });
    expect(r.ok(), await r.text()).toBeTruthy();
    return r.json();
  }
  const { project } = await operation<{ project: { id: string } }>(
    "create_project",
    { name: "桌面剪辑 " + Date.now() },
  );
  const wgsl = await operation<SceneReply>("create_scene", {
    project_id: project.id,
    template_id: "gradient",
  });
  const motion = options.motion
    ? await operation<MotionReply>("create_motion_scene", {
        project_id: project.id,
        spec: {
          engine: options.motion,
          source_color_space: "Linear Rec.709 (sRGB)",
          name: "模型检查",
          width: 64,
          height: 36,
          frames: 15,
          fps: { numerator: 30, denominator: 1 },
          code:
            options.motion === "three-float-v1"
              ? 'import * as THREE from "three"; export default function(){return {scene:new THREE.Scene(),camera:new THREE.PerspectiveCamera(),update(){}}}'
              : "export default function Animation(){return <div/>}",
        },
      })
    : null;
  if (!options.browser)
    await installDesktopMock(
      page,
      options.fullscreen
        ? {
            responses: {
              desktop_info: { window: { fullscreen: true, focused: false } },
            },
          }
        : {},
    );
  await page.goto("/");
  await page.getByLabel("当前项目", { exact: true }).selectOption(project.id);
  await expect(
    page
      .getByRole("listbox", { name: "素材" })
      .getByRole("option", { name: new RegExp(wgsl.scene.name) }),
  ).toBeVisible();
  return { project, wgsl, motion };
}
const menu = (page: Page, id: WebCommandId) =>
  emitDesktop(page, "desktop:menu", { id });
const stage = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "创作流程" })
    .getByRole("button", { name, exact: true })
    .click();
const clips = (page: Page) =>
  page.locator(".timeline-track.video .timeline-clip");
async function insert(page: Page, scene: SceneReply) {
  await page
    .getByRole("listbox", { name: "素材" })
    .getByRole("option", { name: new RegExp(scene.scene.name) })
    .click();
  await page.keyboard.press(",");
  await expect(clips(page)).toHaveCount(1);
}
async function lastMenu(page: Page) {
  const calls = await desktopCalls(page, "desktop_set_menu_state");
  return calls.at(-1)?.args as
    | { dirty: boolean; commands: Record<WebCommandId, MenuCommandState> }
    | undefined;
}
test("desktop shell marks the document and reserves the traffic lights", async ({
  page,
}) => {
  await setup(page);
  await expect(page.locator("html")).toHaveAttribute("data-desktop", "macos");
  await expect(page.locator(".topbar")).toHaveCSS("padding-left", "80px");
  for (const el of [
    ".topbar",
    ".wordmark",
    ".shell-save",
    ".engine-state",
    ".connection-dot",
  ])
    await expect(page.locator(el)).toHaveAttribute(
      "data-tauri-drag-region",
      "",
    );
  expect(
    await page
      .locator(".topbar :is(button,input,select)[data-tauri-drag-region]")
      .count(),
  ).toBe(0);
  await emitDesktop(page, "desktop:window", {
    fullscreen: true,
    focused: true,
  });
  await expect(page.locator(".topbar")).toHaveCSS("padding-left", "12px");
  await emitDesktop(page, "desktop:window", {
    fullscreen: false,
    focused: false,
  });
  await expect(page.locator(".topbar")).toHaveCSS("padding-left", "80px");
});
test("desktop restored fullscreen is read before a window change", async ({
  page,
}) => {
  await setup(page, { fullscreen: true });
  await expect(page.locator("html")).toHaveAttribute("data-fullscreen", "true");
  await expect(page.locator("html")).toHaveAttribute(
    "data-window-focused",
    "false",
  );
  await expect(page.locator(".topbar")).toHaveCSS("padding-left", "12px");
});
test("desktop title bar fits the minimum window", async ({ page }, info) => {
  await page.setViewportSize({ width: 960, height: 600 });
  const { wgsl } = await setup(page);
  const bar = page.locator(".topbar");
  expect(await bar.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  await expect(
    page.getByRole("heading", { name: "ChromaScript", exact: true }),
  ).toHaveCSS("width", "1px");
  await expect(page.locator(".shell-save")).toHaveCSS("width", "1px");
  await insert(page, wgsl);
  await expect(page.locator(".shell-save")).toHaveText("未保存");
  expect(
    await page.locator(".shell-save").evaluate((n) => n.clientWidth),
  ).toBeGreaterThan(1);
  expect(await bar.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  await capture(page, "desktop-topbar-960", info, {
    x: 0,
    y: 0,
    width: 960,
    height: 120,
  });
});
test("desktop menu state follows the page and drafts", async ({ page }) => {
  const { wgsl } = await setup(page);
  await expect
    .poll(
      async () => (await lastMenu(page))?.commands["timeline.zoomIn"].enabled,
    )
    .toBe(true);
  const snapshot = (await lastMenu(page))!;
  expect(Object.keys(snapshot.commands).sort()).toEqual(
    [...WEB_COMMAND_IDS].sort(),
  );
  expect(snapshot.commands["view.page.edit"].checked).toBe(true);
  expect(snapshot.commands["edit.undo"].enabled).toBe(true);
  expect(snapshot.dirty).toBe(false);
  await stage(page, "代码");
  await expect
    .poll(
      async () => (await lastMenu(page))?.commands["view.page.code"].checked,
      { timeout: 1000 },
    )
    .toBe(true);
  expect((await lastMenu(page))?.commands["timeline.zoomIn"].enabled).toBe(
    false,
  );
  await stage(page, "剪辑");
  await insert(page, wgsl);
  await expect.poll(async () => (await lastMenu(page))?.dirty).toBe(true);
  const reports = await desktopCalls(page, "desktop_set_menu_state");
  reports
    .slice(1)
    .forEach((item, i) => expect(item.args).not.toEqual(reports[i].args));
});
test("desktop menu commands run once and page chords defer to the menu", async ({
  page,
}) => {
  const { wgsl } = await setup(page);
  await insert(page, wgsl);
  await page.keyboard.press("Meta+z");
  await expect(clips(page)).toHaveCount(1);
  await menu(page, "edit.undo");
  await expect(clips(page)).toHaveCount(0);
  await menu(page, "edit.redo");
  await expect(clips(page)).toHaveCount(1);
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  await clips(page).first().focus();
  await page.getByLabel("反馈内容").focus();
  await page.keyboard.press("Meta+k");
  await menu(page, "timeline.splitAtPlayhead");
  await expect(clips(page)).toHaveCount(1);
  await menu(page, "timeline.splitAtPlayhead");
  await expect(clips(page)).toHaveCount(2);
  await page.evaluate(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    (document.activeElement as HTMLElement)?.blur();
    window.__desktopMock.emit("desktop:menu", { id: "edit.undo" });
  });
  await expect(clips(page)).toHaveCount(1);
  await page.keyboard.press("Meta+=");
  await menu(page, "timeline.zoomIn");
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("chromascript.sequence-zoom")),
    )
    .toBe("6");
  await menu(page, "view.expandMonitor");
  await expect(page.locator(".program-monitor")).toHaveClass(/is-expanded/);
  await menu(page, "view.expandMonitor");
  await menu(page, "view.page.code");
  await expect(page.locator("#workflow-title")).toHaveText("代码");
});
test("browser keeps its own chords without a desktop bridge", async ({
  page,
}) => {
  const { wgsl } = await setup(page, { browser: true });
  expect(await page.evaluate(() => "__TAURI_INTERNALS__" in window)).toBe(
    false,
  );
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-desktop",
    "macos",
  );
  await expect(page.locator(".topbar")).not.toHaveAttribute(
    "data-tauri-drag-region",
    "",
  );
  await expect(page.locator(".topbar")).toHaveCSS("padding-left", "12px");
  await insert(page, wgsl);
  await page.keyboard.press("Meta+z");
  await expect(clips(page)).toHaveCount(0);
  await insert(page, wgsl);
  let saves = 0;
  await page.route("**/api/operations/set_project_sequence", (r) => {
    saves++;
    return r.fulfill({
      json: {
        revision_id: "test-saved-revision",
        sequence: r.request().postDataJSON().sequence,
      },
    });
  });
  await page.keyboard.press("Meta+s");
  await expect.poll(() => saves).toBe(1);
  await page.keyboard.press("?");
  const dialog = page.getByRole("dialog", { name: "快捷键" });
  const rows = shortcutGroups(false).flatMap(([, entries]) => entries);
  await expect(dialog.locator("kbd")).toHaveText(rows.map(([keys]) => keys));
  await expect(dialog.locator("dt")).toHaveText(rows.map(([, label]) => label));
  await expect(dialog.locator(".hint")).toHaveText(
    "Windows / Linux 使用 Ctrl 对应 ⌘，Alt 对应 ⌥。",
  );
});
test("desktop shortcut help lists menu chords", async ({ page }) => {
  await setup(page);
  await menu(page, "help.shortcuts");
  const help = page.getByRole("dialog", { name: "快捷键" });
  await expect(help).toContainText("⌘ 1…6 / Shift + 1…6");
  await expect(help).toContainText("带 ⌘ 的快捷键也可在菜单栏中找到");
  await expect(help).not.toContainText("Windows / Linux");
  await menu(page, "view.page.jobs");
  await expect(page.locator("#workflow-title")).toHaveText("剪辑");
});
test("desktop export folder uses the native dialog", async ({ page }) => {
  await setup(page);
  let legacy = 0;
  await page.route("**/api/operations/choose_export_directory", (r) => {
    legacy++;
    return r.fulfill({ status: 500, json: {} });
  });
  await stage(page, "代码");
  await stage(page, "交付");
  await setDesktopResponse(
    page,
    "desktop_pick_directory",
    "/private/tmp/cs-native-pick",
  );
  const pick = page.getByRole("button", { name: "选择文件夹", exact: true });
  await pick.click();
  const target = page.getByLabel("导出位置", { exact: true });
  await expect(target).toHaveValue("/private/tmp/cs-native-pick");
  expect(
    (await desktopCalls(page, "desktop_pick_directory"))[0].args,
  ).toMatchObject({ title: "选择导出文件夹", buttonLabel: "选择" });
  await setDesktopResponse(page, "desktop_pick_directory", null);
  await pick.click();
  await expect(target).toHaveValue("/private/tmp/cs-native-pick");
  expect(legacy).toBe(0);
});
async function interceptAudio(page: Page) {
  const imports: { project_id: string; name: string; source_path: string }[] =
    [];
  await page.route("**/api/operations/import_audio", (r) => {
    const args = r.request().postDataJSON();
    imports.push(args);
    return r.fulfill({
      json: {
        asset: {
          id: "test-audio-" + imports.length,
          name: args.name,
          duration_seconds: 2,
        },
      },
    });
  });
  return imports;
}
const drag = (
  page: Page,
  paths: string[],
  kind: "enter" | "leave" | "over" = "enter",
) => emitDesktop(page, "desktop:drag", { kind, paths, x: 120, y: 240 });
const drop = (page: Page, paths: string[]) =>
  emitDesktop(page, "desktop:drop", { paths, x: 120, y: 240 });
test("desktop drops route audio and explain rejections", async ({
  page,
}, info) => {
  const { project } = await setup(page);
  const imports = await interceptAudio(page);
  const paths = ["/tmp/x/Kick One.WAV", "/tmp/x/b.mp3"];
  await drag(page, paths);
  await expect(page.locator(".drop-overlay[data-accept=true]")).toContainText(
    "松开以导入 2 个音频",
  );
  await drag(page, [], "over");
  await capture(page, "desktop-drop", info);
  await drop(page, paths);
  await expect(
    page.getByText("已导入 2 个音频：Kick One、b", { exact: true }),
  ).toBeVisible();
  expect(imports).toEqual(
    paths.map((path, i) => ({
      project_id: project.id,
      name: ["Kick One", "b"][i],
      source_path: path,
    })),
  );
  await drag(page, ["/tmp/x/a.mov"]);
  await expect(page.locator(".drop-overlay[data-accept=false]")).toContainText(
    "无法导入",
  );
  await drop(page, ["/tmp/x/a.mov"]);
  await expect(
    page.getByRole("alert").filter({ hasText: "不支持的文件：a.mov" }),
  ).toBeVisible();
  await drag(page, ["/tmp/x/model.glb"]);
  await expect(page.locator(".drop-overlay")).toContainText("请先在代码页打开");
  await drag(page, [], "leave");
  await expect(page.locator(".drop-overlay")).toHaveCount(0);
  expect(imports).toHaveLength(2);
});
test("desktop glTF import confirms the asset and keeps the dialog on errors", async ({
  page,
}) => {
  const { motion } = await setup(page, { motion: "three-float-v1" });
  await stage(page, "代码");
  await page
    .getByLabel("当前作品", { exact: true })
    .selectOption("motion:" + motion!.record.id);
  await expect
    .poll(
      async () => (await lastMenu(page))?.commands["file.importGltf"].enabled,
    )
    .toBe(true);
  await drop(page, ["/tmp/x/Robot Arm.glb"]);
  const modal = page.getByRole("dialog", { name: "导入 glTF 模型" });
  await expect(modal.getByLabel("资源名称")).toHaveValue("Robot_Arm");
  await expect(modal.getByLabel("模型文件")).toHaveValue(
    "/tmp/x/Robot Arm.glb",
  );
  let conflict = false;
  const requests: unknown[] = [];
  await page.route("**/api/operations/import_motion_gltf", (r) => {
    requests.push(r.request().postDataJSON());
    return r.fulfill({
      status: 400,
      json: {
        error: conflict
          ? { code: "revision_conflict", message: "changed" }
          : {
              code: "motion_asset",
              message: "缺少 glTF 文件或依赖：Robot Arm.glb",
            },
      },
    });
  });
  await modal.getByRole("button", { name: "导入模型" }).click();
  await expect(modal.getByRole("alert")).toContainText("Robot Arm.glb");
  expect(requests[0]).toEqual({
    scene_id: motion!.record.id,
    expected_revision_id: motion!.revision_id,
    path: "/tmp/x/Robot Arm.glb",
    name: "Robot_Arm",
  });
  conflict = true;
  await modal.getByRole("button", { name: "导入模型" }).click();
  await expect(modal.getByRole("alert")).toContainText("请先读取最新版本");
  await expect(modal.getByLabel("资源名称")).toHaveValue("Robot_Arm");
  await modal.getByRole("button", { name: "取消" }).click();
  const code = page.getByRole("textbox", { name: "动画 TypeScript 代码" });
  await code.focus();
  await page.keyboard.insertText("// draft\n");
  await expect(page.locator(".shell-save")).toHaveText("未保存");
  await menu(page, "file.importGltf");
  await expect(
    page.getByRole("alert").filter({ hasText: "请先保存" }),
  ).toBeVisible();
  expect(await desktopCalls(page, "desktop_pick_files")).toHaveLength(0);
});
test("desktop React SDR model import uses the native picker and revision", async ({
  page,
}) => {
  const { motion } = await setup(page, { motion: "remotion-sdr-v1" });
  await stage(page, "代码");
  await page
    .getByLabel("当前作品", { exact: true })
    .selectOption("motion:" + motion!.record.id);
  await expect
    .poll(
      async () => (await lastMenu(page))?.commands["file.importGltf"].enabled,
    )
    .toBe(true);
  await setDesktopResponse(page, "desktop_pick_files", ["/tmp/react.glb"]);
  await menu(page, "file.importGltf");
  const modal = page.getByRole("dialog", { name: "导入 glTF 模型" });
  await expect(modal.getByLabel("资源名称")).toHaveValue("react");
  let serverScene = motion!;
  // Discovery polls the same revision as the mutation. Reflect the accepted
  // reply in subsequent reads rather than simulating a rollback on the server.
  await page.route("**/api/operations/get_motion_scene", (r) =>
    r.request().postDataJSON().scene_id === serverScene.record.id
      ? r.fulfill({ json: serverScene })
      : r.fallback(),
  );
  await page.route("**/api/operations/import_motion_gltf", (r) => {
    serverScene = {
      ...serverScene,
      record: { ...serverScene.record, revision_id: "new-gltf-revision" },
      revision_id: "new-gltf-revision",
    };
    return r.fulfill({ json: serverScene });
  });
  await modal.getByLabel("模型文件").fill("relative.gltf");
  await modal.getByRole("button", { name: "导入模型" }).click();
  await expect(modal.getByLabel("模型文件")).toBeFocused();
  await expect(modal.getByRole("alert")).toHaveText("请输入绝对路径。");
  await modal.getByLabel("资源名称").fill("Custom");
  await modal.getByRole("button", { name: "选择文件…" }).click();
  await expect(modal.getByLabel("资源名称")).toHaveValue("Custom");
  await modal.getByRole("button", { name: "导入模型" }).click();
  await expect(modal).toHaveCount(0);
  await expect(
    page.getByText("已导入模型「Custom」，作品已保存为新修订。", {
      exact: true,
    }),
  ).toBeVisible();
});
test("desktop audio import menu uses native file picking", async ({ page }) => {
  const { project } = await setup(page);
  const imports = await interceptAudio(page);
  await setDesktopResponse(page, "desktop_pick_files", ["/tmp/x/tone.wav"]);
  await menu(page, "file.importAudio");
  await expect.poll(() => imports.length).toBe(1);
  expect(imports[0]).toEqual({
    name: "tone",
    source_path: "/tmp/x/tone.wav",
    project_id: project.id,
  });
  expect(
    (await desktopCalls(page, "desktop_pick_files"))[0].args,
  ).toMatchObject({
    multiple: true,
    filters: [{ extensions: expect.arrayContaining(["wav"]) }],
  });
});
// WebKit cannot fulfill a 303 through Playwright routing. The native stand-in
// asks the isolated daemon for a real single-use code. Production fetch then
// receives the actual redirect and session cookie without a page navigation.
async function prepareLaunch(page: Page) {
  const { token } = await (await page.request.get("/api/session")).json();
  const result = await page.request.post("/api/launch-codes", {
    headers: { Authorization: "Bearer " + token },
  });
  expect(result.status()).toBe(201);
  const { code } = await result.json();
  await setDesktopResponse(page, "desktop_relaunch_session", {
    launchPath: "/launch?code=" + code,
  });
}
test("missing editor chunk keeps the timeline and plain text drafts through retry", async ({
  page,
}) => {
  const { wgsl } = await setup(page);
  await insert(page, wgsl);
  await page.route(
    "**/assets/CodeEditor-*.js",
    (route) => route.fulfill({ status: 404, body: "missing" }),
    { times: 1 },
  );
  await stage(page, "代码");
  const plain = page.locator(".editor-fallback textarea");
  await expect(plain).toHaveValue(wgsl.scene.code);
  await plain.fill("// retained source\n" + wgsl.scene.code);
  await page.getByRole("button", { name: "重试加载" }).click();
  await expect(page.locator(".cm-content:visible")).toContainText(
    "// retained source",
  );
  await stage(page, "剪辑");
  await expect(clips(page)).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "保存序列", exact: true }),
  ).toBeEnabled();
});

test("desktop recovery switches IPC job notifications to SSE for an older daemon", async ({
  page,
}) => {
  const info = {
    nativeJobEvents: true,
    window: { fullscreen: false, focused: true },
  };
  await installDesktopMock(page, { responses: { desktop_info: info } });
  await setup(page, { browser: true });
  await expect
    .poll(async () =>
      (await desktopCalls(page, "plugin:event|listen")).some(
        (call) => call.args.event === "desktop:jobs",
      ),
    )
    .toBe(true);
  await emitDesktop(page, "desktop:service", {
    ...ready,
    state: "restarting",
    phase: "health",
  });
  await setDesktopResponse(page, "desktop_info", {
    ...info,
    nativeJobEvents: false,
  });
  const subscribed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/job-events") && response.status() === 200,
  );
  await emitDesktop(page, "desktop:service", { ...ready, restarted: true });
  await subscribed;
  await page.waitForResponse(
    (response) => response.url().endsWith("/list_jobs") && response.ok(),
  );
});

test("desktop service outage keeps drafts and restores the session", async ({
  page,
}) => {
  const { project } = await setup(page);
  await stage(page, "代码");
  const code = page.getByRole("textbox", { name: "WGSL 场景代码" });
  await code.focus();
  await page.keyboard.insertText("// desktop draft\n");
  await expect(page.locator(".shell-save")).toHaveText("未保存");
  await emitDesktop(page, "desktop:service", {
    ...ready,
    state: "restarting",
    phase: "health",
  });
  const strip = page.getByRole("region", { name: "本地服务状态" });
  await expect(strip.getByRole("status")).toContainText("未保存的修改仍保留");
  await expect(page.locator(".engine-state")).toHaveText("服务重启中");
  await expect(code).toBeFocused();
  await prepareLaunch(page);
  let launches = 0,
    rejected = false;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/launch") launches++;
  });
  await page.route("**/api/session", (r) => {
    if (rejected) return r.fallback();
    rejected = true;
    return r.fulfill({
      status: 401,
      json: { error: { code: "desktop_session_required" } },
    });
  });
  await emitDesktop(page, "desktop:service", { ...ready, restarted: true });
  await expect(strip).toHaveCount(0);
  await expect(
    page.getByText("本地服务已重启，会话已恢复。", { exact: true }),
  ).toBeVisible();
  expect(launches).toBe(1);
  expect(
    (await page.context().cookies()).some(
      (cookie) =>
        cookie.name ===
          "chromascript_session_" + new URL(page.url()).port &&
        cookie.httpOnly,
    ),
  ).toBe(true);
  expect(await desktopCalls(page, "desktop_relaunch_session")).toHaveLength(1);
  await expect(code).toContainText("// desktop draft");
  await expect(page.locator(".shell-save")).toHaveText("未保存");
  await expect(page.getByLabel("当前项目", { exact: true })).toHaveValue(
    project.id,
  );
});
test("a restart before this page loaded is not reported as a recovery", async ({
  page,
}) => {
  // The shell keeps `restarted: true` after an automatic restart during
  // startup; a freshly navigated window already holds a new session cookie.
  await installDesktopMock(page, { status: { restarted: true } });
  await page.goto("/");
  await expect(page.getByLabel("当前项目", { exact: true })).toBeVisible();
  await expect.poll(() => desktopCalls(page, "desktop_service_status")).not.toHaveLength(0);
  await page.waitForTimeout(500);
  await expect(page.getByRole("region", { name: "本地服务状态" })).toHaveCount(0);
  await expect(page.getByText("本地服务已重启，会话已恢复。", { exact: true })).toHaveCount(0);
  expect(await desktopCalls(page, "desktop_relaunch_session")).toHaveLength(0);
});
test("desktop service failure offers retry, logs and quit", async ({
  page,
}) => {
  await setup(page);
  // A window can miss the intermediate restart phases while it is hidden.
  await emitDesktop(page, "desktop:service", { ...ready, restarted: true });
  await expect(page.getByText("本地服务已重启，会话已恢复。", { exact: true })).toBeVisible();
  await emitDesktop(page, "desktop:service", failed);
  const strip = page.locator(".service-strip");
  await expect(strip.getByRole("alert")).toContainText(
    "服务在 30 秒内没有响应。",
  );
  await strip.locator("summary").click();
  await expect(strip).toContainText("health_timeout");
  await expect(strip).toContainText(failed.logPath);
  await strip.getByRole("button", { name: "重试", exact: true }).click();
  await strip.getByRole("button", { name: "显示日志" }).click();
  await strip.getByRole("button", { name: "退出 ChromaScript" }).click();
  expect((await desktopCalls(page, "desktop_retry_service"))[0].args).toEqual({
    stopExisting: false,
  });
  expect(await desktopCalls(page, "desktop_open_logs")).toHaveLength(1);
  expect(await desktopCalls(page, "desktop_quit")).toHaveLength(1);
  await emitDesktop(page, "desktop:service", {
    ...failed,
    error: { code: "incompatible_service", message: "old" },
  });
  await strip.getByRole("button", { name: "停止旧服务并重试" }).click();
  expect(
    (await desktopCalls(page, "desktop_retry_service")).at(-1)?.args,
  ).toEqual({ stopExisting: true });
  await setDesktopResponse(page, "desktop_relaunch_session", {
    __error: "test recovery failed",
  });
  await page.route("**/api/session", (r) =>
    r.fulfill({
      status: 401,
      json: { error: { code: "desktop_session_required" } },
    }),
  );
  await emitDesktop(page, "desktop:service", ready);
  await expect(strip.getByRole("alert")).toContainText("会话恢复失败");
  await page.unroute("**/api/session");
  await strip.getByRole("button", { name: "重新连接" }).click();
  await expect(strip).toHaveCount(0);
});
test("desktop expired session never replays a mutation", async ({ page }) => {
  const { wgsl } = await setup(page);
  await insert(page, wgsl);
  let attempts = 0;
  await page.route("**/api/operations/set_project_sequence", (r) => {
    attempts++;
    return r.fulfill({
      status: 401,
      json: { error: { code: "desktop_session_required" } },
    });
  });
  await prepareLaunch(page);
  await menu(page, "file.save");
  await expect(
    page.getByRole("alert").filter({ hasText: "会话已失效" }),
  ).toBeVisible();
  expect(await desktopCalls(page, "desktop_relaunch_session")).toHaveLength(1);
  expect(attempts).toBe(1);
  await expect(page.locator(".shell-save")).toHaveText("未保存");
});
test("desktop notices surface as toasts", async ({ page }) => {
  await setup(page);
  const notice = { kind: "status", message: "已保存到 下载/a.zip" } as const;
  await emitDesktop(page, "desktop:notice", notice);
  const toast = page.getByText(notice.message, { exact: true });
  await expect(toast).toBeVisible();
  const previous = await toast.elementHandle();
  await emitDesktop(page, "desktop:notice", notice);
  await expect.poll(() => previous!.evaluate((n) => n.isConnected)).toBe(false);
  await expect(toast).toBeVisible();
  await emitDesktop(page, "desktop:notice", {
    kind: "error",
    message: "测试下载失败",
  });
  const error = page.getByRole("alert").filter({ hasText: "测试下载失败" });
  await error.getByRole("button", { name: "关闭提示" }).click();
  await expect(error).toHaveCount(0);
});
test("desktop screenshots show edit, code, delivery and the service strip", async ({
  page,
}, info) => {
  const { wgsl } = await setup(page);
  await insert(page, wgsl);
  await expect(page.locator(".program-monitor img").first()).toBeVisible();
  await capture(page, "desktop-edit", info);
  await stage(page, "代码");
  await expect(page.locator(".live-preview-image")).toBeVisible();
  await capture(page, "desktop-code", info);
  await stage(page, "交付");
  await expect(
    page.getByRole("heading", { name: /单个作品交付/ }),
  ).toBeVisible();
  await capture(page, "desktop-delivery", info);
  await emitDesktop(page, "desktop:service", failed);
  await page.locator(".service-strip summary").click();
  await capture(page, "desktop-service-failed", info);
});
test("desktop text history handles CodeMirror chords and native inputs once", async ({
  page,
}) => {
  await setup(page);
  await stage(page, "代码");
  const code = page.getByRole("textbox", { name: "WGSL 场景代码" });
  await code.focus();
  await page.keyboard.insertText("// first edit\n");
  // Move the cursor to start a distinct CodeMirror history group.
  await page.keyboard.press("Meta+ArrowDown");
  await expect(code).toContainText("first edit");
  // CodeMirror groups nearby typing for 500ms, independently of the App menu.
  // Allow a new typing group so a second undo is observable.
  await page.waitForTimeout(550);
  await page.keyboard.insertText(" // second edit");
  await expect(code).toContainText("second edit");
  await page.keyboard.press("Meta+z");
  await expect(code).toContainText("first edit");
  await expect(code).not.toContainText("second edit");
  await menu(page, "edit.undo");
  await expect(code).toContainText("first edit");
  await expect(code).not.toContainText("second edit");
  await menu(page, "edit.redo");
  await expect(code).toContainText("second edit");
  await stage(page, "剪辑");
  const field = page.getByRole("searchbox", { name: "搜索媒体" });
  await field.focus();
  await page.keyboard.insertText("native-history");
  await menu(page, "edit.undo");
  await expect(field).toHaveValue("");
  await menu(page, "edit.redo");
  await expect(field).toHaveValue("native-history");
});
test("desktop audio asset refresh preserves an unsaved sound timeline and its revision", async ({
  page,
}) => {
  await setup(page);
  let revision = "audio-original";
  const assets = [{ id: "audio-a", name: "提示", duration_seconds: 4 }];
  await page.route("**/api/operations/get_project_audio", (r) =>
    r.fulfill({
      json: { assets, revision_id: revision, timeline: { clips: [] } },
    }),
  );
  await stage(page, "声音");
  const tabs = page.getByRole("navigation", { name: "声音工作区分页" });
  await tabs.getByRole("button", { name: "音频素材" }).click();
  await page.getByRole("button", { name: "添加 提示 到音轨" }).click();
  await tabs.getByRole("button", { name: /时间线/ }).click();
  const start = page
    .getByRole("region", { name: "项目音轨" })
    .getByLabel("时间线起点（秒）", { exact: true });
  await start.fill("2");
  revision = "audio-external-revision";
  await page.route("**/api/operations/import_audio", (r) => {
    const asset = {
      id: "audio-b",
      name: r.request().postDataJSON().name,
      duration_seconds: 2,
    };
    assets.push(asset);
    return r.fulfill({ json: { asset } });
  });
  await drop(page, ["/tmp/new.wav"]);
  await expect(
    page.getByText("已导入 1 个音频：new", { exact: true }),
  ).toBeVisible();
  await tabs.getByRole("button", { name: "音频素材" }).click();
  await expect(
    page.getByRole("button", { name: "添加 new 到音轨" }),
  ).toBeVisible();
  await tabs.getByRole("button", { name: /时间线/ }).click();
  await expect(start).toHaveValue("2");
  let expectedRevision = "";
  await page.route("**/api/operations/set_project_audio", (r) => {
    expectedRevision = r.request().postDataJSON().expected_revision_id;
    return r.fulfill({
      status: 400,
      json: { error: { code: "revision_conflict", message: "changed" } },
    });
  });
  await menu(page, "file.save");
  await expect.poll(() => expectedRevision).toBe("audio-original");
  await expect(start).toHaveValue("2");
  await expect(page.locator(".shell-save")).toHaveText("未保存");
});
