import { useState } from "react";

const patches = [
  ["白 9.5", "text"],
  ["N8", "primary"],
  ["N6.5", "neutral65"],
  ["N5", "scrollbar"],
  ["N3.5", "border"],
  ["黑 2", "previewBackground"],
];
const preference = "chromascript.monitor-surround";

export function useMonitorSurround() {
  const [value, setValue] = useState(() => {
    const stored = localStorage.getItem(preference);
    return (
      patches.find((patch) => patch[1] === stored)?.[1] ?? "previewBackground"
    );
  });
  return [
    value,
    (next: string) => {
      localStorage.setItem(preference, next);
      setValue(next);
    },
  ] as const;
}

export function MonitorLadder({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="monitor-ladder" role="radiogroup" aria-label="监视器背景">
      {patches.map(([name, color]) => (
        <label key={color} title={`监视器背景 · ${name}`}>
          <input
            type="radio"
            name="monitor-surround"
            aria-label={name}
            checked={value === color}
            style={{ backgroundColor: `var(--color-${color})` }}
            onChange={() => onChange(color)}
          />
        </label>
      ))}
    </div>
  );
}
