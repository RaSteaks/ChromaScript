import { useRef, useState } from "react";
import { FolderSearch } from "lucide-react";
import { Button, Field, Modal, Notice } from "./components";
import { isDesktop, pickFiles } from "./desktop";
import { gltfAssetName, gltfPicker, isGltfPath } from "./desktopDrop";

export function GltfImportDialog({
  initialPath,
  assets,
  block,
  onImport,
  onClose,
}: {
  initialPath: string;
  assets: Record<string, string>;
  block: string | null;
  onImport: (name: string, path: string) => Promise<void>;
  onClose: () => void;
}) {
  const [path, setPath] = useState(initialPath);
  const [name, setName] = useState(
    initialPath ? gltfAssetName(initialPath) : "",
  );
  const [named, setNamed] = useState(false);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState("");
  const [busy, setBusy] = useState(false);
  // Choosing a file is not importing: the native picker only locks the form,
  // so the primary action never claims a request that has not been sent.
  const [picking, setPicking] = useState(false);
  const locked = busy || picking;
  const inFlight = useRef(false);
  function changePath(next: string) {
    setPath(next);
    if (!named) setName(next ? gltfAssetName(next) : "");
    setInvalid("");
  }
  async function pick() {
    setPicking(true);
    try {
      const paths = await pickFiles({
        ...gltfPicker,
        defaultPath: path || undefined,
      });
      if (paths?.[0]) changePath(paths[0]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  }
  function reject(field: string, message: string) {
    setInvalid(field);
    setError(message);
    document.getElementById(field)?.focus();
  }
  async function submit() {
    if (block || locked || inFlight.current) return;
    if (!path.trim())
      return reject("gltf-path", "请输入 .gltf 或 .glb 文件的绝对路径。");
    if (!path.startsWith("/")) return reject("gltf-path", "请输入绝对路径。");
    if (!isGltfPath(path))
      return reject("gltf-path", "请选择 .gltf 或 .glb 文件。");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name))
      return reject(
        "gltf-name",
        "资源名称只能包含英文字母、数字、下划线和连字符，最多 80 个字符。",
      );
    inFlight.current = true;
    setBusy(true);
    setInvalid("");
    setError("");
    try {
      await onImport(name, path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title="导入 glTF 模型"
      onClose={() => {
        if (!locked) onClose();
      }}
    >
      <p>
        模型及其依赖文件（.bin、贴图）会嵌入当前作品，并保存为新修订。代码和时间设置保留。
      </p>
      <Field
        id="gltf-path"
        label="模型文件"
        invalid={invalid === "gltf-path"}
        hint="依赖必须与模型在同一文件夹内。不支持网络地址、Draco、Meshopt 和 KTX2。"
      >
        <div className="gltf-file">
          <input
            id="gltf-path"
            className="mono"
            value={path}
            disabled={locked}
            aria-invalid={invalid === "gltf-path"}
            aria-describedby="gltf-path-help"
            onChange={(e) => changePath(e.target.value)}
          />
          {isDesktop() && (
            <Button disabled={locked} onClick={() => void pick()}>
              <FolderSearch size={14} />
              选择文件…
            </Button>
          )}
        </div>
      </Field>
      <Field
        id="gltf-name"
        label="资源名称"
        invalid={invalid === "gltf-name"}
        hint={
          Object.hasOwn(assets, name)
            ? `将替换同名资源「${name}」，之前的修订不受影响。`
            : `代码中用 loadGLTF("${name || "model"}") 读取。`
        }
      >
        <input
          id="gltf-name"
          value={name}
          disabled={locked}
          aria-invalid={invalid === "gltf-name"}
          aria-describedby="gltf-name-help"
          onChange={(e) => {
            setName(e.target.value);
            setNamed(true);
            setInvalid("");
          }}
        />
      </Field>
      <Notice error text={error || block || ""} />
      <div className="modal-actions">
        <Button disabled={locked} onClick={onClose}>
          取消
        </Button>
        <Button
          className="primary gltf-submit"
          disabled={locked || !!block}
          onClick={() => void submit()}
        >
          {busy ? "正在导入…" : "导入模型"}
        </Button>
      </div>
    </Modal>
  );
}
