import test from "node:test";
import assert from "node:assert/strict";
import shared from "../dist/shared.js";

const {
  normalizeBrokerUrl,
  normalizeProfileInput,
  normalizeCloseAction,
  normalizeFontInput,
  normalizeFontPrefs,
  normalizeOpacity,
  migrateLegacyOpacity,
  PREFS_SCHEMA_VERSION,
  isQuitRequestArg,
  parseOpenPathArgs,
  buildExplorerContextMenuEntries,
  OPEN_PATH_FLAG,
  CONTEXT_MENU_VERB,
  QUIT_REQUEST_FLAG,
  candidatePorts,
  redactSecrets,
  isSafeExternalUrl,
  tailText,
  ensureVisibleBounds,
  TITLEBAR_HEIGHT,
  DESKTOP_VERSION,
  APP_NAME,
  DEFAULT_OPACITY,
  MIN_OPACITY,
  MAX_OPACITY,
} = shared;

test("桌面端版本与标题栏高度常量保持约定", () => {
  assert.equal(DESKTOP_VERSION, "0.1.3");
  assert.equal(APP_NAME, "CLI Server");
  assert.equal(TITLEBAR_HEIGHT, 44);
});

test("关闭窗口行为只接受 ask/tray/quit，旧偏好或脏数据回退为每次询问", () => {
  assert.equal(normalizeCloseAction("ask"), "ask");
  assert.equal(normalizeCloseAction("tray"), "tray");
  assert.equal(normalizeCloseAction("quit"), "quit");
  assert.equal(normalizeCloseAction(undefined), "ask");
  assert.equal(normalizeCloseAction(null), "ask");
  assert.equal(normalizeCloseAction("minimize"), "ask");
  assert.equal(normalizeCloseAction(1), "ask");
});

test("窗口透明度为 20–100 的整数百分比，默认 99，旧偏好缺失或脏值回退默认，已保存值不迁移", () => {
  assert.equal(DEFAULT_OPACITY, 99);
  assert.equal(MIN_OPACITY, 20);
  assert.equal(MAX_OPACITY, 100);
  assert.equal(normalizeOpacity(undefined), 99);
  assert.equal(normalizeOpacity(null), 99);
  assert.equal(normalizeOpacity(20), 20);
  assert.equal(normalizeOpacity(80), 80);
  assert.equal(normalizeOpacity(90), 90);
  assert.equal(normalizeOpacity(99), 99);
  assert.equal(normalizeOpacity(100), 100);
  for (const bad of [0, 19, 101, -1, 80.5, Number.NaN, Infinity, "80", {}]) {
    assert.equal(normalizeOpacity(bad), 99);
  }
});

test("旧版默认不透明度 80/90 一次性迁移到 99，新版显式设置保留", () => {
  assert.equal(PREFS_SCHEMA_VERSION, 2);
  assert.equal(migrateLegacyOpacity(80, 1), 99);
  assert.equal(migrateLegacyOpacity(90, 1), 99);
  assert.equal(migrateLegacyOpacity(80, undefined), 99);
  assert.equal(migrateLegacyOpacity(90, null), 99);
  assert.equal(migrateLegacyOpacity(60, 1), 60);
  assert.equal(migrateLegacyOpacity(65, 1), 65);
  assert.equal(migrateLegacyOpacity(98, 1), 98);
  assert.equal(migrateLegacyOpacity(99, 1), 99);
  assert.equal(migrateLegacyOpacity(100, 1), 100);
  // 新版（version 2）里用户主动选择的 80/90 不再迁移
  assert.equal(migrateLegacyOpacity(80, 2), 80);
  assert.equal(migrateLegacyOpacity(90, 2), 90);
  // 缺失/非法值仍回退默认 99
  assert.equal(migrateLegacyOpacity(undefined, 1), 99);
  assert.equal(migrateLegacyOpacity("bad", 1), 99);
  assert.equal(migrateLegacyOpacity(10, 1), 99);
});

test("打开路径参数：解析 --open-path <path> 与 --open-path=<path>，忽略其他参数", () => {
  assert.equal(OPEN_PATH_FLAG, "--open-path");
  assert.deepEqual(parseOpenPathArgs(["electron.exe", "desktop", "--open-path", "C:\\My Folder", "--disable-gpu"]), ["C:\\My Folder"]);
  assert.deepEqual(parseOpenPathArgs(["--open-path=E:\\a b\\c", "--open-path", "D:\\x"]), ["E:\\a b\\c", "D:\\x"]);
  assert.deepEqual(parseOpenPathArgs(["--open-path"]), []);
  assert.deepEqual(parseOpenPathArgs(["--open-path", "--other"]), []);
});

test("资源管理器右键菜单注册项：目录/背景/盘符/文件与参数引号安全", () => {
  const exe = "C:\\Program Files\\CLI Server\\cli-server-desktop.exe";
  const entries = buildExplorerContextMenuEntries(exe);
  assert.equal(CONTEXT_MENU_VERB, "CLIServer");
  assert.deepEqual(
    entries.map((entry) => entry.key),
    ["Directory\\shell\\CLIServer", "Directory\\Background\\shell\\CLIServer", "Drive\\shell\\CLIServer", "*\\shell\\CLIServer"],
  );
  assert.equal(entries[0].label, "使用 CLI Server 打开");
  assert.equal(entries[0].icon, `"${exe}",0`);
  assert.equal(entries[0].command, `"${exe}" --open-path "%1\\\\"`);
  assert.equal(entries[1].command, `"${exe}" --open-path "%V\\\\"`);
  assert.equal(entries[2].command, `"${exe}" --open-path "%1\\\\"`);
  assert.equal(entries[3].command, `"${exe}" --open-path "%1"`);
});

test("安装器退出请求：识别 --quit-request 与 --quit-request=值，普通参数不误判", () => {
  assert.equal(QUIT_REQUEST_FLAG, "--quit-request");
  assert.equal(isQuitRequestArg(["--disable-software-rasterizer", "--quit-request"]), true);
  assert.equal(isQuitRequestArg(["--quit-request=1"]), true);
  assert.equal(isQuitRequestArg(["--quit-request-other"]), false);
  assert.equal(isQuitRequestArg(["--no-sandbox", "cli-server-desktop.exe"]), false);
  assert.equal(isQuitRequestArg([]), false);
});

test("服务地址：省略协议默认 http，并规范为 origin", () => {
  assert.deepEqual(normalizeBrokerUrl("192.168.1.10:8848"), { ok: true, url: "http://192.168.1.10:8848" });
  assert.deepEqual(normalizeBrokerUrl("  http://Example.COM:8848/  "), { ok: true, url: "http://example.com:8848" });
  assert.deepEqual(normalizeBrokerUrl("https://broker.example"), { ok: true, url: "https://broker.example" });
  assert.deepEqual(normalizeBrokerUrl("http://[::1]:8848"), { ok: true, url: "http://[::1]:8848" });
  assert.deepEqual(normalizeBrokerUrl("localhost:9000"), { ok: true, url: "http://localhost:9000" });
});

test("服务地址：拒绝不支持的协议、凭据、路径、查询串和空白", () => {
  for (const bad of ["", "   ", "ftp://host:21", "file:///etc/passwd", "http://user:pass@host:8848", "http://host:8848/sub", "http://host:8848/?x=1", "http://host:8848/#a", "http://host:8848/a b"]) {
    const result = normalizeBrokerUrl(bad);
    assert.equal(result.ok, false, `应拒绝：${bad}`);
    assert.ok(result.error.length > 0);
  }
});

test("远程资料：名称与 token 去空白，校验必填与长度", () => {
  assert.deepEqual(normalizeProfileInput({ name: "  实验室主机  ", url: "10.0.0.8:8848", token: "  abc123  " }), {
    ok: true,
    value: { name: "实验室主机", url: "http://10.0.0.8:8848", token: "abc123" },
  });
  assert.equal(normalizeProfileInput({ name: "", url: "10.0.0.8", token: "x" }).ok, false);
  assert.equal(normalizeProfileInput({ name: "主机", url: "10.0.0.8", token: "" }).ok, false);
  assert.equal(normalizeProfileInput({ name: "主机", url: "10.0.0.8", token: "" }, { requireToken: false }).ok, true);
  assert.equal(normalizeProfileInput({ name: "主机", url: "10.0.0.8", token: "a b" }).ok, false);
  assert.equal(normalizeProfileInput({ name: "坏\n名字", url: "10.0.0.8", token: "x" }).ok, false);
  assert.equal(normalizeProfileInput({ name: "名".repeat(40), url: "10.0.0.8", token: "x" }).ok, true);
  assert.equal(normalizeProfileInput({ name: "名".repeat(41), url: "10.0.0.8", token: "x" }).ok, false);
  assert.equal(normalizeProfileInput({ name: "主机", url: "http://x/path", token: "x" }).error, "只填写服务根地址，例如 http://192.168.1.10:8848，不要带路径");
});

test("候选端口：上次端口优先、配置端口其次、去重补全端口段", () => {
  assert.deepEqual(candidatePorts([8851, 8848, 8851], 8848, 4), [8851, 8848, 8849, 8850]);
  assert.deepEqual(candidatePorts([undefined, null, 70000, 0, "8860"], 8848, 2), [8860, 8848, 8849]);
  assert.equal(candidatePorts([]).length, 20);
  assert.equal(new Set(candidatePorts([])).size, 20);
});

test("日志脱敏：擦除已知 token、启动打印与 Bearer/--token 参数", () => {
  const secret = "S3cr3tOperatorTokenValue123456";
  const text = [
    `CLI Server 已启动`,
    `  operator token: ${secret}`,
    `  agent    token: another-secret-value`,
    `Authorization: Bearer abcdefghijklmnop`,
    `mcp --token=zyxwvutsrq --url http://127.0.0.1:8848`,
    `real text ${secret} remains hidden`,
  ].join("\n");
  const out = redactSecrets(text, [secret]);
  assert.ok(!out.includes(secret));
  assert.ok(!out.includes("another-secret-value"));
  assert.ok(!out.includes("abcdefghijklmnop"));
  assert.ok(!out.includes("zyxwvutsrq"));
  assert.match(out, /operator token: \*\*\*/);
  assert.match(out, /agent\s+token: \*\*\*/);
  assert.match(out, /Bearer \*\*\*/);
  assert.match(out, /--token[= ]\*\*\*/);
  assert.match(out, /CLI Server 已启动/);
});

test("外部链接只放行 http/https/mailto", () => {
  assert.equal(isSafeExternalUrl("https://github.com/leafix-p/cli_server"), true);
  assert.equal(isSafeExternalUrl("http://127.0.0.1:8848/x"), true);
  assert.equal(isSafeExternalUrl("mailto:someone@example.com"), true);
  assert.equal(isSafeExternalUrl("file:///C:/Windows/System32/calc.exe"), false);
  assert.equal(isSafeExternalUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalUrl("cmd.exe /c whoami"), false);
  assert.equal(isSafeExternalUrl("not a url"), false);
});

test("日志尾部裁剪保留最后几行并限制长度", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line-${i}`).join("\n");
  const tail = tailText(lines, 5);
  assert.equal(tail, ["line-45", "line-46", "line-47", "line-48", "line-49"].join("\n"));
  assert.equal(tailText("x".repeat(50), 10, 12), "x".repeat(12));
  assert.equal(tailText("a\r\nb\n\n", 10), "a\nb");
});

test("字体偏好输入：去掉控制字符并压缩空白，空值表示使用默认字体", () => {
  assert.equal(normalizeFontInput("  Microsoft   YaHei UI \n"), "Microsoft YaHei UI");
  assert.equal(normalizeFontInput("JetBrains Mono,\tmonospace"), "JetBrains Mono, monospace");
  assert.equal(normalizeFontInput(undefined), "");
  assert.equal(normalizeFontInput(null), "");
  assert.equal(normalizeFontInput(" ".repeat(10)), "");
  assert.equal(normalizeFontInput("x".repeat(200)).length, 120);
  assert.deepEqual(normalizeFontPrefs({ ui: " Microsoft YaHei UI ", term: " Cascadia Mono " }), {
    ui: "Microsoft YaHei UI",
    term: "Cascadia Mono",
  });
  assert.deepEqual(normalizeFontPrefs({}), { ui: "", term: "" });
});

test("窗口位置恢复：首次居中、离屏回退、多屏负坐标保留、最小尺寸约束", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: -1920, y: 0, width: 1920, height: 1040 };
  const defaults = { width: 1440, height: 900 };
  const min = { width: 1024, height: 680 };
  assert.deepEqual(ensureVisibleBounds(undefined, [primary], defaults, min), { width: 1440, height: 900, x: 240, y: 70 });
  assert.deepEqual(ensureVisibleBounds({ x: 9000, y: 9000, width: 1200, height: 800 }, [primary], defaults, min), { width: 1200, height: 800, x: 360, y: 120 });
  assert.deepEqual(ensureVisibleBounds({ x: -1800, y: 50, width: 1300, height: 850 }, [primary, secondary], defaults, min), { x: -1800, y: 50, width: 1300, height: 850 });
  assert.deepEqual(ensureVisibleBounds({ x: 10, y: 10, width: 100, height: 100 }, [primary], defaults, min), { x: 10, y: 10, width: 1024, height: 680 });
  // 仅剩不到 160px 宽或 80px 高可见时视为离屏
  assert.deepEqual(ensureVisibleBounds({ x: 1770, y: 20, width: 1200, height: 800 }, [primary], defaults, min), { width: 1200, height: 800, x: 360, y: 120 });
  assert.deepEqual(ensureVisibleBounds({ x: 100, y: 1000, width: 1200, height: 800 }, [primary], defaults, min), { width: 1200, height: 800, x: 360, y: 120 });
});
