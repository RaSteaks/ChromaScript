import { Modal } from "./components";

import { shortcutGroups } from "./commandKeys";
import { isDesktop } from "./desktop";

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
        {shortcutGroups(isDesktop()).map(([group, entries]) => (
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
      <p className="hint">
        {isDesktop()
          ? "带 ⌘ 的快捷键也可在菜单栏中找到。输入文字时，单键快捷键不生效。"
          : "Windows / Linux 使用 Ctrl 对应 ⌘，Alt 对应 ⌥。"}
      </p>
    </Modal>
  );
}
