---
{
  "name": "ChromaScript",
  "description": "色卡中性阶 · Neutral Ladder: a Chinese local procedural-picture NLE whose chrome is the ColorChecker neutral row.",
  "version": "alpha",
  "colors": {
    "background": "#1C1C1C",
    "surface": "#343434",
    "raised": "#555555",
    "border": "#555555",
    "text": "#F3F3F2",
    "muted": "#C8C8C8",
    "success": "#469449",
    "warning": "#E0A32E",
    "danger": "#AF363C",
    "focus": "#F3F3F2",
    "scrollbar": "#7A7A79",
    "primary": "#C8C8C8",
    "pickerLight": "#F3F3F2",
    "pickerDark": "#1C1C1C",
    "previewBackground": "#343434",
    "previewChecker": "#555555",
    "clipWgsl": "#627A9D",
    "clipThree": "#505BA6",
    "clipReact": "#BB5695",
    "clipPython": "#576C43",
    "clipAudio": "#67BDAA",
    "clipWave": "#C8C8C8",
    "playhead": "#AF363C",
    "timelineTrack": "#1C1C1C",
    "neutral65": "#A0A0A0"
  },
  "typography": {
    "sans": {
      "fontFamily": "\"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif",
      "fontSize": "12px",
      "lineHeight": "1.45"
    },
    "mono": {
      "fontFamily": "\"SFMono-Regular\", Consolas, \"Liberation Mono\", monospace",
      "fontSize": "12px",
      "lineHeight": "1.6"
    }
  },
  "rounded": {
    "DEFAULT": "2px",
    "panel": "0px"
  },
  "spacing": {
    "gutter": "2px",
    "xs": "4px",
    "field": "6px",
    "sm": "8px",
    "md": "8px",
    "lg": "12px",
    "xl": "16px",
    "titlebarInset": "80px"
  },
  "layers": {
    "preview": 600
  },
  "components": {
    "button": {
      "height": "28px",
      "backgroundColor": "{colors.raised}",
      "textColor": "{colors.text}",
      "typography": "{typography.sans}",
      "rounded": "{rounded.DEFAULT}"
    },
    "primaryButton": {
      "backgroundColor": "{colors.primary}",
      "textColor": "{colors.background}"
    },
    "input": {
      "height": "28px",
      "backgroundColor": "{colors.background}",
      "textColor": "{colors.text}"
    },
    "hint": {
      "textColor": "{colors.muted}"
    },
    "separator": {
      "backgroundColor": "{colors.background}"
    },
    "success": {
      "textColor": "{colors.text}"
    },
    "warning": {
      "textColor": "{colors.text}"
    },
    "error": {
      "textColor": "{colors.text}"
    },
    "focusRing": {
      "backgroundColor": "{colors.focus}"
    },
    "scrollbarThumb": {
      "backgroundColor": "{colors.scrollbar}"
    },
    "preview": {
      "backgroundColor": "{colors.previewBackground}",
      "rounded": "{rounded.panel}"
    },
    "previewCheckerboard": {
      "backgroundColor": "{colors.previewChecker}"
    },
    "colorPickerMarker": {
      "backgroundColor": "{colors.pickerDark}",
      "textColor": "{colors.pickerLight}"
    }
  }
}
---
# Design System: ChromaScript

## Overview

**Creative North Star: "色卡中性阶 · Neutral Ladder"**

The surround is an instrument, not a theme. ChromaScript is a local Chinese procedural-picture workstation. Its macOS window has a 40px top bar that doubles as its title bar and a viewport-height frame in which six pages (作品/剪辑/代码/声音/交付/任务) swap. The picture is the only expressive surface; every piece of chrome is a grey taken from the ColorChecker neutral row, so the chrome never biases a colour judgement.

Hue is a measurement, never decoration. It appears only as small square chart-patch swatches beside neutral text: engine identity, job/feedback state and the timeline playhead. Panels are flat, separated by 2px of exposed #1C1C1C ground, with square panel edges, compact 12px type and tabular mono figures. Original ACEScg values and display-rendered previews are always labelled as different things.

**Key Characteristics:**
- Six neutral-row greys plus one sub-chart well; no tinted chrome.
- Hue only as 6–7px square patches next to a text label.
- Live six-patch monitor-surround ladder in the top bar.
- Viewport-height frame on desktop; each pane scrolls itself.
- 2px dark gaps, square panel edges, 2px control corners.
- 12px Chinese system sans for UI, tabular mono for numbers, paths, code and timecode.

## Colors

A ColorChecker neutral ladder with a handful of chart-patch hues held to swatch size.

### Primary
- **N8 Patch** (`colors.primary`): primary-button fill, links, selection highlight, timeline drop marker, range-slider accent. Primary text on it is the sub-chart well.

### Tertiary (chart-patch swatches; never fills, never text)
- **Engine patches** (`clipWgsl`, `clipThree`, `clipReact`, `clipPython`, `clipAudio`): engine identity for WGSL, Three.js, React SDR, Python and audio, shown as a 6px square before the engine name in the media pool, inspector, clip meta, work browser and delivery summaries.
- **State patches** (`success`, `warning`, `danger`): job, save and feedback state squares (queued/interrupted/pending/dirty = warning; completed/resolved/verified = success; failed/error/invalid = danger; running/claimed = white 9.5).
- **Playhead** (`colors.playhead`, chart red): timeline playhead line and its triangular cap, in/out range and ruler marks.

### Neutral
- **White 9.5** (`text`, `focus`, `pickerLight`): body text, 2px focus outline, selected-clip border, active-tab underline.
- **N8** (`muted`): secondary text, labels, hints, waveform.
- **N6.5** (`neutral65`): empty-state patch and ladder step.
- **N5** (`scrollbar`): scrollbar thumb, input hover border, clip outline, agent popover edge.
- **N3.5** (`raised`, `border`, `previewChecker`): field borders, hover/selected button fill, idle clip body, alpha checker.
- **Black 2** (`surface`, `previewBackground`): panels, toolbars, page headings, default monitor surround.
- **Sub-chart well** (`background`, `timelineTrack`, `pickerDark`): field wells, top bar, track lanes, splitter gutters.

### Named Rules
White 9.5 text on the well, panel and raised control measures 15.35:1, 11.21:1 and 6.71:1. N8 text on the well and panel measures 10.19:1 and 7.44:1. Raised controls use white 9.5 text.

**The Neutral Row Rule.** Every chrome grey is one of the six neutral-row patches or the sub-chart well. A new surface reuses an existing token; it never mixes a new grey or tints a neutral.

**The Patch Rule.** Hue appears only as a small square patch (6–7px, square corners) beside a text label that carries the meaning. State is never a coloured side bar, coloured text, a tinted background or a pill.

**The Surround Rule.** The six ladder patches change only `--monitor-surround` (program monitor, code previews, motion surfaces). Controls, captions and measurements keep fixed contrasting grounds.

## Typography

**Body Font:** `typography.sans` (PingFang SC, Microsoft YaHei, system-ui), local only.
**Mono Font:** `typography.mono` (SFMono-Regular, Consolas, Liberation Mono), with tabular figures everywhere.

**Character:** A dense instrument voice. Chinese system sans for labels, mono for every number a creator compares (timecode, frame counts, dimensions, rates, revisions, paths, code).

### Hierarchy
- **Wordmark** (650, 15px, -0.045em): "ChromaScript" in the top bar only.
- **Title** (600, 12–13px): page, panel and modal headings (节目监视器, 片段, 整片交付).
- **Body / control** (400, 12px, 1.45): root size; buttons, fields, notices.
- **Label** (11px, N8): field labels, top-bar status, agent trigger, table headers (500).
- **Micro** (10px): clip meta and timeline corner; compact labels use 11px.

### Named Rules
**The Visible Units Rule.** Technical values keep their units and identifiers ("1920 × 1080 · 30/1 fps", "sRGB 显示预览 · ACES 2.0") in mono or beside the figure. Never round away rational rates.

## Layout

**Shell.** Desktop (≥901px) is a `100dvh` column with `overflow: hidden`: the 40px top bar (wordmark, monitor ladder, project select with folder action, page tabs, save-state chip, Agent queue trigger, engine status, MCP 接口), a page frame with fixed bottom-right notifications. The document never scrolls; each pane scrolls inside itself. 剪辑 opens by default; Shift+1…6 switch pages.

**Desktop window.** The top bar reserves `spacing.titlebarInset` (80px) for the traffic lights at (14, 14). Full screen restores its normal padding. Dragging the bar, wordmark, save state or engine state moves the window. Double-clicking these regions zooms it. Interactive controls keep their pointer actions. At ≤1180px the wordmark becomes screen-reader-only. At ≤1080px a clean save state becomes screen-reader-only and reconnect uses a 28px icon. Dirty state stays visible. The macOS window has a 960px minimum width.

**剪辑 (NLE).** Toolbar with 28px controls grouped by seams (save and revision, history, edit tools, zoom and fit, raster and rate, then 交付整片) above a three-column upper area: media pool (240px) | program monitor | clip inspector (340px), divided by 2px dark gaps with 6px splitter targets that persist locally. A matching horizontal splitter sits above the timeline, capped at `min(300px, 42vh)`. 56px video lanes carry visible, zoom-sampled sRGB filmstrips and an opaque label bar. Narrow clips retain the neutral body. Audio lanes keep their waveform; the footer opens 快捷键 help. The inspector scrolls clip properties, time and feedback history above the pinned composer.

**交付.** Two panes: a target rail (`clamp(174px, 16vw, 240px)`; 整片序列 plus single works) and the selected delivery form. Desktop delivery fields use a label column (`minmax(62px, 8em)`) beside an 18rem control; the review footer stays in flow below the scrolling settings. Animation export keeps its two-column format | destination-and-budget layout.

**代码 / 任务 / 声音.** Each page starts with the shared 36px heading row. The title and context sit on the left, with save or pagination on the right. Below it, editor/preview and job list/detail sit side by side with 2px of exposed frame ground.

**Responsive.** 901–1180px tightens top-bar padding and ladder width; 901–1200px collapses jobs and delivery forms to fewer columns. At ≤900px the frame releases: the top bar wraps, page tabs move to a full-width row, panels stack in document flow, splitters hide, the pool caps at 360px and the inspector flows at its full content height. ≤560px compacts the transport and stacks two-column forms.

**Spacing.** Panel padding is 8px. Field groups use 6–8px, sections use 12–16px, and headings occupy 36px.

## Elevation & Depth

Flat by default. Depth is tonal: sub-chart well below black 2 panels below N3.5 hover/selected fills, separated by 2px of exposed #1C1C1C ground. One shadow exists: native modal dialogs (`box-shadow: 0 20px 80px #0006`) over an 80% sub-chart backdrop. The expanded preview uses the `layers.preview` stacking layer, not a shadow. The ladder's selected patch uses a 2px inset seam plus a white 9.5 bar, a selection mark rather than elevation.

**Panel separation.** Square #343434 panels sit on #1C1C1C ground. Splitters use the dark gap with an expanded pointer target. Lists, code and timeline lanes are recessed.

## Shapes

Panels, page tabs, monitors, dialogs and swatches have square corners (`rounded.panel`). Buttons and fields use 2px (`rounded.DEFAULT`); timeline clips and keycaps use 2px. Swatches are square patches, including the connection indicator. The only circle is the colour-picker plane marker.

## Components

### Buttons
- **Shape:** 2px corners, 28px minimum height, 12px text, 6px icon gap; 14px icons in 28px tool buttons. Repeated tools use accessible icon buttons; consequential actions pair an icon with their verb.
- **Default:** N3.5 for controls and transparent for toolbar tools; hover fills N3.5 with an N3.5 border and promotes muted text to white 9.5; active fills N3.5.
- **Primary:** N8 fill, sub-chart text, white 9.5 border, weight 650; hover fills white 9.5.
- **Selected / active tool:** white 9.5 outline and a 1px inner sub-chart gap.
- Buttons keep their dimensions while pending; disabled text uses N8 on black 2.

### Chips
- **Engine and state chips:** inline text preceded by a 6px square `--patch`; 2px corners and square patch markers. Timeline clips show engine chip, feedback state chip (等待/处理中/已修改/未采纳, "· 已送达") and "新修订".
- **Save chip:** "无未保存修改" / dirty state after a 1px seam in the top bar; dirty uses the warning patch.

### Inputs / Fields
- **Style:** sub-chart well, 1px N3.5 border, 2px corners, 28px height; hover border N5. Native selects keep OS popups and draw a two-gradient chevron.
- **Focus:** 2px white 9.5 outline, inset (-2px).
- **Invalid:** danger patch before the label; hint text below.

### Navigation
- **Page tabs:** full-height, square, N8 text; current page uses `aria-current`, white 9.5 text, black 2 fill and a 2px white 9.5 underline. Narrow views make them one equal-width row.

### Monitor Ladder (signature)
Six 24px radio targets (白 9.5, N8, N6.5, N5, N3.5, 黑 2) labelled "监视器背景", each painting a 12×14px patch inside sub-chart borders. The choice persists in localStorage and drives `--monitor-surround` around the program monitor, code previews and motion surfaces (4px surround border). Default is 黑 2.

### Agent Feedback Queue (signature)
The top-bar trigger reads "Agent · N 等待 · N 处理中" (or 读取失败 / —). It opens a native popover "项目反馈" (black 2, N5 edge, ≤360px, ≤60dvh, scrolls) grouping all claimed and pending requests above the latest 20 completed requests. Each row shows the clip and engine patch, state, relative update time, message excerpt and agent note. Selecting a row seeks to its attached frame. The footer opens MCP setup. The inspector's "反馈给 Agent" form sends per-clip feedback with an optional current frame.

### Program Monitor and Labelling
Heading row "节目监视器" with mono raster/rate and the shared "大屏查看" control. Expanding retains the sequence transport and current picture across cuts; engine previews use the full available picture area. The picture is contained in the surround; the caption names the engine and the display transform ("sRGB 显示预览 · ACES 2.0", "SDR 网页截图 · sRGB") and provides a labelled information control explaining where original values live ("原始 ACEScg 数值保存在浮点 EXR 母版" or the 代码 page). The source-frame number shares the caption, and the speaker fader sits in the transport row. The monitor shows the top enabled clip; offline rendering owns linear compositing. Gaps show a neutral "viewer-gap" label.

### Timeline
Sub-chart lanes; clips are N3.5 bodies with an N5 outline and 2px corners. The selected clip has a 1px white 9.5 outline separated from the picture by a 1px dark inner gap; audio clips start with the audio patch. The chart-red playhead is a 1px line with a triangular cap; the drop marker is a 2px N8 line.

### Notices
Global messages stack at the bottom-right of the viewport. Status toasts disappear after four seconds of unpaused time. Hover or keyboard focus pauses the timer. Errors have a close button and stay visible until dismissed or resolved. Field validation stays with its control. The top bar owns the connection patch and reconnect action.

### Service strip (desktop)
A local service outage adds a 32px black 2 row between the top bar and the page. A 6px patch indicates restart or recovery (warning) and failure (danger). A bold title and muted sentence explain the state and draft retention. The strip offers retry, logs and quit where applicable. A native disclosure exposes the verbatim error and log path. Progress is polite, failure assertive, and focus stays in the editor.

### Launch screen (desktop)
The bundled `dist-shell/shell.html` uses a 40px empty drag region. At 28vh, the wordmark sits above a square black 2 panel up to 520px wide. The panel shows the phase, workspace and port. After ten seconds a log action appears. Failure focuses the title and offers retry, logs and quit. Incompatible and headless services offer explicit replacement. An editor that fails to mount returns to the launch screen with a retry action.

### Drop overlay (desktop)
Finder files cover the page below the top bar with an 80% sub-chart backdrop. A 2px white inset outline signals acceptance and a 1px N5 outline signals rejection. A centred black 2 panel names the files and destination or explains rejection. The overlay is hidden from assistive technology. Menu and button equivalents are available and toasts announce the outcome.

### glTF import dialog
On the code page, a shared Modal accepts a local glTF or GLB for a Linear Rec.709 Three.js or React SDR work. The editable mono path has a native file picker in the App. The asset-name field accepts `[A-Za-z0-9_-]{1,80}` and identifies replacements. Dependency limits sit beside the path. A successful import saves a revision. A conflict preserves both fields.

### Retained component rules
- **PreviewPanel** (components.tsx) owns the shared expanded viewer: "大屏查看" expands the same mounted media and controls to the viewport on `layers.preview`; "退出大屏" and Escape restore the inline layout and return focus. It provides focus containment, inert siblings and scroll locking without reparenting iframes or audio. The picture is contained without cropping; transport rows keep intrinsic height (one desktop row ≤48px, two narrow rows), and optional guidance lives in a collapsed "预览说明".
- **PreviewTimeline** shares play/pause, first/previous/next-frame and a native integer-frame slider; each adapter keeps its exact rational rate. No playback starts without Play, and hidden views stop.
- **ProjectAudio** owns the shared "项目音频" dialog (Button/Field/Modal/Notice, native audio without autoplay; two columns collapse below 560px). **PreviewAudio** gives a native 0–100% volume slider with a fixed-width percentage. **SpeechGenerator** adds provider/voice controls inside it with the billable-confirmation Modal; generated assets are labelled "AI 生成配音".
- **projects.ts** reads every API page before replacing a project list; a later-page failure keeps the previous complete list.
- **WorkspaceLibrary** lives on 作品 (work browser table, first-frame thumbnail and outlined current row) and as a compact label-beside-select picker in the 代码 heading. The table sorts the complete work inventory by name or update time. Focused rows open with Enter, and the actions cell opens code or duplicates a work. Source and canvas disclosures beside the preview remember their state locally.
- **CodeEditor** uses locally bundled CodeMirror for every source; WGSL gets no JavaScript grammar.
- **ColorField** opens an OKLCH plane with hatched out-of-sRGB areas; `colorPickerMarker` is a ring of pickerLight with a pickerDark outline. The palette is the one expressive colour control.
- **ColorWorkflow** is a collapsed read-only disclosure: generation is linear ACEScg/AP1, and the browser always shows the ACES 2.0 sRGB view, independent of delivery choices.
- **DeliveryEditor / DeliveryDestination / ExportFolders / MotionStorageEstimate / MotionOutputReview** reuse Field, native selects, Button and Notice. Unavailable gamut/gamma/codec combinations stay visible but disabled with a reason, and only verified tag combinations are offered. Paths are mono and editable. Estimates never present a compressed size as known.
- **JobElapsed** shows "用时 HH:MM:SS" in mono muted text (a dash while queued) as `role=timer` with `aria-live=off`.
- **Shortcuts and motion.** The timeline footer and the global ? key open keyboard help generated from commandKeys.ts. The macOS menu delivers ⌘S, ⌘Z, ⇧⌘Z, ⌘K, ⌘=, ⌘− and ⌘1…6. Both ⌘1…6 and Shift+1…6 appear in App help. Icon buttons show labelled hover/focus tooltips. Hover, press, popover, toast and new-revision feedback use 140ms ease-out. Reduced-motion mode removes these transitions.
- **Disclosures** use a 6px border-drawn chevron, never emoji or glyph arrows.

## Do's and Don'ts

### Do:
- **Do** take every grey from the neutral-row tokens and regenerate/check `tokens.css` with `scripts/design_tokens.py` whenever the frontmatter changes.
- **Do** mark engine, state and playhead with a square patch beside text.
- **Do** keep desktop pages inside the viewport frame with per-pane scrolling, and let ≤900px stack in document flow.
- **Do** label display-rendered previews by their transform and say where original ACEScg values live.
- **Do** show actual measured values and verified format combinations; keep unavailable options visible with a reason.
- **Do** keep visible 2px focus outlines, native selects and reduced-motion support.
- **Do** scope title-bar rules to `html[data-desktop="macos"]` and place drag attributes only on noninteractive chrome.

### Don't:
- **Don't** introduce a hue accent, tinted panel, gradient or coloured text in chrome; hue belongs to the picture and the patches.
- **Don't** add cards, pill badges, stage strips or long scrolling form pages on desktop.
- **Don't** round panel edges or put shadows on anything but native modal dialogs.
- **Don't** let the monitor ladder recolour controls, captions or measurements.
- **Don't** present a display preview as original ACEScg data, or certify precision/codec support from names alone.
- **Don't** tint, dim or blur the workstation when its window loses focus.
