import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, saveConfig } from "../src/config";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("配置文件权限与原子写入", () => {
  it("新建配置目录/文件使用私有权限，保存时替换文件且不留临时文件", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-config-"));
    dirs.push(dir);
    const file = path.join(dir, "nested", "config.json");
    const cfg = loadConfig(file);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).tokens.operator).toBe(cfg.tokens.operator);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }

    saveConfig({ ...cfg, port: 9001 }, file);
    expect(JSON.parse(readFileSync(file, "utf8")).port).toBe(9001);
    expect(existsSync(`${file}.tmp-${process.pid}`)).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});
