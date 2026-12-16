// 构建桌面端：用 TypeScript 编译器在进程内把 src/*.ts 编译为 CommonJS 到 desktop/dist。
// 不依赖原生打包器/子进程启动，因此在受限环境里也能构建；dist/package.json 标记该目录为 commonjs。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const src = path.join(root, "src");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const configPath = path.join(root, "tsconfig.json");
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) {
  console.error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  process.exit(1);
}
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root, {
  outDir: dist,
  rootDir: src,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  noEmit: false,
  declaration: false,
  sourceMap: false,
  incremental: false,
  removeComments: false,
}, configPath);

const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const emitResult = program.emit();
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics];
const errors = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
if (errors.length > 0) {
  const host = {
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => root,
    getNewLine: () => "\n",
  };
  console.error(ts.formatDiagnosticsWithColorAndContext(errors.slice(0, 30), host));
  process.exit(1);
}

writeFileSync(path.join(dist, "package.json"), JSON.stringify({ type: "commonjs" }, null, 2) + "\n", "utf8");
console.log("desktop build complete →", dist);
