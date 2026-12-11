import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./load-module.mjs";
const {
  planDrop,
  gltfBlockReason,
  audioAssetName,
  gltfAssetName,
  extension,
  basename,
} = await loadModule("desktopDrop.ts");
const drop = (paths, extra) =>
  planDrop(paths, {
    projectId: "project",
    modalOpen: false,
    gltfBlock: null,
    ...extra,
  });
test("Finder batches accept one model or up to sixteen audio files", () => {
  const audio = ["/tmp/a.WAV", "/tmp/b.m4a"];
  assert.deepEqual(drop(audio), { kind: "audio", paths: audio });
  assert.deepEqual(drop(["/tmp/a.GLB"]), { kind: "gltf", path: "/tmp/a.GLB" });
  assert.equal(drop(Array(16).fill("a.wav")).kind, "audio");
  assert.equal(
    drop(Array(17).fill("a.wav")).reason,
    "一次最多导入 16 个音频文件。",
  );
  assert.equal(drop([]).reason, "没有可导入的文件。");
  assert.equal(
    drop(["a.wav"], { projectId: null }).reason,
    "请先选择项目，再导入音频。",
  );
  assert.equal(
    drop(["a.mov"], { modalOpen: true }).reason,
    "请先关闭当前对话框，再拖入文件。",
  );
  assert.equal(
    drop(["a.glb", "b.gltf"]).reason,
    "一次只能导入一个 glTF 模型。",
  );
  assert.equal(drop(["a.glb"], { gltfBlock: "先保存" }).reason, "先保存");
  assert.equal(drop(["a.glb", "b.wav"]).reason, "音频和 glTF 模型请分开拖入。");
  assert.equal(
    drop(["/tmp/a.mov", "b/", "c", "d.zip"]).reason,
    "不支持的文件：a.mov、b、c 等。可导入音频（WAV、MP3、FLAC、AIFF、OGG、M4A、AAC 等）或 glTF 模型（.gltf / .glb）。",
  );
});
test("file stems preserve audio names and conform to model asset limits", () => {
  assert.equal(extension("foo.glb/"), "");
  assert.equal(extension("/x/no-extension"), "");
  assert.equal(basename("/音频/鼓组/"), "鼓组");
  assert.equal(audioAssetName("/音乐/ 大 鼓 .wav"), "大 鼓");
  assert.equal(audioAssetName("/x/.wav"), "音频");
  assert.equal(
    Array.from(audioAssetName("鼓".repeat(130) + ".wav")).length,
    120,
  );
  assert.equal(gltfAssetName("/x/Robot Arm.glb"), "Robot_Arm");
  assert.equal(gltfAssetName("/x/模型.glb"), "__");
  assert.equal(gltfAssetName("/x/.gltf"), "model");
  assert.equal(gltfAssetName("a".repeat(100) + ".glb").length, 80);
});
test("model imports respect engine, source space and revision-safe edit state", () => {
  const s = {
    page: "preview",
    tab: "workspace",
    family: "motion",
    record: true,
    engine: "three-float-v1",
    sourceColorSpace: "Linear Rec.709 (sRGB)",
    dirty: false,
    pending: false,
  };
  assert.equal(gltfBlockReason(s), null);
  assert.equal(gltfBlockReason({ ...s, engine: "remotion-sdr-v1" }), null);
  for (const fields of [
    { page: "edit" },
    { tab: "mcp" },
    { record: false },
    { family: "wgsl" },
  ])
    assert.match(gltfBlockReason({ ...s, ...fields }), /代码页/);
  assert.match(gltfBlockReason({ ...s, engine: "python-float-v1" }), /Python/);
  assert.match(
    gltfBlockReason({ ...s, sourceColorSpace: "ACEScg" }),
    /Linear Rec.709/,
  );
  assert.match(gltfBlockReason({ ...s, dirty: true }), /请先保存/);
  assert.match(gltfBlockReason({ ...s, pending: true }), /稍后再试/);
});
