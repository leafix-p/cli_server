import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_TMP_DIR,
  defaultWorkdir,
  ensureDefaultWorkdir,
  findProjectRoot,
  projectRoot,
} from "../src/core/workspace";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("项目根目录与默认临时工作目录", () => {
  it("从嵌套目录向上找到名为 cli_server 的项目根", () => {
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-root-"));
    const root = path.join(dir, "repo");
    const nested = path.join(root, "src", "core");
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "cli_server" }));
    expect(findProjectRoot([nested])).toBe(root);
    expect(findProjectRoot([dir])).toBeNull();
  });

  it("默认目录是 <项目根>/tmp_cli，ensure 自动创建", () => {
    expect(DEFAULT_TMP_DIR).toBe("tmp_cli");
    expect(defaultWorkdir(projectRoot())).toBe(path.join(projectRoot(), "tmp_cli"));
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-work-"));
    const target = path.join(dir, "tmp_cli");
    expect(ensureDefaultWorkdir(dir)).toBe(target);
    expect(ensureDefaultWorkdir(dir)).toBe(target);
  });
});
