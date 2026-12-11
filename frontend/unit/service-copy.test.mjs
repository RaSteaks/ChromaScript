import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./load-module.mjs";
const { phaseCopy, errorCopy } = await loadModule("serviceCopy.ts");
test("every native phase has a Chinese progress message", () => {
  assert.deepEqual(
    ["config", "takeover", "spawn", "health", "session", null].map(phaseCopy),
    [
      "读取配置…",
      "查找已在运行的服务…",
      "启动本地服务…",
      "等待服务就绪…",
      "打开工作区…",
      "准备中…",
    ],
  );
});
test("only a legacy or headless service offers explicit replacement", () => {
  const codes = [
    "port_unavailable",
    "spawn_failed",
    "health_timeout",
    "crashed",
    "incompatible_service",
    "editor_unavailable",
    "editor_load_failed",
    "config_invalid",
    "workspace_unavailable",
    "runtime_missing",
  ];
  for (const code of codes) {
    const copy = errorCopy(code);
    assert.match(copy.title, /\p{Script=Han}/u);
    assert.match(copy.body, /\p{Script=Han}/u);
    const replacement = {
      incompatible_service: "停止旧服务并重试",
      editor_unavailable: "停止服务并使用内置版本",
    };
    assert.equal(copy.stopExisting, Object.hasOwn(replacement, code));
    assert.equal(copy.retryLabel, replacement[code] ?? "重试");
  }
  assert.equal(errorCopy("future_error").body, "本地服务未能启动。");
});
