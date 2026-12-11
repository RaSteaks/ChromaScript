import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { access, readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  capture,
  desktopCalls,
  emitDesktop,
  failed,
  installDesktopMock,
  ready,
  setDesktopResponse,
} from "./desktop-mock";
import type { ServiceErrorCode } from "../src/desktopTypes";

const root = new URL("../dist-shell/", import.meta.url);
const url = "http://chromascript-shell.invalid/";
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async () => {
  await access(new URL("shell.html", root)).catch(() => {
    throw new Error("请先执行 npm run build:shell");
  });
});
async function open(page: Page, desktop = true) {
  if (desktop)
    await installDesktopMock(page, {
      status: { state: "starting", phase: "spawn" },
    });
  await page.route(url + "**", (route) => {
    const path =
      new URL(route.request().url()).pathname.slice(1) || "shell.html";
    return route.fulfill({ path: fileURLToPath(new URL(path, root)) });
  });
  await page.goto(url);
}
test("launch page shows the current phase and workspace", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await expect(page.getByRole("heading")).toHaveText("正在启动本地服务");
  await expect(page.getByRole("status")).toHaveText("启动本地服务…");
  await expect(page.locator("dd")).toHaveText(["/tmp/cs-test", "8876"]);
  await emitDesktop(page, "desktop:service", {
    ...ready,
    state: "starting",
    phase: "health",
  });
  await expect(page.getByRole("status")).toHaveText("等待服务就绪…");
  await expect(page.getByText("首次启动需要", { exact: false })).toHaveCount(0);
  await page.clock.fastForward(10500);
  await expect(page.getByRole("button", { name: "显示日志" })).toBeVisible();
  await emitDesktop(page, "desktop:service", {
    ...ready,
    state: "restarting",
    phase: "session",
  });
  await expect(page.getByRole("heading")).toHaveText(
    "服务意外退出，正在重新启动",
  );
  await emitDesktop(page, "desktop:service", ready);
  await expect(page.getByRole("heading")).toHaveText("正在打开工作区");
});
test("launch page explains failures with actions", async ({ page }) => {
  await open(page);
  const causes: [ServiceErrorCode, string][] = [
    ["port_unavailable", "8765–8799"],
    ["spawn_failed", "内置服务进程"],
    ["crashed", "自动重启也未成功"],
    ["config_invalid", "配置文件"],
    ["workspace_unavailable", "写入权限"],
    ["runtime_missing", "重新安装"],
    ["incompatible_service", "中断它正在运行的任务"],
    ["editor_unavailable", "内置服务"],
    ["editor_load_failed", "网页构建"],
    ["health_timeout", "30 秒"],
  ];
  for (const [code, copy] of causes) {
    await emitDesktop(page, "desktop:service", {
      ...failed,
      error: { code, message: "Native message" },
    });
    await expect(page.getByRole("alert")).toContainText(copy);
  }
  await expect(page.locator("#shell-title")).toBeFocused();
  await expect(page).toHaveTitle("启动失败 · ChromaScript");
  for (const item of [
    page.locator("summary"),
    ...["重试", "显示日志", "退出"].map((name) =>
      page.getByRole("button", { name, exact: true }),
    ),
  ]) {
    await page.keyboard.press("Tab");
    await expect(item).toBeFocused();
  }
  await page.locator("summary").click();
  await expect(page.getByText("health_timeout")).toBeVisible();
  await page.getByRole("button", { name: "显示日志" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  expect(await desktopCalls(page, "desktop_open_logs")).toHaveLength(1);
  expect(await desktopCalls(page, "desktop_quit")).toHaveLength(1);
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("button", { name: "正在重试…" })).toBeDisabled();
  expect((await desktopCalls(page, "desktop_retry_service"))[0].args).toEqual({
    stopExisting: false,
  });
  await emitDesktop(page, "desktop:service", {
    ...failed,
    error: { code: "incompatible_service", message: "old" },
  });
  await setDesktopResponse(page, "desktop_retry_service", {
    __error: "IPC test",
  });
  await page.getByRole("button", { name: "停止旧服务并重试" }).click();
  await expect(page.getByText("重试未能开始：IPC test")).toBeVisible();
  expect(
    (await desktopCalls(page, "desktop_retry_service")).at(-1)?.args,
  ).toEqual({ stopExisting: true });
  await emitDesktop(page, "desktop:service", { ...ready, state: "starting" });
  await expect(page.getByRole("heading")).toHaveText("正在启动本地服务");
  await emitDesktop(page, "desktop:notice", { kind: "error", message: "工作区文件名冲突：server.json" });
  await expect(page.getByRole("alert")).toHaveText("工作区文件名冲突：server.json");
});
test("launch page subscribes before reading status", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("status")).toHaveText("启动本地服务…");
  const calls = await page.evaluate(() => window.__desktopMock.calls);
  const first = calls.findIndex(
    (c) =>
      c.cmd === "plugin:event|listen" && c.args.event === "desktop:service",
  );
  expect(first).toBeGreaterThanOrEqual(0);
  expect(
    calls.findIndex((c) => c.cmd === "desktop_service_status"),
  ).toBeGreaterThan(first);
});
test("launch page bundle stays small", async () => {
  const assets = new URL("assets/", root);
  let bytes = 0;
  for (const file of (await readdir(assets)).filter((name) =>
    name.endsWith(".js"),
  )) {
    const source = await readFile(new URL(file, assets));
    expect(source.toString()).not.toMatch(/three|codemirror|remotion|lucide/i);
    bytes += gzipSync(source).length;
  }
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(70 * 1024);
});
test("launch page accessibility and screenshots cover startup and failure", async ({
  page,
}, info) => {
  await open(page);
  await expect(page.getByRole("status")).toHaveText("启动本地服务…");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await capture(page, "shell-starting", info);
  await emitDesktop(page, "desktop:service", failed);
  await expect(page.getByRole("alert")).toContainText("30 秒");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await capture(page, "shell-failed", info);
});
test("launch page explains the browser fallback", async ({ page }) => {
  await open(page, false);
  await expect(page.getByRole("heading")).toHaveText(
    "此页面只在 ChromaScript App 中使用。",
  );
  await expect(page.getByRole("button")).toHaveCount(0);
});
test("a gated daemon refuses a direct browser visit", async ({
  page,
}, info) => {
  const target = process.env.CHROMASCRIPT_GATED_URL;
  test.skip(
    !target,
    "Set CHROMASCRIPT_GATED_URL to a second isolated service without --dev-browser-access.",
  );
  expect(new URL(target!).hostname).toBe("127.0.0.1");
  const health = await (await page.request.get(target! + "/health")).json();
  expect(health.browser_access).toBe(false);
  expect(health.workspace).toBe(process.env.CHROMASCRIPT_GATED_WORKSPACE);
  expect((await page.goto(target! + "/"))?.status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "请从 ChromaScript App 打开" }),
  ).toBeVisible();
  expect(await page.locator("script[src],link[href],img").count()).toBe(0);
  await capture(page, "desktop-browser-refused-" + new URL(target!).port, info);
});
