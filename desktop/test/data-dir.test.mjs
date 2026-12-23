import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import dataDirModule from "../dist/data-dir.js";

const { ensureSafeDesktopDataDir, isPathInsideOrSame } = dataDirModule;

function makeBase(t) {
  const base = mkdtempSync(path.join(tmpdir(), "cli-server-datadir-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function writeFile(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

function setupLayout(base, dataDirValue) {
  const installDir = path.join(base, "install");
  const brokerRoot = path.join(installDir, "resources", "broker");
  const configDir = path.join(base, "profile", ".ttyhub");
  const configPath = path.join(configDir, "config.json");
  const fallbackRoot = path.join(base, "appdata");
  mkdirSync(brokerRoot, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(fallbackRoot, { recursive: true });
  writeFile(configPath, JSON.stringify({ dataDir: dataDirValue }, null, 2));
  return { base, installDir, brokerRoot, configDir, configPath, fallbackRoot };
}

test("相对 dataDir 迁到配置目录外并复制旧会话数据", (t) => {
  const layout = setupLayout(makeBase(t), ".ttyhub/data");
  const oldData = path.join(layout.brokerRoot, ".ttyhub", "data");
  writeFile(path.join(oldData, "sessions.json"), '{"s1":{"id":"s1"}}');
  writeFile(path.join(oldData, "sessions", "s1", "journal.jsonl"), "journal-line\n");

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  const expected = path.join(layout.configDir, "data");
  assert.equal(plan.dataDir, expected);
  assert.equal(plan.relocated, true);
  assert.equal(plan.migrated, true);
  assert.equal(readFileSync(path.join(expected, "sessions.json"), "utf8"), '{"s1":{"id":"s1"}}');
  assert.equal(readFileSync(path.join(expected, "sessions", "s1", "journal.jsonl"), "utf8"), "journal-line\n");
  assert.equal(existsSync(path.join(oldData, "sessions.json")), true);
  assert.match(plan.message ?? "", /迁移/);
});

test("位于安装目录内的绝对 dataDir 也会迁出", (t) => {
  const layout = setupLayout(makeBase(t), "");
  const oldData = path.join(layout.brokerRoot, ".ttyhub", "data");
  writeFile(path.join(oldData, "sessions.json"), '{"s2":{"id":"s2"}}');
  writeFile(layout.configPath, JSON.stringify({ dataDir: oldData }, null, 2));

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  const expected = path.join(layout.configDir, "data");
  assert.equal(plan.dataDir, expected);
  assert.equal(plan.relocated, true);
  assert.equal(plan.migrated, true);
  assert.equal(readFileSync(path.join(expected, "sessions.json"), "utf8"), '{"s2":{"id":"s2"}}');
});

test("安装目录外的绝对 dataDir 保持不变", (t) => {
  const base = makeBase(t);
  const external = path.join(base, "external-data");
  const layout = setupLayout(base, external);
  writeFile(path.join(external, "sessions.json"), '{"s3":{"id":"s3"}}');

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  assert.equal(plan.dataDir, external);
  assert.equal(plan.relocated, false);
  assert.equal(plan.migrated, false);
  assert.equal(plan.message, undefined);
  assert.equal(readFileSync(path.join(external, "sessions.json"), "utf8"), '{"s3":{"id":"s3"}}');
});

test("旧目录不存在时从安装引导器备份导入，并标记备份已处理", (t) => {
  const layout = setupLayout(makeBase(t), ".ttyhub/data");
  const siblingDataDir = path.join(layout.base, "cli-server-desktop-data");
  const backupDir = path.join(siblingDataDir, "migration-backup", "broker-data");
  writeFile(path.join(backupDir, "sessions.json"), '{"s4":{"id":"s4"}}');
  writeFile(path.join(backupDir, "sessions", "s4", "journal.jsonl"), "from-backup\n");

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [siblingDataDir],
  });
  const expected = path.join(layout.configDir, "data");
  assert.equal(plan.dataDir, expected);
  assert.equal(plan.relocated, true);
  assert.equal(plan.migrated, true);
  assert.equal(readFileSync(path.join(expected, "sessions.json"), "utf8"), '{"s4":{"id":"s4"}}');
  assert.equal(readFileSync(path.join(expected, "sessions", "s4", "journal.jsonl"), "utf8"), "from-backup\n");
  assert.equal(existsSync(backupDir), false);
  const migrationEntries = readdirSync(path.join(siblingDataDir, "migration-backup"));
  assert.ok(migrationEntries.some((name) => name.startsWith("broker-data.imported")));

  // 第二次启动不再重复导入备份，直接使用已迁好的目标目录
  const second = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [siblingDataDir],
  });
  assert.equal(second.dataDir, expected);
  assert.equal(second.relocated, true);
  assert.equal(second.migrated, false);
  assert.equal(readFileSync(path.join(expected, "sessions.json"), "utf8"), '{"s4":{"id":"s4"}}');
});

test("目标目录已有 sessions.json 时不覆盖现有数据", (t) => {
  const layout = setupLayout(makeBase(t), ".ttyhub/data");
  const oldData = path.join(layout.brokerRoot, ".ttyhub", "data");
  writeFile(path.join(oldData, "sessions.json"), '{"old":true}');
  const target = path.join(layout.configDir, "data");
  writeFile(path.join(target, "sessions.json"), '{"new":true}');

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  assert.equal(plan.dataDir, target);
  assert.equal(plan.relocated, true);
  assert.equal(plan.migrated, false);
  assert.equal(readFileSync(path.join(target, "sessions.json"), "utf8"), '{"new":true}');
});

test("缺少配置或 dataDir 时返回 null", (t) => {
  const layout = setupLayout(makeBase(t), "");
  writeFile(layout.configPath, "{}");
  assert.deepEqual(
    ensureSafeDesktopDataDir({
      configPath: layout.configPath,
      brokerRoot: layout.brokerRoot,
      fallbackRoot: layout.fallbackRoot,
      backupRoots: [],
    }),
    { dataDir: null, relocated: false, migrated: false },
  );
  assert.deepEqual(
    ensureSafeDesktopDataDir({
      configPath: path.join(layout.base, "missing.json"),
      brokerRoot: layout.brokerRoot,
      fallbackRoot: layout.fallbackRoot,
      backupRoots: [],
    }),
    { dataDir: null, relocated: false, migrated: false },
  );
});

test("迁移失败时保持原目录，不切到空目录", (t) => {
  const layout = setupLayout(makeBase(t), ".ttyhub/data");
  const oldData = path.join(layout.brokerRoot, ".ttyhub", "data");
  writeFile(path.join(oldData, "sessions.json"), '{"keep":true}');
  // 目标路径被普通文件占用，复制/建目录必然失败
  writeFile(path.join(layout.configDir, "data"), "blocked");

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  assert.equal(plan.dataDir, null);
  assert.equal(plan.relocated, false);
  assert.equal(plan.migrated, false);
  assert.match(plan.message ?? "", /失败/);
  assert.equal(readFileSync(path.join(oldData, "sessions.json"), "utf8"), '{"keep":true}');
});

test("旧目录只有 journal 日志时也一起迁移", (t) => {
  const layout = setupLayout(makeBase(t), ".ttyhub/data");
  const oldData = path.join(layout.brokerRoot, ".ttyhub", "data");
  writeFile(path.join(oldData, "sessions", "s1", "journal.jsonl"), "legacy-journal\n");

  const plan = ensureSafeDesktopDataDir({
    configPath: layout.configPath,
    brokerRoot: layout.brokerRoot,
    fallbackRoot: layout.fallbackRoot,
    backupRoots: [],
  });
  const expected = path.join(layout.configDir, "data");
  assert.equal(plan.dataDir, expected);
  assert.equal(plan.migrated, true);
  assert.equal(readFileSync(path.join(expected, "sessions", "s1", "journal.jsonl"), "utf8"), "legacy-journal\n");
});

test("路径包含判断按目录边界比较", (t) => {
  const base = makeBase(t);
  const root = path.join(base, "broker");
  assert.equal(isPathInsideOrSame(root, root), true);
  assert.equal(isPathInsideOrSame(path.join(root, "data", "x.json"), root), true);
  assert.equal(isPathInsideOrSame(path.join(base, "broker2", "x.json"), root), false);
  assert.equal(isPathInsideOrSame(path.join(base, "other"), root), false);
});
