import type { WebCommandId } from "./desktopTypes";

export type CommandId = WebCommandId | "timeline.undo" | "timeline.redo";
type CommandMeta = {
  label: string;
  page: "global" | "edit" | "preview" | "sound";
  menuKey?: { code: string; shift?: boolean };
  typingSensitive?: boolean;
};
export const COMMANDS: Record<CommandId, CommandMeta> = {
  "file.save": {
    label: "保存",
    page: "global",
    menuKey: { code: "KeyS", shift: false },
  },
  "file.importAudio": { label: "导入音频…", page: "global" },
  "file.importGltf": { label: "导入 glTF 模型…", page: "preview" },
  "edit.undo": {
    label: "撤销",
    page: "global",
    menuKey: { code: "KeyZ", shift: false },
  },
  "edit.redo": {
    label: "重做",
    page: "global",
    menuKey: { code: "KeyZ", shift: true },
  },
  "timeline.undo": { label: "撤销剪辑", page: "edit" },
  "timeline.redo": { label: "重做剪辑", page: "edit" },
  "timeline.splitAtPlayhead": {
    label: "在播放头切割",
    page: "edit",
    menuKey: { code: "KeyK", shift: false },
    typingSensitive: true,
  },
  "timeline.zoomIn": {
    label: "放大时间线",
    page: "edit",
    menuKey: { code: "Equal" },
    typingSensitive: true,
  },
  "timeline.zoomOut": {
    label: "缩小时间线",
    page: "edit",
    menuKey: { code: "Minus" },
    typingSensitive: true,
  },
  "timeline.fit": { label: "适配全部", page: "edit" },
  "view.page.works": {
    label: "作品",
    page: "global",
    menuKey: { code: "Digit1", shift: false },
  },
  "view.page.edit": {
    label: "剪辑",
    page: "global",
    menuKey: { code: "Digit2", shift: false },
  },
  "view.page.code": {
    label: "代码",
    page: "global",
    menuKey: { code: "Digit3", shift: false },
  },
  "view.page.sound": {
    label: "声音",
    page: "global",
    menuKey: { code: "Digit4", shift: false },
  },
  "view.page.delivery": {
    label: "交付",
    page: "global",
    menuKey: { code: "Digit5", shift: false },
  },
  "view.page.jobs": {
    label: "任务",
    page: "global",
    menuKey: { code: "Digit6", shift: false },
  },
  "view.expandMonitor": { label: "大屏查看", page: "global" },
  "help.shortcuts": { label: "快捷键", page: "global" },
  "help.mcp": { label: "MCP 接口", page: "global" },
};
const menuCodes = new Set(
  Object.values(COMMANDS).flatMap((item) =>
    item.menuKey ? [item.menuKey.code] : [],
  ),
);
/** AppKit owns these physical Command chords. Leave the DOM event untouched so
 * one native menu invocation performs one edit; unlisted keys stay with the page. */
export function menuOwnsKey(
  e: Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey">,
  desktop: boolean,
) {
  return (
    desktop && e.metaKey && !e.ctrlKey && !e.altKey && menuCodes.has(e.code)
  );
}
export function isTextEditingTarget(el: Element | null) {
  if (!el) return false;
  if (
    el.closest(".cm-editor") ||
    (el as HTMLElement).isContentEditable ||
    el.tagName === "TEXTAREA"
  )
    return true;
  return (
    el.tagName === "INPUT" &&
    !/^(checkbox|radio|range|button|submit|reset|color|file|image)$/.test(
      (el as HTMLInputElement).type,
    )
  );
}
type CommandContext = {
  keyHandled: boolean;
  viaKeyboard: boolean;
  typing: boolean;
  modalOpen: boolean;
  previewExpanded: boolean;
};
/** The editor may already have consumed the chord. A pointer menu action has
 * no chord and can intentionally split while a feedback text field is focused. */
export function shouldRunMenuCommand(id: WebCommandId, ctx: CommandContext) {
  if (ctx.keyHandled) return false;
  if (id === "edit.undo" || id === "edit.redo") return true;
  if (ctx.modalOpen) return false;
  if (
    ctx.previewExpanded &&
    id !== "view.expandMonitor" &&
    id !== "file.save" &&
    !id.startsWith("timeline.")
  )
    return false;
  return !(ctx.viaKeyboard && ctx.typing && COMMANDS[id].typingSensitive);
}

const groups = {
  全局: [
    ["Shift + 1…6", "切换工作区页面"],
    ["?", "打开快捷键"],
    ["Esc", "关闭对话框"],
  ],
  剪辑: [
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
  播放: [
    ["空格", "播放 / 暂停"],
    ["J / K / L", "倒放 / 停止 / 正放"],
    ["← / →", "上一帧 / 下一帧"],
    ["⇧ ← / →", "前后十帧"],
    ["↑ / ↓", "上一处 / 下一处剪辑点"],
    ["Home / End", "序列开头 / 结尾"],
    ["I / O", "设置入点 / 出点"],
    ["⌥ X", "清除入出点"],
  ],
};

export function shortcutGroups(desktop: boolean) {
  if (!desktop) return Object.entries(groups);
  return Object.entries({
    全局: [
      ["⌘ 1…6 / Shift + 1…6", "切换工作区页面"],
      ["⌘ S", "保存当前页面（剪辑、代码、声音音轨）"],
      ...groups.全局.slice(1),
    ],
    剪辑: groups.剪辑.slice(1),
    播放: groups.播放,
  });
}
