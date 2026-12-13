<div align="center">

# ChromaScript

**用代码创作画面，在本机完成预览、色彩管理与交付。**

ACES 2.0 程序化视频工作台 · 桌面 App / MCP / CLI 共用本机服务 · 全程本地渲染

![平台](https://img.shields.io/badge/平台-macOS-000000?logo=apple&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-22.12+-5FA04E?logo=nodedotjs&logoColor=white)
![色彩](https://img.shields.io/badge/色彩-ACES_2.0_·_OCIO-8A2BE2)
![许可证](https://img.shields.io/badge/许可证-AGPL--3.0-blue)

[English](README.en.md) · **简体中文**

[特性](#特性) ·
[桌面 App](#桌面-app) ·
[快速开始](#快速开始) ·
[创作方式](#创作方式) ·
[色彩管线](#色彩管线) ·
[交付](#交付) ·
[音频](#音频) ·
[MCP 与 CLI](#mcp-与-cli) ·
[开发](#开发) ·
[常见问题](#常见问题)

</div>

---

## 特性

| | |
| --- | --- |
| 🧪 **三种创作引擎** | WGSL 着色器、Three.js 浮点动画、React / Remotion SDR 动画，共用项目、修订与交付流程 |
| 🎨 **线性 ACEScg 工作流** | 母版不烘焙显示变换，Alpha 不参与色彩转换 |
| 🖥️ **实时预览** | WGSL 实时预览、逐帧时间线、大屏查看；兼容设备上可预览 HDR |
| 📦 **可验证的交付** | EXR、ProRes、HEVC、H.264；导出后回读实际码流并生成验证报告 |
| 🔁 **可恢复的任务** | 任务冻结源码、色彩与环境，中断后校验指纹再恢复 |
| 🔊 **项目音频** | 导入、本地合成、SoundFont 配乐、可选云端配音与配乐，随交付混音 |
| 🤖 **模型可调用** | 每项能力都有等效的 MCP 工具与 CLI 命令，共用一个操作注册表 |

渲染全部在本机离线完成。云端音频仅在你主动调用并配置密钥后才会发出请求。

## 架构

```mermaid
flowchart LR
    APP["Tauri 2 桌面端<br/>服务管理 · 任务订阅"] --> UI
    APP --> API
    UI["编辑器 WebView<br/>React · CodeMirror"] --> API
    MCP["MCP 客户端"] --> API
    CLI["命令行<br/>chromascript"] --> API
    API["共享操作注册表"] --> SVC["本地服务<br/>调度 · SQLite 修订"]
    SVC --> GPU["WGSL 渲染<br/>wgpu"]
    SVC --> MOT["动画渲染<br/>Chrome / Chromium"]
    GPU --> OCIO["OpenColorIO<br/>ACES 2.0"]
    MOT --> OCIO
    OCIO --> ENC["FFmpeg 编码<br/>EXR · 视频"]
    ENC --> OUT[("导出目录<br/>成果 · 验证报告")]
```

桌面端在后台订阅任务变化，按需读取摘要。编辑器启动时只读取常用能力，打开 MCP 面板时获取操作目录，进入动画交付页时查询编码器。时间线和作品同步支持条件读取，保存仍使用修订号检测冲突。

详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、[DESIGN.md](DESIGN.md) 与 [UX-CONTRACT.md](UX-CONTRACT.md)。

## 桌面 App

在 Apple 芯片的 Mac 上打开 `ChromaScript.app` 即可使用工作台。App 内置 Python、Node、渲染用的 headless Chrome、FFmpeg 和 ffprobe。默认工作区是 `~/Library/Application Support/ChromaScript/workspace`。通过「文件 → 打开工作区」可以原地使用已有目录。

App 会识别已有工作区，在普通文件夹内创建工作区前会请求确认。如果目录中已有其他应用的 `server.json` 或 `state.sqlite3` 等同名文件，请选择其他目录。缺少编辑器网页的服务仍可供 CLI 和 MCP 使用，也可在启动页选择切换到内置服务。

时间线拖动时，播放头跟随指针。WGSL 预览可自动缩小显示副本，松手后恢复标准预览并显示目标源帧。Python 动画保留传给脚本的画布尺寸。遇到持续卡顿，支持的交付任务可在帧间短暂让出资源。正式交付的分辨率、采样、帧率和色彩设置保持不变。

桌面端与 Dock 共享任务事件，断线后重新核对状态。服务重连时会重新选择桌面通知或本机事件流。代码编辑器载入失败时可继续编辑纯文本并原地重试。

`list_job_summaries` 按工作库和任务 ID 顺序读取任务摘要。首次省略 `cursor`，后续原样传回 `next_cursor`，直到返回 `null`。可设 `active_only=true` 只读取排队或运行中的任务。旧服务仍可使用原有查询方式。`list_jobs` 可选 `summary`、`active_only` 和 `job_ids`，默认仍返回完整任务。`render_live_preview` 可选 `quality`（`standard`、`reduced`、`draft`）。`report_preview_activity` 的 `busy` 提示一秒后自动失效。

升级渲染运行时前请让在途交付完成，或保留匹配的旧版应用。重新打包时，上一份同名应用和磁盘映像保留在 `build/previous/`。

在源码仓库根目录运行 `scripts/build-app.sh` 构建 macOS arm64 版本，产物位于 `build/ChromaScript.app` 和同目录的 DMG。将 App 放到预期的安装位置后，可在「帮助 → 安装命令行工具」创建 `~/.local/bin/chromascript`。将 `~/.local/bin` 加入 PATH 后，运行 `chromascript call check_environment` 可查看实际工具路径及其来源。

「帮助 → 拷贝 MCP 配置」会复制适用于当前安装位置的配置。已安装 CLI 时，配置如下。将示例中的用户名换成本机用户名。

```json
{
  "mcpServers": {
    "chromascript": {
      "command": "/Users/your-name/.local/bin/chromascript",
      "args": ["mcp"]
    }
  }
}
```

CLI 和 MCP 会按工作区连接或启动后台服务，App 窗口可以关闭。界面会话由 App 的一次性启动链接建立，直接访问本地网址会显示打开 App 的提示。

## 快速开始

### 从源码运行的环境要求

| 依赖 | 要求 |
| --- | --- |
| 系统 | macOS |
| Python | 3.12 |
| Node.js | 22.12+ |
| FFmpeg | `ffmpeg`、`ffprobe` 在 PATH 中，含 `libx264`、`libx265`、`prores_ks`、`dnxhd` 编码器与 `zscale` 滤镜 |
| 浏览器 | 动画导出需要 Chrome 或 Chromium，自定义路径用 `CHROMASCRIPT_CHROME` |
| 可选 | FluidSynth，用于 `create_music` |

### 安装与启动

```sh
cd /absolute/path/ChromaScript   # 替换为本机仓库路径

./install.sh   # 首次安装或更新后运行：创建 .venv、装依赖、构建网页
./start.sh --dev-browser-access  # 显式允许开发浏览器打开本地界面
```

打开 [http://127.0.0.1:8765](http://127.0.0.1:8765)，创建项目并新建空白场景。`Ctrl+C` 停止服务。

`./start.sh` 接受 `--workspace <路径>` 和 `--port <端口>`（默认 8765）。省略工作区时，CLI 依次读取 `CHROMASCRIPT_WORKSPACE`、桌面配置中的工作区和源码仓库的 `workspace/`。安装版使用桌面默认工作区作为最后的回退。桌面配置位于 `~/Library/Application Support/ChromaScript/config.json`，可用 `CHROMASCRIPT_CONFIG` 指定其他绝对路径。

## 创作方式

| 引擎 | 适合内容 | 输出路径 |
| --- | --- | --- |
| **WGSL** | 程序图形、色彩实验、参数化动画 | 线性 ACEScg → 图像序列 / 视频 |
| **Three.js 浮点**<br/>`three-float-v1` | HDR 图形、光效、多章节动画 | RGBA32F → ACEScg EXR / 视频 |
| **React SDR**<br/>`remotion-sdr-v1` | 文字、DOM、SVG、ThreeCanvas | sRGB 截图 → SDR 视频 |

```mermaid
flowchart LR
    A["① 作品"] --> B["② 编辑与预览"] --> C["③ 交付设置"] --> D["④ 任务与成果"]
```

- **WGSL**：`shade(ctx)` 返回非预乘的线性 ACEScg RGBA，RGB 可为负或大于 1，Alpha 取 0–1。
- **Three.js 浮点**：外部包仅允许 `three`，本地资源通过 `chromascript:assets` 读取；默认导出同步或异步的 `createScene({width, height, frames, fps, frameRate})`，返回 `{scene, camera, update}`。通过 `source_color_space` 选择创作空间（`Linear Rec.709 (sRGB)`、`Linear Rec.2020`、`ACEScg`、`ACES2065-1`，新建默认线性 BT.2020）。单场景可用 `files` 拆成多个分章文件，见[多文件示例](examples/motion-chapters/README.md)。
- **React SDR**：允许 React、Remotion、ThreeCanvas 与 Three.js 导入。SDR 不提供浮点母版。

**本地 glTF / GLB 模型**：HTTP、MCP、CLI 共用 `import_motion_gltf(scene_id, expected_revision_id, name, path)`。导入会把模型及目录内的缓冲区、贴图内嵌到新修订的 `assets`，原文件移动后仍可预览和渲染。源码通过 `chromascript:assets` 的 `getGLTF`（SDR）或 `await loadGLTF`（浮点工厂）读取；模型与任务快照、历史修订和交付一起保留。支持 React SDR 和线性 Rec.709 浮点源码；目前不支持 Draco、Meshopt 或 KTX2/Basis 压缩资源。每个源码图最多 16 个资源，含保留图层的内嵌 JSON 合计不超过 64 MiB。操作示例及颜色、动画约束见[本地模型说明](examples/motion-assets/README.md)。

[examples/](examples/README.md) 提供六个场景示例（曝光阶梯、广色域渐变、几何与透明度、螺旋粒子、程序纹理、动态图表）和各类调用参数样例。

## 色彩管线

以下管线适用于 **WGSL 与 Three.js 浮点引擎**：画面在线性浮点里生成与合成，WGSL 直接使用 ACEScg，Three 使用所选创作空间，再转入 ACEScg。预览和显示交付各自应用一次 ACES 输出变换；EXR 母版不烘焙显示效果，同一份场景数据可输出 SDR、HDR 或调色中间片。

React SDR 使用独立的 8-bit sRGB 截图路径，仅在线性 sRGB 显示光中合成与缩采样，不应用 ACES 场景输出变换，也不产生浮点母版。

```mermaid
flowchart LR
    IN["① 输入<br/>WGSL · Three RGB<br/>Hex / CSS · 颜色参数"] --> W["② 工作空间<br/>线性 · float32"]
    W --> S["③ 采样与合成<br/>线性预乘空间内平均"]
    S --> C["转换为线性 ACEScg<br/>仅色彩空间转换"]
    C --> M["④ 母版<br/>ACEScg EXR"]
    C --> O["⑤ ACES 呈现变换<br/>SDR 100 / HDR 1000 nits"]
    O --> E["⑥ 显示编码<br/>目标色域 · 传递函数"]
    E --> V["⑦ 视频封装<br/>YCbCr · 色彩标签"]
    V --> R(["⑧ 回读验证"])
```

| 阶段 | 说明 |
| --- | --- |
| **输入** | WGSL 返回值按线性 ACEScg 解释；Three 数值 RGB 按所选创作空间（`source_color_space`）解释；Hex / CSS 颜色按 sRGB 解释并转入；WGSL 颜色参数按声明的 `color_space` 转为线性 ACEScg。
| **工作空间** | 线性 float32，保留负值与大于 1 的高光：WGSL 为 ACEScg，Three 动画为所选创作空间（默认线性 BT.2020）。Alpha 不进入 OCIO |
| **采样与合成** | 在线性预乘 RGB / Alpha 中平均后解除预乘。WGSL 默认 4 次采样，Three 动画默认 2×2 空间采样 |
| **母版** | 浮点读取 → OCIO 转为 ACEScg（Alpha 不参与）→ EXR，不烘焙显示效果 |
| **ACES 呈现变换** | 按目标峰值亮度和限制色域进行 tone mapping 与色域处理；视频不带 Alpha 时，先在线性光中合成到黑底 |
| **显示编码** | 按目标色域与传递函数编码。在相同 SDR 呈现视图下切换纯 Gamma 2.2/2.4/2.6，仅改变显示编码；切换 SDR/HDR 则会改变呈现视图 |
| **视频封装** | CPU 参考路径中，SDR/PQ 先裁剪至 0–1 并量化为 16-bit RGB，HLG Limited YCbCr 保留 float32 RGB 至矩阵与范围转换；GPU 视频路径在浮点处理后直接量化、打包 YCbCr。编码时写入对应色彩标签 |
| **回读验证** | 回读实际 primaries、transfer、matrix、range 并严格解码；ACEScct 中间片另校验显式声明。验证不符时明确失败 |

图中的⑤ ACES 呈现变换与⑥显示编码共同组成完整的 **ACES Output Transform**，不会重复应用显示编码。sRGB、PQ、HLG 均不是单一的幂指数。

HLG Limited YCbCr 路径保留实际码值范围允许的超白；超出该范围，或 Full/RGB 整数输出无法表示的 HLG 值，会明确拒绝。选择 Limited 本身不保证所有编码路径都保留超白。

### 色彩配置与输出空间

以 OpenColorIO 内置的 CG 配置 `cg-config-v4.0.0_aces-v2.0_ocio-v2.5` 为基础，增加 HLG 和部分纯 Gamma 显示编码。基础配置没有 HLG 显示，由 OCIO 官方内置变换 `DISPLAY - CIE-XYZ-D65_to_REC.2100-HLG-1000nit` 补齐。`list_color_spaces`、`list_output_transforms` 返回扩展后的配置校验和、可用空间与输出视图，`convert_colors` 支持一次换算 1–4096 个 RGB 样本。

| 输出 | 色域 / 传递函数 | ACES 呈现视图 |
| --- | --- | --- |
| `sRGB` | Rec.709 / sRGB | SDR 100 nits，Rec.709 限制色域 |
| `Rec.709` | Rec.709 / BT.1886（理想黑位下 Gamma 2.4） | SDR 100 nits，Rec.709 限制色域 |
| `Display-P3` | P3-D65 / sRGB | SDR 100 nits，P3-D65 限制色域 |
| `PQ` | Rec.2020 / ST 2084 | HDR 1000 nits，Rec.2020 限制色域 |
| `P3-PQ` | P3-D65 / ST 2084 | HDR 1000 nits，P3-D65 限制色域 |
| `HLG` | Rec.2020 / ARIB STD-B67 | 与 PQ 共用 HDR 1000 nits、Rec.2020 限制色域的呈现 |
| `ACEScg` · `ACES2065-1` · `ACEScct` | AP1 线性 · AP0 线性 · AP1 对数 | 纯色彩空间转换，不做显示渲染 |

HLG 实现先取得 PQ 视图结果，再经显示参考空间 CIE XYZ D65 转为 HLG 显示编码，不会再次 tone map。100/1000 nits 是当前呈现视图的目标峰值，不是传递函数名称固有的亮度上限。

上表列出主要像素变换，不代表所有封装都支持对应交付。常规视频交付要求精确的标准色域与传递函数标签，纯 Gamma 2.4/2.6 视频组合因此禁用，不以备注或错误标签替代。

**ACEScct ProRes 4444 调色中间片是显式声明的例外**：标准色域与传递函数标签均为未指定（MOV `colr=2/2/1`，其中 BT.709 仅表示 YCbCr 打包矩阵），AP1/D60、ACEScct 和数据范围由 MOV 声明与 `color-encoding.json` 记录。导入 Resolve 时须手动指定 ACEScct 和 Video 数据范围；声明验证不等于自动识别或应用内导入认证。可用组合以交付面板、`get_delivery_options` 或动画专用的 `get_motion_delivery_options` 为准。

> [!IMPORTANT]
> - **标签不等于转换。** 把 Rec.709 画面标成 P3 不会产生更宽的色域；只改 `source_color_space` 会重新解释数值，保色请用 `upgrade_motion_scene`。
> - **预览不代替监看。** WGSL 网页预览固定使用 ACES 2.0 sRGB SDR 变换，不随交付设置改变，也不能推定真实亮度或完整色域。

## 交付

每次提交冻结源码、音轨、色彩配置与有理数帧率，导出后回读实际 codec、位深、采样与色彩标签。

| 能力 | 说明 |
| --- | --- |
| **EXR 母版** | ACEScg 16 / 32-bit，ZIP 压缩 |
| **视频** | HEVC Main10、H.264、Apple ProRes 422 HQ、ProRes 4444 ACEScct 12-bit 中间片 |
| **仅视频** | 逐帧直接送入编码器，不写 EXR |
| **硬件编码** | 提交时实测 VideoToolbox，自动模式失败则冻结为软件方案；ProRes 422 HQ 可显式选择软件（prores_ks）或本机 ProRes 硬件引擎，导出页面提前检测，不自动回退 |
| **并行渲染** | 浮点动画可选 1 / 2 / 4 路并发（`output.render_workers`） |
| **磁盘预估** | `estimate_motion_render` 估算成品体积与峰值占用 |
| **导出目录** | 任意可写目录或外部硬盘，已有文件不覆盖 |

完整字段与限制见内置文档 `get_documentation(topic="motion")` 与 `topic="motion-color"`。导入 DaVinci Resolve 的设置见 [docs/RESOLVE_IMPORT.md](docs/RESOLVE_IMPORT.md)。

## 音频

「声音」阶段包含方向试听、时间线与音频素材。交付按冻结的音轨修订混音，并附精确时长的 `audio.wav`。素材统一存为 48 kHz 双声道 32-bit PCM WAV。

| 来源 | 操作 | 说明 |
| --- | --- | --- |
| 导入 | `import_audio` | 本地绝对路径或 Base64，最多 128 MiB |
| 本地合成 | `create_audio` | 正弦、三角、噪声与定时事件 |
| SoundFont 配乐 | `inspect_soundfont` · `create_music` | 本地 SF2 + FluidSynth，最多 15 声部 |
| 云端配音 | `generate_speech` | OpenRouter Gemini TTS／OpenAI Realtime，**可能付费** |
| 云端配乐 | `generate_music` | OpenRouter Lyria，可附参考图，**可能付费** |
| 云端分析 | `analyze_media` | Gemini 文本／音频分析，**可能付费** |
| 本地听审 | `review_audio` | 连接本机 llama.cpp 兼容服务 |

编排音轨用 `get_project_audio` → `set_project_audio(expected_revision_id, timeline)`；制作规范由 `get_audio_guidelines(project_id)` 返回。

### 云端音频配置

云端功能默认关闭。复制 `.env.example` 为 `.env`，填入密钥：

```sh
cp .env.example .env && chmod 600 .env
```

```dotenv
OPENROUTER_API_KEY=你的OpenRouter密钥
OPENROUTER_TTS_MODEL=google/gemini-3.8-flash-tts
OPENROUTER_TTS_VOICE=Kore
OPENROUTER_MUSIC_MODEL=google/lyria-3-pro-preview
OPENROUTER_ANALYSIS_MODEL=google/gemini-3.8-flash
OPENROUTER_REQUIRE_ZDR=true
# 可选：直接使用 OpenAI 配音
OPENAI_API_KEY=你的OpenAI密钥
OPENAI_TTS_MODEL=gpt-realtime-2.1-mini
OPENAI_TTS_VOICE=marin
```

- 读取优先级：服务进程环境变量 > `<workspace>/.env` > `<workspace 父目录>/.env`。
- OpenRouter 请求默认要求零数据留存（ZDR）且拒绝数据收集；无合规提供商则失败，不自动降级。OpenAI 的留存由账户数据控制设置决定，本应用不验证账户是否启用 ZDR。
- 每次调用需要 `idempotency_key`，同键重试返回已有结果，不重复付费。
- 选择 OpenAI 时，台词与演绎要求直接发送至 OpenAI；其他云端功能使用 OpenRouter 及其提供商。密钥不要发给 Agent、填写到网页或提交 Git。
- 原始制作记录保存在 `speech-sources/`、`music-sources/`、`analysis-sources/`，未加密。

在网页“声音 → 音频素材 → 云端配音”选择供应商，填写台词、演绎要求和音色，确认可能付费后生成。生成素材可试听，再手动添加、保存音轨。供应商切换保留草稿；“检查本次结果”只读取已有记录，不会重新生成。

MCP／CLI／HTTP 共用 `get_speech_config(provider="openai")`、`generate_speech(request={provider:"openai",text:"需要朗读的原文",…},…)` 和只读的 `get_speech_request(project_id,idempotency_key)`。省略 provider 仍使用 OpenRouter。OpenAI 支持 `gpt-realtime-2.1-mini`（默认）和 `gpt-realtime-2.1`、10 种内置音色与 PCM 输出；默认音色 `marin`，也可选 `cedar` 等。保留的源音频为已确认的 24 kHz 单声道 16-bit PCM，素材导入后的 48 kHz 双声道 32-bit PCM 是重采样存储，不代表模型精度。实时模型的原文朗读仍需试听核对，不提供逐字校对、精确对齐或实时通话认证。

## MCP 与 CLI

### 接入 MCP 客户端

先完成 `./install.sh`，然后在仓库根目录执行（路径取自当前目录，无需手动替换）。

**Claude Code**

```sh
claude mcp add chromascript -- "$PWD/.venv/bin/chromascript" --workspace "$PWD/workspace" mcp
```

加 `-s user` 可对所有项目生效；默认只对当前项目生效。需要剪辑反馈推送时，在服务命令的 `mcp` 后加 `--claude-channel`，并在 Claude Code 中启用该通道。详见[序列反馈配置](docs/sequence-editor.md#delivering-feedback-to-agents)。

**Codex**

```sh
codex mcp add chromascript -- "$PWD/.venv/bin/chromascript" --workspace "$PWD/workspace" mcp
```

**让 Agent 代劳**：把下面这段话发给 Claude Code 或 Codex。

> 请在 ChromaScript 仓库根目录运行 `./install.sh`（如已安装可跳过），然后把本仓库注册为名为 chromascript 的 MCP 服务：命令是 `.venv/bin/chromascript` 的绝对路径，参数为 `--workspace <仓库绝对路径>/workspace mcp`。添加后列出已配置的 MCP 服务确认它出现，并提醒我重启客户端。

**其他客户端**：在配置中加入以下内容，替换两处占位路径。

```json
{
  "mcpServers": {
    "chromascript": {
      "command": "/absolute/path/ChromaScript/.venv/bin/chromascript",
      "args": ["--workspace", "/absolute/path/ChromaScript/workspace", "mcp"]
    }
  }
}
```

MCP 自动启动的服务仅接受桌面会话和已认证的本地客户端。当前工作区与桌面配置匹配时使用已保存的端口，其余工作区默认使用 8765。原生 MCP 工具的参数包装为 `{"request": {...}}`，HTTP / CLI 参数保持扁平。升级代码后需重启服务并重新连接 MCP。

服务运行时，可用 `get_documentation(topic=...)` 或 MCP 资源 `chromascript://docs/<主题>` 读取调用约定，主题有 `scene`、`workflow`、`motion`、`motion-color`、`subtitles`、`audio`、`auditions`。

字幕支持中文、英文和中英双语，始终以独立 UTF-8 SRT 交付，禁止烧录进视频或 EXR 母版。

先调用 `get_project_subtitles(project_id)` 获取当前版本，再用 `set_project_subtitles(project_id, expected_revision_id, subtitles)` 保存。`subtitles.tracks` 是完整的选中轨道列表，每种语言模式（`zh` / `en` / `zh-en`）最多一条；每条包含原始有理帧率 `fps`、总帧数 `frames`、字幕 `cues`（`start_frame` 含起点、`end_frame` 不含终点、`zh` / `en` 文本）。传入空列表可停用后续交付的字幕，历史版本保留。

字幕主档保存在 `workspace/项目/<项目目录>/字幕/<版本>/`，包含 SRT 和源码 JSON；接口返回实际绝对路径。旧布局使用 `workspace/subtitles/<项目ID>/`，迁移项目目录时会一并搬移。请使用接口修改，手动改动 SRT 后新导出会拒绝使用不一致的文件。

提交视频交付时自动固定选中的字幕版本，将 `subtitles.zh.srt`、`subtitles.en.srt` 或 `subtitles.zh-en.srt` 复制到每个输出文件夹，并登记到交付清单。`delivery-archive` 成果提供包含整个文件夹的 `delivery.zip`；浮点母版 ZIP 也包含字幕。使用 `get_job` 查找成果，再通过下载链接或 `export_artifact` 保存 ZIP。后续编辑不会改变已提交或已完成的交付；修改字幕后提交新任务需使用新的幂等键。

只改变输出帧率不会改变字幕时间；WGSL 的 `start_frame/frames` 裁切范围会裁切字幕并平移到输出零点。变速、重排片段需先更新字幕时间轴。`export_subtitles(spec, destination)` 仍可单独生成临时 SRT，但不会保存或选中项目字幕。完整规范通过 MCP `chromascript.get_documentation` 的 `{"request":{"topic":"subtitles"}}` 读取；CLI 使用：

```sh
.venv/bin/chromascript call get_documentation --arguments '{"topic":"subtitles"}'
```

### 命令行

在仓库根目录使用 `.venv/bin/chromascript`：

| 命令 | 作用 |
| --- | --- |
| `serve` | 启动网页与 HTTP 服务 |
| `mcp` | 启动 MCP stdio 适配器 |
| `doctor` | 检查本机环境 |
| `operations` | 列出全部共享操作 |
| `call <操作> --arguments <JSON 或 @文件>` | 调用任意共享操作 |
| `preview` · `render` · `inspect` | 预览场景、渲染、检查成果 |
| `resume <job-id>` | 恢复中断的任务 |

```sh
.venv/bin/chromascript call list_motion_templates
.venv/bin/chromascript call estimate_motion_render --arguments '{"settings":{"width":3840,"height":2160,"frames":300,"fps":{"numerator":60,"denominator":1}},"output":{"master_bit_depth":32,"video":"none","render_scale":2}}'
```

## 数据与存储

桌面默认数据目录见「桌面 App」一节。源码检出在没有工作区配置时使用 Git 忽略的 `workspace/`。空工作区初始使用共享数据库 `state.sqlite3`。`server.json` 含访问令牌，请勿分享。

运行 `chromascript call get_project_storage` 查看布局。如果返回 `legacy`，暂停编辑并等待任务结束后，可运行 `chromascript call migrate_workspace_storage` 启用独立项目目录。迁移会保留回滚备份，请查看迁移报告中列出的缺失文件。

使用 `project-folders-v1` 时，每个项目的修订保存在独立目录的 `project.sqlite3` 中。备份项目用 `export_project_folder` 并检查返回的 `missing_paths`。尚未迁移时，请先停止服务再复制整个工作区。外部交付文件须另行备份。创建独立项目副本用 `clone_project`。

### 独立输出帧率与运动采样

动画项目的 `fps / frames` 始终是创作时基。临时导出 30fps 时，在“设置交付 → 输出时间”选择输出帧率，不修改项目帧率。`output.fps=null` 默认跟随项目；例如 600 帧 / 60fps 导出为 300 帧 / 30fps，仍为 10 秒。

`output.temporal_samples=1` 快速抽取前一源帧；`4 / 8 / 16` 在中心曝光区间内求值并合成，`output.shutter_angle` 默认 180°。源码必须支持绝对时间和小数源帧，不能按调用次数累加运动。非整除时输出帧数向上取整，尾部保持不足一帧，实际时长会显示在界面和时间计划中。

“生成输出预览”按正式空间与时间采样生成 1–60 帧，并缩小为 sRGB 查看图；按输出帧率播放一次。预览不写项目修订、不创建任务，设置变化后标记旧画面失效。它展示编码前的采样，不包含有损编码误差或 HDR 显示效果。

HTTP、MCP 与 CLI 共用 `get_motion_time_plan`、`render_motion_output_preview`、`render_motion_frame(..., output=...)` 和 `submit_motion_render`。例如提交时指定：

```json
{"output":{"fps":{"numerator":30,"denominator":1},"temporal_samples":8,"shutter_angle":180,"master_bit_depth":32,"video":"srgb"}}
```

## 开发

```sh
# 后端
.venv/bin/python -m pytest tests/test_rendering.py tests/test_live_preview.py -q
.venv/bin/ruff check src tests
.venv/bin/mypy src

# 前端
npm --prefix frontend run test:unit
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

网页端到端测试使用 Playwright WebKit（headless），先启动独立的测试工作区：

```sh
test_dir="$(mktemp -d)"
CHROMASCRIPT_CONFIG="$test_dir/config.json" .venv/bin/chromascript --workspace "$test_dir/workspace" serve --port 8876 --dev-browser-access
# 另一个终端：
CHROMASCRIPT_URL=http://127.0.0.1:8876 npm --prefix frontend run test:e2e -- tests/live-preview.spec.ts
```

导出管线测试与基准：

```sh
.venv/bin/python -m pytest tests/test_export_pipeline.py tests/test_frame_manifest.py -q
.venv/bin/python scripts/benchmark_exports.py --baseline-ref BASELINE_COMMIT --output /tmp/chromascript-export-benchmark
```

修改 `DESIGN.md` 后由脚本生成 UI tokens，两者一起提交。贡献约定见 [AGENTS.md](AGENTS.md) 与 [UX-CONTRACT.md](UX-CONTRACT.md)。

## 常见问题

<details>
<summary><strong>服务无法启动或网页打不开？</strong></summary>

查看启动终端的报错。提示安装不完整时运行 `./install.sh`；端口被占用时运行 `./start.sh --port 8766`。
</details>

<details>
<summary><strong>更新后界面没变化？</strong></summary>

重新运行 `./install.sh`，重启服务并刷新网页。已有 `.venv` 不兼容时，先将该目录移走再安装。
</details>

<details>
<summary><strong>导出选项不可用或渲染失败？</strong></summary>

运行 `.venv/bin/chromascript doctor` 并查看任务错误。缺少编码器或滤镜时安装完整的 FFmpeg 后重启服务。
</details>

<details>
<summary><strong>导入 DaVinci Resolve 后颜色不一致？</strong></summary>

按交付报告核对输入色彩空间、Gamma 和数据级别，见 [Resolve 导入说明](docs/RESOLVE_IMPORT.md)。
</details>

<details>
<summary><strong>渲染中断后如何继续？</strong></summary>

运行 `.venv/bin/chromascript resume <job-id>`。恢复会核对源码、色彩配置、GPU 后端与运行时指纹，任一项变化都会拒绝，需重新提交任务。
</details>

<details>
<summary><strong>如何更改数据或导出目录？</strong></summary>

数据目录用 `./start.sh --workspace /path/to/data`。导出目录在交付面板选择，或直接输入任意可写目录的绝对路径。
</details>

## 许可证

[AGPL-3.0](LICENSE) © 2026 RaSteaks
