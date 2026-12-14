import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig({
  root: "web",
  build: {
    outDir: path.resolve(__dirname, "public"),
    emptyOutDir: true,
    target: "es2022",
  },
});
