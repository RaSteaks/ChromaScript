import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { Artifact, Job, SceneReply } from "../src/types";

/** In render-free acceptance runs, replay a previously measured preview and
 * its actual encoded bytes. All colour and decoder assertions still run. */
export async function recordedPreview(
  page: Page,
  file: string,
  projectId: string,
  scene: SceneReply,
) {
  const record: {
    job: Job;
    artifacts: Artifact[];
    media: Record<string, string>;
  } = JSON.parse(await readFile(file, "utf8"));
  const job = {
    ...record.job,
    project_id: projectId,
    scene_id: scene.record.id,
    revision_id: scene.revision_id,
  };
  await page.route("**/api/operations/list_jobs", (route) => {
    const args = route.request().postDataJSON();
    if (args.project_id !== projectId) return route.fallback();
    const items = !args.kind || args.kind === job.kind ? [job] : [];
    return route.fulfill({
      json: { items, total: items.length, offset: 0, limit: args.limit },
    });
  });
  for (const artifact of record.artifacts) {
    if (!record.media[artifact.id]) continue;
    const bytes = Buffer.from(record.media[artifact.id], "base64");
    await page.route("**/api/artifacts/" + artifact.id, (route) => {
      // WebKit requests byte ranges even for a two-frame local MP4.
      const range = /^bytes=(\d+)-(\d*)$/.exec(
        route.request().headers().range ?? "",
      );
      if (!range)
        return route.fulfill({ contentType: artifact.mime_type, body: bytes });
      const start = Number(range[1]);
      const end = Math.min(
        range[2] ? Number(range[2]) : bytes.length - 1,
        bytes.length - 1,
      );
      return route.fulfill({
        status: 206,
        contentType: artifact.mime_type,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
        },
        body: bytes.subarray(start, end + 1),
      });
    });
  }
  return { job, artifacts: record.artifacts };
}
