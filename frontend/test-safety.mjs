import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function assertTestWorkspace(workspace, expected) {
  if (typeof workspace !== "string" || !isAbsolute(workspace))
    throw new Error("The daemon must report an absolute temporary workspace.");
  const actual = realpathSync(workspace);
  const directories = process.platform === "darwin" ? [tmpdir(), "/tmp"] : [tmpdir()];
  const roots = directories.map((dir) => realpathSync(dir));
  if (roots.includes(actual) || !roots.some((root) => actual.startsWith(root + sep)) ||
      (expected !== undefined && realpathSync(expected) !== actual))
    throw new Error("The daemon does not own the requested temporary test workspace.");
  // A checkout itself may live in /tmp. Keep its ordinary workspace off limits as well.
  const checkoutWorkspace = fileURLToPath(new URL("../workspace", import.meta.url));
  if (existsSync(checkoutWorkspace) && realpathSync(checkoutWorkspace) === actual)
    throw new Error("Refusing to create test data in the checkout workspace.");
}

/** Fail before launching any browser or fixture that could create test projects. */
export default async function ensureIsolatedWorkspace() {
  const target = process.env.CHROMASCRIPT_URL;
  if (!target) throw new Error("CHROMASCRIPT_URL must identify an isolated test service.");
  const url = new URL(target);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw new Error("Browser tests require a local isolated service.");
  const response = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Test service health check failed.");
  const health = await response.json();
  assertTestWorkspace(health.workspace, process.env.CHROMASCRIPT_TEST_WORKSPACE);
}
