import { basename, type DropPlan } from "./desktopDrop";

export function DropOverlay({
  plan,
  projectName,
  workName,
}: {
  plan: DropPlan | null;
  projectName: string;
  workName: string;
}) {
  if (!plan) return null;
  let title: string,
    detail: string,
    files = "";
  switch (plan.kind) {
    case "audio":
      title = `松开以导入 ${plan.paths.length} 个音频`;
      detail = `导入到「${projectName}」的音频素材，原文件不会被修改。`;
      files =
        plan.paths.slice(0, 3).map(basename).join("、") +
        (plan.paths.length > 3 ? ` 等 ${plan.paths.length} 个` : "");
      break;
    case "gltf":
      title = "松开以导入 glTF 模型";
      detail = `导入到当前作品「${workName}」，导入前可确认资源名称。`;
      files = basename(plan.path);
      break;
    case "reject":
      title = "无法导入";
      detail = plan.reason;
  }
  return (
    <div
      className="drop-overlay"
      data-accept={plan.kind !== "reject"}
      data-kind={plan.kind}
      aria-hidden="true"
    >
      <div className="drop-card">
        <h2 className="drop-title">{title}</h2>
        <p>{detail}</p>
        {files && <p className="drop-files">{files}</p>}
      </div>
    </div>
  );
}
