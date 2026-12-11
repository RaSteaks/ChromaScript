/// <reference types="vite/client" />
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  COMMANDS,
  isTextEditingTarget,
  menuOwnsKey,
  shouldRunMenuCommand,
  type CommandId,
} from "./commandKeys";
import { isDesktop, onDesktop, setMenuState } from "./desktop";
import {
  WEB_COMMAND_IDS,
  type MenuCommandState,
  type WebCommandId,
} from "./desktopTypes";

type Registration = MenuCommandState & { run: () => void };
const stacks = new Map<CommandId, Registration[]>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());
export function subscribeCommands(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const warnedOwners = new Set<CommandId>();
export function registerCommand(id: CommandId, registration: Registration) {
  const stack = stacks.get(id) ?? [];
  if (import.meta.env.DEV && stack.length && !warnedOwners.has(id)) {
    warnedOwners.add(id);
    console.warn("多个可见组件注册了同一菜单命令", id);
  }
  stack.push(registration);
  stacks.set(id, stack);
  notify();
  return {
    update(state: MenuCommandState) {
      if (
        registration.enabled === state.enabled &&
        registration.checked === state.checked
      )
        return;
      Object.assign(registration, state);
      notify();
    },
    dispose() {
      const index = stack.indexOf(registration);
      if (index < 0) return;
      stack.splice(index, 1);
      if (!stack.length) stacks.delete(id);
      notify();
    },
  };
}
export function commandState(id: CommandId): MenuCommandState {
  const reg = stacks.get(id)?.at(-1);
  return { enabled: reg?.enabled ?? false, checked: reg?.checked };
}
export function runCommand(id: CommandId) {
  const reg = stacks.get(id)?.at(-1);
  if (!reg?.enabled) return false;
  reg.run();
  return true;
}
export function useCommand(
  id: CommandId,
  run: () => void,
  {
    when = true,
    enabled = true,
    checked,
  }: Partial<MenuCommandState> & { when?: boolean } = {},
) {
  const current = useRef({ run, enabled, checked });
  const handle = useRef<ReturnType<typeof registerCommand> | null>(null);
  useLayoutEffect(() => {
    current.current = { run, enabled, checked };
    handle.current?.update({ enabled, checked });
  });
  useLayoutEffect(() => {
    if (!isDesktop() || !when) return;
    handle.current = registerCommand(id, {
      ...current.current,
      run: () => current.current.run(),
    });
    return () => {
      handle.current?.dispose();
      handle.current = null;
    };
  }, [id, when]);
}

/** Our custom Edit menu replaces WebKit's responder-chain Undo item. Route
 * history to the focused CodeMirror keymap or native input before the timeline. */
export function editHistory(kind: "undo" | "redo") {
  const el = document.activeElement;
  if (isTextEditingTarget(el)) {
    // Only the document surface itself uses CodeMirror history. Search/replace
    // panel inputs live inside .cm-editor but own native text undo.
    const editor = el?.closest(".cm-content");
    if (editor) {
      // CodeMirror's installed history extension handles the native beforeinput
      // actions directly, including redo with no physical Shift/Z key event.
      editor.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: kind === "undo" ? "historyUndo" : "historyRedo",
          bubbles: true,
          cancelable: true,
        }),
      );
    } else {
      document.execCommand(kind);
    }
  } else if (!document.querySelector("dialog[open]")) {
    runCommand(kind === "undo" ? "timeline.undo" : "timeline.redo");
  }
}

export function useDesktopCommandBridge(dirty: boolean) {
  const dirtyRef = useRef(dirty);
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
    notify();
  }, [dirty]);
  useEffect(() => {
    if (!isDesktop()) return;
    let chord:
      { event: KeyboardEvent; at: number; typing: boolean } | undefined;
    const capture = (event: KeyboardEvent) => {
      chord = menuOwnsKey(event, true)
        ? {
            event,
            at: performance.now(),
            typing: isTextEditingTarget(
              event.target instanceof Element ? event.target : null,
            ),
          }
        : undefined;
    };
    window.addEventListener("keydown", capture, true);
    const off = onDesktop("desktop:menu", ({ id }) => {
      const key = COMMANDS[id]?.menuKey;
      const match =
        chord &&
        key?.code === chord.event.code &&
        (key.shift === undefined || key.shift === chord.event.shiftKey) &&
        performance.now() - chord.at <= 1000
          ? chord
          : undefined;
      chord = undefined;
      if (
        shouldRunMenuCommand(id, {
          viaKeyboard: !!match,
          keyHandled:
            !!match &&
            (match.event.defaultPrevented || match.event.isComposing),
          typing: match?.typing ?? isTextEditingTarget(document.activeElement),
          modalOpen: !!document.querySelector("dialog[open]"),
          previewExpanded: !!document.querySelector(
            ".preview-panel.is-expanded",
          ),
        })
      )
        runCommand(id);
    });

    let timer: ReturnType<typeof setTimeout>;
    let sending = false,
      queued = false,
      disposed = false,
      warned = false;
    let sent = "";
    const sync = async () => {
      if (disposed) return;
      if (sending) {
        queued = true;
        return;
      }
      const commands = Object.fromEntries(
        WEB_COMMAND_IDS.map((id) => [id, commandState(id)]),
      ) as Record<WebCommandId, MenuCommandState>;
      const dirty = dirtyRef.current;
      const payload = JSON.stringify([commands, dirty]);
      if (sent === payload) return;
      sending = true;
      try {
        await setMenuState(commands, dirty);
        sent = payload;
      } catch (error) {
        if (!warned) console.warn("无法更新原生菜单", error);
        warned = true;
      } finally {
        sending = false;
        if (queued) {
          queued = false;
          void sync();
        }
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), 100);
    };
    const unsubscribe = subscribeCommands(schedule);
    void sync();
    return () => {
      disposed = true;
      off();
      unsubscribe();
      clearTimeout(timer);
      window.removeEventListener("keydown", capture, true);
    };
  }, []);
}
