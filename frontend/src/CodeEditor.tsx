import { memo, useMemo } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

// The shared editor supports float factories and SDR React/JSX, with local language support.
// The editor consumes the workstation's
// generated tokens. Tab leaves the editor so keyboard focus is never trapped.
const theme = EditorView.theme(
  {
    "&": {
      backgroundColor: "var(--color-background)",
      color: "var(--color-text)",
      fontSize: "12px",
    },
    ".cm-content": {
      fontFamily: "var(--font-mono)",
      caretColor: "var(--color-focus)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--color-surface)",
      color: "var(--color-muted)",
      borderColor: "var(--color-border)",
    },
    ".cm-activeLine, .cm-activeLineGutter": {
      backgroundColor: "var(--color-surface)",
    },
    "&.cm-focused": {
      outline: "2px solid var(--color-focus)",
      outlineOffset: "-2px",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--color-focus)" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
      backgroundColor: "var(--color-surface)",
    },
    ".cm-scroller": { overflow: "auto", scrollbarGutter: "stable" },
  },
  { dark: true },
);
const extensions = [
  // The default light syntax colors lose contrast on the neutral dark canvas.
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.keyword, color: "var(--color-primary)" },
      { tag: tags.string, color: "var(--color-muted)" },
      { tag: [tags.number, tags.bool], color: "var(--color-text)" },
      { tag: tags.comment, color: "var(--color-muted)" },
      {
        tag: [tags.typeName, tags.function(tags.variableName)],
        color: "var(--color-focus)",
      },
    ]),
  ),
];

// Playback and queue updates leave the source editor untouched.
export const CodeEditor = memo(function CodeEditor({
  value,
  onChange,
  onComposing,
  language = "typescript",
  editable = true,
}: {
  // Python has no bundled grammar: plain text beats a misleading JS parse.
  language?: "typescript" | "wgsl" | "python";
  editable?: boolean;
  value: string;
  onChange: (value: string) => void;
  onComposing: (value: boolean) => void;
}) {
  // Status polling must not reconfigure the editor or disturb its editing state.
  const editorExtensions = useMemo(
    () => [
      ...extensions,
      ...(language === "typescript"
        ? [javascript({ jsx: true, typescript: true })]
        : []),
      EditorView.contentAttributes.of({
        "aria-label":
          language === "wgsl"
            ? "WGSL 场景代码"
            : language === "python"
              ? "动画 Python 代码"
              : "动画 TypeScript 代码",
        "aria-describedby":
          language === "wgsl" ? "code-help" : "motion-code-help",
      }),
    ],
    [language],
  );
  return (
    <div
      className="motion-code-editor"
      onCompositionStart={() => onComposing(true)}
      onCompositionEnd={() => onComposing(false)}
    >
      <CodeMirror
        value={value}
        onChange={onChange}
        theme={theme}
        editable={editable}
        // WGSL uses the same editor without applying an incorrect JavaScript grammar.
        extensions={editorExtensions}
        height="100%"
        indentWithTab={false}
        onCreateEditor={(view) => {
          // CodeMirror keeps its scroll wrapper at tabindex=-1 by default.
          // Make the overflow surface independently keyboard-scrollable too.
          view.scrollDOM.tabIndex = 0;
          view.scrollDOM.setAttribute("aria-label", "代码滚动区域");
          view.scrollDOM.setAttribute("role", "region");
        }}
        basicSetup={{ autocompletion: true, foldGutter: true }}
      />
    </div>
  );
});
