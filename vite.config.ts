import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import path from "node:path";

const rootDir = import.meta.dirname;
const pkg = JSON.parse(readFileSync(path.resolve(rootDir, "package.json"), "utf8")) as { version: string };

export default defineConfig({
  root: "web",
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: path.resolve(rootDir, "public"),
    emptyOutDir: true,
    target: "es2022",
  },
});
