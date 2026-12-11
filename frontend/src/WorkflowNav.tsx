import { isDesktop } from "./desktop";
import { Button } from "./components";

export const WORKFLOW = [
  { id: "scene", label: "作品" },
  { id: "edit", label: "剪辑" },
  { id: "preview", label: "代码" },
  { id: "sound", label: "声音" },
  { id: "delivery", label: "交付" },
  { id: "jobs", label: "任务" },
] as const;
export type WorkflowStep = (typeof WORKFLOW)[number]["id"];

export function WorkflowNav({
  step,
  onChange,
}: {
  step?: WorkflowStep;
  onChange: (step: WorkflowStep) => void;
}) {
  return (
    <nav className="page-tabs" aria-label="创作流程">
      {WORKFLOW.map((item, index) => (
        <Button
          key={item.id}
          aria-current={step === item.id ? "page" : undefined}
          title={`${item.label} (${isDesktop() ? "⌘" : "Shift+"}${index + 1})`}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </Button>
      ))}
    </nav>
  );
}
