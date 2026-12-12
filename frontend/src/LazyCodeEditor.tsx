import { Component, lazy, Suspense, type ComponentProps } from "react";
import { Button, Textarea } from "./components";

// Keep CodeMirror and the language grammars out of the timeline startup path.
// React caches rejected lazy imports, so a retry needs a fresh component type.
function loadEditor() {
  return lazy(async () => {
    const module = await import("./CodeEditor");
    return { default: module.CodeEditor };
  });
}

type EditorProps = ComponentProps<ReturnType<typeof loadEditor>>;

// A daemon restart can invalidate the hashed chunk URL. Keep all drafts in
// their original owners, including while the plain-text fallback is in use.
export class CodeEditor extends Component<EditorProps> {
  state = { Editor: loadEditor(), failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onComposing(false);
  }

  render() {
    const Editor = this.state.Editor;
    if (this.state.failed) {
      const language = this.props.language ?? "typescript";
      const labels = {
        wgsl: "WGSL 场景代码",
        python: "动画 Python 代码",
        typescript: "动画 TypeScript 代码",
      };
      return (
        <div className="motion-code-editor">
          <div className="editor-fallback">
            <div className="section-heading">
              <span role="status">编辑器加载失败，可继续用纯文本编辑。</span>
              <Button
                onClick={() =>
                  this.setState({ Editor: loadEditor(), failed: false })
                }
              >
                重试加载
              </Button>
            </div>
            <Textarea
              aria-label={labels[language]}
              aria-describedby={
                language === "wgsl" ? "code-help" : "motion-code-help"
              }
              className="mono"
              value={this.props.value}
              readOnly={this.props.editable === false}
              spellCheck={false}
              wrap="off"
              onChange={(event) =>
                this.props.onChange(event.currentTarget.value)
              }
              onCompositionStart={() => this.props.onComposing(true)}
              onCompositionEnd={() => this.props.onComposing(false)}
            />
          </div>
        </div>
      );
    }
    return (
      <Suspense
        fallback={
          <div className="motion-code-editor" role="status">
            正在载入编辑器…
          </div>
        }
      >
        <Editor {...this.props} />
      </Suspense>
    );
  }
}
