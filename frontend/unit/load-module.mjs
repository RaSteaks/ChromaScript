import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Exercise the same TypeScript modules that Vite ships, without a browser.
export async function loadModule(file) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/" + file, import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].contents).toString("base64")
  );
}
