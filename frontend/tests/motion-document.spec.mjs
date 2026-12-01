import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { compileFloatDocument, loadFloatDocument } from "../motion/runtime.mjs";
import { transportVideoFrames } from "../motion/video-transport.mjs";

// Real OCIO tables reproduce the oversized PQ export document without padding,
// personal project data, or launching the production Chromium driver.
const request = JSON.parse(
  execFileSync(
    "./.venv/bin/python",
    [
      "-c",
      `
import json
from chromascript.motion import MotionSpec
from chromascript.motion_color import video_shader
spec = MotionSpec(source_color_space="ACEScg", width=32, height=18, frames=1, code='''
import * as THREE from "three";
export default function createScene() {
  const scene = new THREE.Scene(), camera = new THREE.Camera();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    vertexShader: "void main(){gl_Position=vec4(position.xy,0.,1.);}",
    fragmentShader: "void main(){gl_FragColor=vec4(.25,.5,2.,1.);}"
  })));
  return {scene, camera, update(){}};
}
''')
print(json.dumps({"spec":spec.model_dump(), "display":spec.display(),
                 "video_capture":video_shader("ACEScg", "PQ", "p210le")}))
`,
    ],
    { cwd: "..", encoding: "utf8", maxBuffer: 8 * 1024 ** 2 },
  ),
);

for (const mode of ["frames", "video"]) {
  test(`${mode} document loads with an opaque origin and captures its first frame`, async ({
    page,
  }, testInfo) => {
    const { html } = await compileFloatDocument(
      {
        ...request,
        video_capture: mode === "video" ? request.video_capture : undefined,
      },
      mode,
    );
    if (mode === "video")
      expect(
        Buffer.byteLength(Buffer.from(html).toString("base64")),
      ).toBeGreaterThan(2 * 1024 ** 2);
    const requests = [];
    await page.route("**/*", (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    await loadFloatDocument(
      {
        goto: ({ url, timeout }) => {
          // WebKit accepts longer URLs: enforce the production navigation budget
          // here so restoring Base64 navigation fails this regression on WebKit too.
          expect(Buffer.byteLength(url)).toBeLessThan(1024);
          return page.goto(url, { timeout });
        },
        evaluate: (...args) => page.evaluate(...args),
      },
      html,
    );
    expect(await page.evaluate(() => window.__chromaError)).toBeUndefined();
    expect(await page.evaluate(() => window.origin)).toBe("null");
    expect(
      await page.evaluate(async () => {
        try {
          await fetch("https://example.invalid/blocked");
          return false;
        } catch {
          return true;
        }
      }),
    ).toBe(true);
    expect(requests).toEqual([]);
    if (mode === "frames") {
      const pixel = await page.evaluate(() => {
        window.__chromaFloat.capture(0);
        const bytes = Uint8Array.from(
          atob(window.__chromaFloat.readChunk(0, 16)),
          (c) => c.charCodeAt(0),
        );
        return Array.from(new Float32Array(bytes.buffer));
      });
      expect(pixel).toEqual([0.25, 0.5, 2, 1]);
    } else {
      await transportVideoFrames(
        page,
        [0],
        true,
        async (frame, pixels, thumbnail) => {
          expect(frame).toBe(0);
          expect(pixels.length).toBe(32 * 18 * 4); // P210: two 16-bit samples per pixel.
          expect(thumbnail.length).toBe(32 * 18 * 4);
        },
      );
    }
    await page.screenshot({
      path: testInfo.outputPath(`${mode}-document.png`),
    });
    await testInfo.attach("document-size", {
      body: JSON.stringify({
        htmlBytes: Buffer.byteLength(html),
        navigationURL: page.url(),
      }),
      contentType: "application/json",
    });
  });
}

test("a restored WebGL context redraws the held pose for video and float capture", async ({
  page,
}) => {
  const { html } = await compileFloatDocument(
    {
      ...request,
      time_plan: {
        source_frames: request.spec.frames,
        source_fps: request.spec.fps,
        frames: 2,
        fps: { numerator: 60, denominator: 1 },
        temporal_samples: 1,
        shutter_angle: 180,
      },
    },
    "video",
  );
  await loadFloatDocument(
    {
      goto: ({ url, timeout }) => page.goto(url, { timeout }),
      evaluate: (...args) => page.evaluate(...args),
    },
    html,
  );
  const captures = await page.evaluate(async () => {
    const bridge = window.__chromaFloat;
    const canvas = document.querySelector("canvas");
    const extension = canvas
      .getContext("webgl2")
      .getExtension("WEBGL_lose_context");
    if (!extension)
      throw new Error("WebGL context loss testing is unavailable");
    const pixel = (frame) => {
      bridge.capture(frame);
      const bytes = Uint8Array.from(atob(bridge.readChunk(0, 16)), (c) =>
        c.charCodeAt(0),
      );
      return Array.from(new Float32Array(bytes.buffer));
    };
    const raw = pixel(0);
    const video = await bridge.captureVideo(0, 0, false);
    await new Promise((restored) => {
      canvas.addEventListener("webglcontextrestored", restored, { once: true });
      // Let Three.js finish handling loss before requesting restoration.
      canvas.addEventListener(
        "webglcontextlost",
        () => setTimeout(() => extension.restoreContext(), 0),
        { once: true },
      );
      extension.loseContext();
    });
    // GPU video must be the first consumer after restore: a float readback
    // alone could satisfy a held frame from the CPU's pre-loss pixels.
    const held = await bridge.captureVideo(1, 1, false);
    return {
      raw,
      restoredRaw: pixel(1),
      sameVideo: held.pixels === video.pixels,
    };
  });
  expect(captures.raw).toEqual([0.25, 0.5, 2, 1]);
  expect(captures.restoredRaw).toEqual(captures.raw);
  expect(captures.sameVideo).toBe(true);
});

test("document loading preserves scene initialization errors", async ({
  page,
}) => {
  const { html } = await compileFloatDocument(
    {
      ...request,
      spec: {
        ...request.spec,
        code: 'export default function(){throw new Error("scene initialization failed");}',
      },
    },
    "frames",
  );
  await loadFloatDocument(
    {
      goto: ({ url, timeout }) => page.goto(url, { timeout }),
      evaluate: (...args) => page.evaluate(...args),
    },
    html,
  );
  expect(await page.evaluate(() => window.__chromaError)).toBe(
    "scene initialization failed",
  );
});
