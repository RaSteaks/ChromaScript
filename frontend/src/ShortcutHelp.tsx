import { Modal } from "./components";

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

export function ShortcutHelp({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal focusTitle open={open} onClose={onClose} title="快捷键">
      <div className="shortcut-groups">
        {Object.entries(groups).map(([group, entries]) => (
          <section key={group}>
            <h3>{group}</h3>
            <dl>
              {entries.map(([keys, action]) => (
                <div key={keys}>
                  <dt>{action}</dt>
                  <dd>
                    <kbd>{keys}</kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <p className="hint">Windows / Linux 使用 Ctrl 对应 ⌘，Alt 对应 ⌥。</p>
    </Modal>
  );
}
