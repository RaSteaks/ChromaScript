---
version: 1
slug: "frontend-src-app-tsx"
primary_target: "frontend/src/App.tsx"
related_targets: ["frontend/src/SequenceEditor.tsx","frontend/src/style.css"]
---

# Workspace (工作区) surface brief

Scope: the whole web workspace in frontend/src/App.tsx and its stage components (作品, 剪辑, 代码, 声音, 交付, 任务). MCP 接口 page keeps its function. Mode: Operate.

Audience and job: one creator on a large desktop display beside a connected coding agent. Assemble agent-written clips on the timeline, judge picture and color, send per-clip feedback, configure and verify deliveries.

Confirmed answers (2026-12-09): 剪辑 is the home page; pain points are form-like web look, too many workflow concepts, invisible agent collaboration, long scrolling page; wrong results are colorful/flashy UI and breaking Resolve/Premiere habits.

## Direction contract

THESIS: The surround is an instrument, not a theme. Refuses the long scrolling web form with cards and a stage strip; one fixed NLE shell where pages swap inside a viewport-height frame.

OWN-WORLD: Every UI grey is a ColorChecker neutral-row patch (white 9.5 #F3F3F2, N8 #C8C8C8, N6.5 #A0A0A0, N5 #7A7A79, N3.5 #555555, black 2 #343434) plus one sub-chart well #1C1C1C. Hue appears only as small square chart-patch swatches (engine identity, state, playhead) next to neutral text. Flat panels, 1px seams, square corners on panel edges, compact 12px UI type, tabular mono figures.

STORY: The creator sees the picture first, knows which page they are on, sees at a glance which clips the agent is working on, and never scrolls to find the monitor.

FIRST VIEWPORT: 40px top bar (wordmark, six-patch ladder, project select, page tabs 作品/剪辑/代码/声音/交付/任务, agent queue status, engine status). Below, 剪辑 fills the rest: media pool 240px | program monitor | inspector 340px, timeline below. Primary action: save sequence in the edit toolbar.

SIGNATURE: The ladder is live: its six patches set the program monitor surround, and clips carry agent feedback state on the timeline.

FORM: neutral ladder, my rank 1 of 7 (pick card, user-chosen). seed:ee788f1c616edc90

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
