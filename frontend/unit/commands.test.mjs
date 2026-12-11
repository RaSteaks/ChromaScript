import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./load-module.mjs";

const {
  COMMANDS,
  menuOwnsKey,
  shouldRunMenuCommand,
  isTextEditingTarget,
  shortcutGroups,
} = await loadModule("commandKeys.ts");
const { WEB_COMMAND_IDS } = await loadModule("desktopTypes.ts");
test("all eighteen native command IDs have menu metadata", () => {
  const expected = [
    "file.save",
    "file.importAudio",
    "file.importGltf",
    "edit.undo",
    "edit.redo",
    "timeline.splitAtPlayhead",
    "timeline.zoomIn",
    "timeline.zoomOut",
    "timeline.fit",
    "view.page.works",
    "view.page.edit",
    "view.page.code",
    "view.page.sound",
    "view.page.delivery",
    "view.page.jobs",
    "view.expandMonitor",
    "help.shortcuts",
    "help.mcp",
  ];
  assert.deepEqual(WEB_COMMAND_IDS, expected);
  for (const id of expected) {
    assert.ok(COMMANDS[id].page);
    assert.ok(COMMANDS[id].label);
  }
});
test("native ownership is limited to listed physical Command chords", () => {
  const event = { code: "KeyS", metaKey: true, ctrlKey: false, altKey: false };
  for (const code of [
    "KeyS",
    "KeyZ",
    "KeyK",
    "Equal",
    "Minus",
    "Digit1",
    "Digit2",
    "Digit3",
    "Digit4",
    "Digit5",
    "Digit6",
  ]) {
    for (const shiftKey of [true, false]) {
      assert.equal(menuOwnsKey({ ...event, code, shiftKey }, true), true);
      assert.equal(menuOwnsKey({ ...event, code, shiftKey }, false), false);
    }
  }
  for (const extra of [
    { code: "KeyY" },
    { code: "KeyB" },
    { code: "Enter" },
    { code: "Digit7" },
    { altKey: true },
    { ctrlKey: true },
    { metaKey: false },
  ])
    assert.equal(menuOwnsKey({ ...event, ...extra }, true), false);
});
test("menu dispatch respects consumed keys, modals, expanded pictures and typing", () => {
  const context = {
    viaKeyboard: true,
    keyHandled: false,
    typing: false,
    modalOpen: false,
    previewExpanded: false,
  };
  const run = (id, ctx) => shouldRunMenuCommand(id, { ...context, ...ctx });
  assert.equal(run("edit.undo", { keyHandled: true, modalOpen: true }), false);
  assert.equal(run("edit.redo", { modalOpen: true }), true);
  assert.equal(run("view.page.edit", { modalOpen: true }), false);
  for (const id of ["view.expandMonitor", "file.save", "timeline.zoomIn"])
    assert.equal(run(id, { previewExpanded: true }), true);
  assert.equal(run("help.mcp", { previewExpanded: true }), false);
  assert.equal(run("timeline.splitAtPlayhead", { typing: true }), false);
  assert.equal(run("file.save", { typing: true }), true);
  assert.equal(
    run("timeline.splitAtPlayhead", { typing: true, viaKeyboard: false }),
    true,
  );
});
test("only editable text targets own text history", () => {
  const field = (tagName, type, cm = false) => ({
    tagName,
    type,
    closest: () => (cm ? {} : null),
  });
  for (const type of ["text", "number", "search", "email", "password"])
    assert.equal(isTextEditingTarget(field("INPUT", type)), true);
  for (const type of [
    "checkbox",
    "radio",
    "range",
    "button",
    "submit",
    "reset",
    "color",
    "file",
    "image",
  ])
    assert.equal(isTextEditingTarget(field("INPUT", type)), false);
  assert.equal(isTextEditingTarget(field("TEXTAREA")), true);
  assert.equal(isTextEditingTarget(field("SPAN", "", true)), true);
  assert.equal(
    isTextEditingTarget({ ...field("DIV"), isContentEditable: true }),
    true,
  );
  assert.equal(isTextEditingTarget(field("SELECT")), false);
  assert.equal(isTextEditingTarget(null), false);
});
test("shortcut help preserves all 22 browser rows and lists desktop page and save keys", () => {
  const browser = [
    [
      "全局",
      [
        ["Shift + 1…6", "切换工作区页面"],
        ["?", "打开快捷键"],
        ["Esc", "关闭对话框"],
      ],
    ],
    [
      "剪辑",
      [
        ["⌘ S", "保存序列"],
        ["⌘ Z / ⇧ ⌘ Z", "撤销 / 重做"],
        ["V / B", "选择 / 刀片工具"],
        ["⌘ K", "在播放头切割"],
        ["N", "开关吸附"],
        [", / .", "插入 / 覆盖素材"],
        ["Delete / ⇧ Delete", "删除 / 波纹删除"],
        ["⌥ ← / →", "微移所选片段"],
        ["⌘ − / ⌘ +", "缩小 / 放大时间线"],
        ["\\", "适配全部"],
        ["⌘ ↵", "发送片段反馈"],
      ],
    ],
    [
      "播放",
      [
        ["空格", "播放 / 暂停"],
        ["J / K / L", "倒放 / 停止 / 正放"],
        ["← / →", "上一帧 / 下一帧"],
        ["⇧ ← / →", "前后十帧"],
        ["↑ / ↓", "上一处 / 下一处剪辑点"],
        ["Home / End", "序列开头 / 结尾"],
        ["I / O", "设置入点 / 出点"],
        ["⌥ X", "清除入出点"],
      ],
    ],
  ];
  assert.deepEqual(shortcutGroups(false), browser);
  const desktop = shortcutGroups(true);
  assert.deepEqual(desktop[0][1].slice(0, 2), [
    ["⌘ 1…6 / Shift + 1…6", "切换工作区页面"],
    ["⌘ S", "保存当前页面（剪辑、代码、声音音轨）"],
  ]);
  assert.deepEqual(desktop[0][1].slice(2), browser[0][1].slice(1));
  assert.deepEqual(desktop[1][1], browser[1][1].slice(1));
  assert.deepEqual(desktop[2], browser[2]);
});
