import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import path from "node:path";

const rootDir = import.meta.dirname;
const pkg = JSON.parse(readFileSync(path.resolve(rootDir, "package.json"), "utf8")) as { version: string };
/** 对外发布版本 = 三段基础版本；小版本号 versionSuffix 仅用于内部构建递增，发布时去除。 */
const appVersion = pkg.version;

export default defineConfig({
  root: "web",
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    outDir: path.resolve(rootDir, "public"),
    emptyOutDir: true,
    target: "es2022",
  },
});
