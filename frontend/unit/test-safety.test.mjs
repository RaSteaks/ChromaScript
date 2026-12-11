import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test } from "node:test";
import { assertTestWorkspace } from "../test-safety.mjs";

test("browser fixtures always require a real temporary workspace", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "chromascript-isolation-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const workspace = join(folder, "workspace");
  mkdirSync(workspace);
  const alias = join(folder, "alias");
  symlinkSync(workspace, alias);
  assert.doesNotThrow(() => assertTestWorkspace(workspace));
  assert.doesNotThrow(() => assertTestWorkspace(alias, workspace));
  assert.throws(() => assertTestWorkspace(workspace, folder));
  assert.throws(() => assertTestWorkspace(tmpdir()));
  const outside = join(folder, "outside");
  symlinkSync(parse(folder).root, outside);
  assert.throws(() => assertTestWorkspace(outside));
  assert.throws(() => assertTestWorkspace(outside, outside));
});
