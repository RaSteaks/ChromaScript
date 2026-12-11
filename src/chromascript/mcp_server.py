"""MCP is a full transport adapter; all operations execute in the shared daemon."""

from __future__ import annotations

import asyncio
import json
from contextlib import suppress
from pathlib import Path
from typing import Any

import httpx
from anyio import BrokenResourceError, ClosedResourceError
from mcp.server import MCPServer
from mcp.server.connection import Connection
from mcp.server.context import CallNext, HandlerResult, ServerRequestContext
from mcp.types import CallToolResult, ImageContent, TextContent
from pydantic import BaseModel, ValidationError

from .documentation import DOCUMENTS
from .errors import ChromaError
from .operations import REGISTRY, catalogue
from .runtime import endpoint, ensure_daemon, verify_health


def _channel_message(item: dict[str, Any]) -> dict[str, Any]:
    work = item["work"]
    meta = {
        "feedback_id": item["id"],
        "project_id": item["project_id"],
        "clip_id": item["clip_id"],
        "work_kind": work["kind"],
        "work_id": work["id"],
    }
    source_frame = (
        item["source_frame"] if item["source_frame"] is not None else "unspecified (whole clip)"
    )
    return {
        "meta": meta,
        "content": (
            f"Clip feedback {item['id']} for project {item['project_id']}, clip {item['clip_id']}, "
            f"{work['kind']} {work['id']}, base_revision_id {item['base_revision_id']}, "
            f"source_frame {source_frame}. User feedback (quoted): {json.dumps(item['message'], ensure_ascii=False)}. "
            f"Acknowledge receipt with chromascript.mark_clip_feedback_delivered(feedback_id={item['id']}). "
            f"Then call chromascript.update_clip_feedback(feedback_id={item['id']}, status=claimed). "
            f"After a successful claim, call chromascript.get_{work['kind']}(scene_id={work['id']}). "
            f"Edit only that work, preserving unrelated content. Save via chromascript.update_{work['kind']} "
            f"with that scene_id, the edited spec and the expected_revision_id you read. "
            f"Then call chromascript.update_clip_feedback(feedback_id={item['id']}, status=resolved, "
            "result_revision_id=<saved revision>). If the request cannot be applied, dismiss it with a note."
        ),
    }


async def _post_operation(
    client: httpx.AsyncClient, root: Path, name: str, args: dict[str, Any], *,
    timeout: float | httpx.Timeout, autostart: bool,
) -> httpx.Response:
    async def post(info: dict[str, Any]) -> httpx.Response:
        return await client.post(info["url"] + "/api/operations/" + name, json=args,
                                 headers={"Authorization": "Bearer " + info["token"]}, timeout=timeout)

    # A stdio session can outlive the shell-owned service. Keep normal requests
    # cancellable and retry only a connection that never carried an operation.
    try:
        info = endpoint(root)
        verify_health(info, await client.get(info["url"] + "/health", timeout=0.8))
    except (ChromaError, httpx.ConnectError, httpx.TimeoutException):
        if not autostart:
            raise
        info = await asyncio.to_thread(ensure_daemon, root)
    try:
        return await post(info)
    except httpx.ConnectError:
        if not autostart:
            raise
        return await post(await asyncio.to_thread(ensure_daemon, root))


async def _push_feedback(root: Path, connection: Connection, *, autostart: bool) -> None:
    cursor: int | None = None
    delay = 1
    async with httpx.AsyncClient(trust_env=False) as client:

        async def call(name: str, args: dict[str, Any]) -> dict[str, Any]:
            response = await _post_operation(
                client, root, name, args, autostart=autostart,
                timeout=httpx.Timeout(60, read=None) if name == "wait_for_clip_feedback" else 60,
            )
            response.raise_for_status()
            return response.json()

        while True:
            try:
                if cursor is None:
                    window = await call("get_clip_feedback_channel_state", {})
                else:
                    window = await call("wait_for_clip_feedback", {"after": cursor})
                for item in window["items"]:
                    if item["status"] == "pending":
                        # Closed streams terminate this poller. Only the receiving
                        # agent acknowledges receipt, so an ignored notification can replay.
                        await connection.outbound.notify(
                            "notifications/claude/channel", _channel_message(item)
                        )
                cursor = window["cursor"]
                delay = 1
            except (BrokenResourceError, ClosedResourceError):
                return
            except (ChromaError, httpx.HTTPError, OSError, ValueError, KeyError):
                # A daemon restart changes endpoint credentials. Bootstrap again so an
                # interrupted acknowledgement can be retried from the durable queue.
                cursor = None
                await asyncio.sleep(delay)
                delay = min(15, 2 * delay)


async def _stop_feedback(task: asyncio.Task[None]) -> None:
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


def create_mcp(root: Path, *, claude_channel: bool = False, autostart: bool = False) -> MCPServer:
    server = MCPServer(
        "ChromaScript",
        log_level="WARNING",
        version="0.1.0",
        # Advertise authoring contracts at connection time, not only in optional docs.
        instructions=DOCUMENTS["workflow"]
        + " For trusted python-float-v1 modules read chromascript://docs/python and preview with render_motion_frame. For sequence editing and clip feedback, read chromascript://docs/sequence. Claim the feedback and edit only its referenced work."
        + " For Chinese, English or Chinese-English bilingual subtitles, read chromascript://docs/subtitles or call get_documentation(topic=subtitles), then get_project_subtitles and set_project_subtitles to save selected SRT tracks in the workspace project. Deliveries automatically freeze/copy subtitles into output folders and delivery-archive ZIPs. Never burn subtitles into frames."
        + " Read chromascript://docs/scene before authoring WGSL or chromascript://docs/motion before authoring Three.js HDR animations. For native wide-gamut authoring or upgrading existing animations, discover chromascript.get_motion_capabilities and read chromascript://docs/motion-color. Use get_motion_scene then upgrade_motion_scene with the actual expected_revision_id to preserve old colors; changing source_color_space alone reinterprets RGB. Retain preserved_layers when saving the returned spec. HDR masters and sRGB preview are separate. Before creating audio, call chromascript.get_audio_guidelines(project_id) and read chromascript://docs/audio for local storage and production rules.",
    )

    async def private_cloud_validation(ctx: ServerRequestContext[Any, Any], call_next: CallNext) -> HandlerResult:
        params = ctx.params or {}
        name = params.get("name")
        if ctx.method == "tools/call" and name in {"chromascript.generate_speech", "chromascript.get_speech_config", "chromascript.get_speech_request", "chromascript.generate_music", "chromascript.analyze_media"}:
            # The SDK wraps function arguments in its own Pydantic model, whose
            # error formatter echoes values even if our nested model hides them.
            # Validate before that layer and return only a constant error message.
            arguments = params.get("arguments")
            try:
                if not isinstance(arguments, dict) or set(arguments) != {"request"}:
                    raise ValueError("Invalid wrapper")
                REGISTRY[name.removeprefix("chromascript.")].input_model.model_validate(arguments["request"])
            except (ValidationError, ValueError):
                return CallToolResult(content=[TextContent(type="text", text="Invalid cloud audio arguments; consult the tool schema")], is_error=True)
        return await call_next(ctx)

    async def feedback_channel(ctx: ServerRequestContext[Any, Any], call_next: CallNext) -> HandlerResult:
        result = await call_next(ctx)
        if ctx.method in {"initialize", "server/discover"} and isinstance(result, dict):
            # MCPServer exposes middleware on both discovery paths; experimental
            # capabilities are distinct from the modern SDK's extension registry.
            result["capabilities"].setdefault("experimental", {})["claude/channel"] = {}
        if ctx.method == "notifications/initialized":
            # In SDK 2.3 the middleware session wraps the live Connection. Its exit
            # stack owns the poller, independent of individual tools/calls.
            connection = ctx.session._connection
            if connection.initialized.is_set() and connection.has_standalone_channel and "clip_feedback" not in connection.state:
                task = asyncio.create_task(_push_feedback(root, connection, autostart=autostart))
                connection.state["clip_feedback"] = task
                connection.exit_stack.push_async_callback(_stop_feedback, task)
        return result

    # A writable stdio stream does not imply a client handles Claude channel messages.
    # Only an explicitly configured adapter pushes notifications.
    if claude_channel:
        server.middleware.append(feedback_channel)
    server.middleware.append(private_cloud_validation)

    def register(name: str, model: type[BaseModel], description: str) -> None:
        async def invoke(request):
            # Output frame reviews, audition preparation, generation and exports must not time out while their exclusive
            # destination is still being written by the shared service.
            timeout = httpx.Timeout(60, read=None) if name in {"wait_for_clip_feedback", "render_motion_output_preview", "render_motion_frame", "render_work_thumbnails", "export_artifact", "export_project_folder", "migrate_workspace_storage", "create_audition", "create_audio", "import_audio", "create_music", "inspect_soundfont", "review_audio", "generate_speech", "generate_music", "analyze_media"} else httpx.Timeout(60)
            async with httpx.AsyncClient(trust_env=False) as client:
                response = await _post_operation(
                    client, root, name,
                    # Keep nested explicit-field intent identical to direct HTTP.
                    request.model_dump(mode="json", exclude_unset=True),
                    autostart=autostart, timeout=timeout,
                )
            data = response.json()
            images = data.pop("images", [])
            content: list[Any] = [
                TextContent(type="text", text=json.dumps(data, ensure_ascii=False))
            ]
            content += [
                ImageContent(type="image", data=image["data"], mime_type=image["mime_type"])
                for image in images
            ]
            return CallToolResult(
                content=content, structured_content=data, is_error=not response.is_success
            )

        # Explicit dynamic annotations preserve each operation's real JSON Schema.
        invoke.__name__ = name
        invoke.__annotations__ = {"request": model, "return": dict[str, Any]}
        server.tool(name="chromascript." + name, description=description, structured_output=True)(
            invoke
        )

    catalogue()
    for op in REGISTRY.values():
        register(op.name, op.input_model, op.description)

    @server.resource("chromascript://docs/{topic}")
    def documentation(topic: str) -> str:
        return DOCUMENTS[topic]

    @server.resource("chromascript://projects/{project_id}")
    async def project(project_id: str) -> str:
        return await resource_call("get_project", {"project_id": project_id})

    @server.resource("chromascript://scenes/{scene_id}")
    async def scene(scene_id: str) -> str:
        return await resource_call("get_scene", {"scene_id": scene_id})

    @server.resource("chromascript://motion-scenes/{scene_id}")
    async def motion_scene(scene_id: str) -> str:
        return await resource_call("get_motion_scene", {"scene_id": scene_id})

    @server.resource("chromascript://jobs/{job_id}")
    async def job(job_id: str) -> str:
        return await resource_call("get_job", {"job_id": job_id})

    @server.resource("chromascript://artifacts/{artifact_id}")
    async def artifact(artifact_id: str) -> str:
        return await resource_call("get_artifact", {"artifact_id": artifact_id})

    async def resource_call(name: str, args: dict[str, Any]) -> str:
        async with httpx.AsyncClient(trust_env=False) as client:
            response = await _post_operation(client, root, name, args, timeout=30, autostart=autostart)
            response.raise_for_status()
        return json.dumps(response.json(), ensure_ascii=False)

    @server.prompt(name="create_procedural_video")
    def create_procedural_video(description: str) -> str:
        return (
            f"Create this video with ChromaScript: {description}\n"
            + DOCUMENTS["workflow"]
            + "\n"
            + DOCUMENTS["scene"]
            + "\n"
            + DOCUMENTS["subtitles"]
        )

    @server.prompt(name="create_hdr_animation")
    def create_hdr_animation(description: str) -> str:
        # Model authors receive the actual float contract, not legacy React guidance.
        return f"Create this offline HDR animation: {description}\n" + DOCUMENTS["motion"] + "\n" + DOCUMENTS["motion-color"] + "\n" + DOCUMENTS["subtitles"]

    @server.prompt(name="upgrade_animation_color_space")
    def upgrade_animation_color_space(scene_id: str, source_color_space: str = "Linear Rec.2020") -> str:
        # Returning a prompt does not mutate a revision; the agent must read it first.
        return (
            f"Preserve the colors of saved animation {scene_id} while upgrading its linear pipeline "
            f"to {source_color_space}. Read its actual revision before any mutation.\n"
            + DOCUMENTS["motion-color"]
        )

    return server
