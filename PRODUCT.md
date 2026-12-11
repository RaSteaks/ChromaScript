# Product

<!-- impeccable:product-schema 1 -->

## Platform

Desktop macOS App for Apple silicon, using Tauri 2 and WKWebView. The window loads the local daemon UI. Development services can enable browser access with `--dev-browser-access`.

## Users

A single creator working on a large desktop display, in the ChromaScript macOS App beside a connected coding agent (Claude Code, Codex, or another MCP client). The agent writes and revises most clip source code; the creator selects works, assembles and trims them on a timeline, judges picture and color, sends per-clip feedback to the agent, and configures and checks deliveries. The creator can also open and edit any clip's code directly.

## Product Purpose

ChromaScript is a local, offline ACES 2.0 workstation for procedural video. Many code-generated clips (WGSL shaders, Three.js float animation, React/Remotion SDR animation, Python numpy animation) are spliced on a multi-track sequence into one finished, verified delivery. Success means the creator can go from "agent produced clips" to "verified master and video on disk" without leaving the tool, with color they can trust.

## Positioning

- One typed operation registry serves the web UI, MCP and CLI; every UI capability is equally available to an agent.
- Per-clip feedback is delivered over MCP to the connected agent, which edits only that clip's work — the timeline is the review surface for agent-written code.
- Scene-linear ACEScg float end to end: original pixel values are kept and shown separately from display-rendered previews; deliveries are verified by decoding what was actually written.

## Operating Context

- Workflow stages: choose a work → 剪辑 (sequence edit) → edit one work's code with preview → sound → configure delivery → jobs and artifacts. Stages are freely revisitable views, not a locked wizard.
- Explicit, revision-checked saves; conflicts keep the local draft (UX-CONTRACT.md).
- Long-running renders run as resumable jobs; the UI observes them.
- Conventions borrowed from Premiere Pro and DaVinci Resolve edit pages: media pool, program monitor, inspector, multi-track timeline, J/K/L transport, blade, snapping, insert/overwrite.

## Capabilities and Constraints

- The App opens the daemon on 127.0.0.1 using a one-time launch code and an HttpOnly session cookie. CLI and MCP use their bearer token. Rendering is offline. No cloud APIs, paid models, 3D, DCP or IMF without a new request (cloud audio exists only behind explicit opt-in).
- Engines: WGSL (native wgpu, ACEScg float), Three.js float HDR/SDR, React SDR, Python numpy float (trusted local code, not a sandbox).
- Rational frame rates throughout; sequence clip positions are integer frames.
- Alpha never enters OCIO color processing.
- Precision and codec support are never certified from names; verification reports record actual decoded properties.
- Design tokens are generated from DESIGN.md frontmatter by scripts/design_tokens.py.
- Interface copy is currently Chinese; the language was not confirmed as a binding constraint.

## Brand Commitments

- Dark, neutral-gray surround around the picture so the UI never biases color judgement (color-grading-suite convention). Confirmed binding, 2026-12-08.
- Original ACEScg pixel values are presented visibly separate from display-rendered previews. Confirmed binding, 2026-12-08.

## Evidence on Hand

- README.md / README.en.md describe the feature set and architecture.
- No customers, testimonials, benchmarks or press exist; do not fabricate them.

## Product Principles

1. The picture is the primary surface; chrome recedes.
2. Every action an agent can take, the creator can see and audit, and vice versa.
3. Never lose a draft; conflicts are surfaced, not silently resolved.
4. Show measured truth (decoded properties, actual luminance) rather than labels.
5. Familiar NLE conventions beat novel interaction for editing tasks.
