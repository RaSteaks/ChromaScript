import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The shell loads shell.html before the daemon exists. Resolve every asset locally.
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    modulePreload: false,
    minify: "terser",
    terserOptions: { compress: { passes: 2 } },
    outDir: "dist-shell",
    rollupOptions: { input: "shell.html" },
  },
});
