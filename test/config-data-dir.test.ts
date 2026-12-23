import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";

const originalDataDir = process.env.TTYHUB_DATA_DIR;
const dirs: string[] = [];

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.TTYHUB_DATA_DIR;
  else process.env.TTYHUB_DATA_DIR = originalDataDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("配置环境变量 TTYHUB_DATA_DIR", () => {
  it("覆盖配置文件中的相对 dataDir，并以绝对路径写回配置", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-datadir-env-"));
    dirs.push(dir);
    const configFile = path.join(dir, "config.json");
    writeFileSync(configFile, JSON.stringify({ dataDir: ".ttyhub/data" }), "utf8");
    const target = path.join(dir, "safe-data");
    process.env.TTYHUB_DATA_DIR = target;

    const cfg = loadConfig(configFile);
    const expected = path.resolve(target);
    expect(cfg.dataDir).toBe(expected);
    expect((JSON.parse(readFileSync(configFile, "utf8")) as { dataDir: string }).dataDir).toBe(expected);
  });

  it("未设置或为空时保留原 dataDir", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-datadir-env-"));
    dirs.push(dir);
    const configFile = path.join(dir, "config.json");
    const original = path.join(dir, "custom-data");
    writeFileSync(configFile, JSON.stringify({ dataDir: original }), "utf8");
    delete process.env.TTYHUB_DATA_DIR;
    expect(loadConfig(configFile).dataDir).toBe(original);
    process.env.TTYHUB_DATA_DIR = "   ";
    expect(loadConfig(configFile).dataDir).toBe(original);
  });
});
