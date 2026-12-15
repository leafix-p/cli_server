import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildApp } from "../src/server/app";
import { ensureDefaultWorkdir } from "../src/core/workspace";
import {
  browseDirectories,
  candidateRoots,
  clearRootProbeCache,
  compareDirNames,
  createRootProbeCache,
  listRoots,
  resolveRequestedDir,
  ROOT_CACHE_TTL_MS,
  ROOT_PROBE_CONCURRENCY,
  type ListRootsOptions,
  type RootProbeCache,
} from "../src/server/routes/fs";

const TOKENS = { operator: "op", agent: "ag", viewer: "vw" };
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const dirsUrl = (p?: string) =>
  p === undefined ? "/api/v1/fs/dirs" : `/api/v1/fs/dirs?path=${encodeURIComponent(p)}`;

/** 临时树里的直接子目录，期望顺序：隐藏目录在前；大小写不敏感字母序；数字自然序。 */
const EXPECTED_NAMES = [".hidden", "apple", "Banana", "dir1", "dir2", "dir10", "Zoo"];

let app: FastifyInstance;
let tree = "";
let dataDir = "";
let tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  dataDir = await makeTemp("ttyhub-fs-data-");
  tree = await makeTemp("ttyhub-fs-tree-");
  // 真实建树：普通目录、隐藏目录、大小写混排、自然序目录、带子目录的目录，以及若干文件
  await mkdir(path.join(tree, ".hidden"));
  await mkdir(path.join(tree, "Zoo"));
  await mkdir(path.join(tree, "apple", "nested"), { recursive: true });
  await mkdir(path.join(tree, "Banana"));
  await mkdir(path.join(tree, "dir10"));
  await mkdir(path.join(tree, "dir2"));
  await mkdir(path.join(tree, "dir1"));
  await writeFile(path.join(tree, "aaa.txt"), "TOP-SECRET-FILE-CONTENT");
  await writeFile(path.join(tree, "0-first.txt"), "TOP-SECRET-FILE-CONTENT");
  await writeFile(path.join(tree, "Zoo", "inside.txt"), "TOP-SECRET-FILE-CONTENT");
  app = buildApp({ config: { tokens: TOKENS, dataDir } as any });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  clearRootProbeCache();
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("GET /api/v1/fs/dirs 本机目录浏览", () => {
  it("枚举真实目录树：只列直接子目录、自然排序、返回可再次查询的绝对路径", async () => {
    const r = await app.inject({ method: "GET", url: dirsUrl(tree), headers: as("op") });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.path).toBe(path.resolve(tree));
    expect(body.parent).toBe(path.dirname(path.resolve(tree)));
    expect(body.directories).toEqual(
      EXPECTED_NAMES.map((name) => ({ name, path: path.resolve(tree, name) })),
    );
    // 响应里只有目录名/路径，不带文件、更深层子目录或文件内容
    expect(r.body).not.toContain("aaa.txt");
    expect(r.body).not.toContain("0-first.txt");
    expect(r.body).not.toContain("inside.txt");
    expect(r.body).not.toContain("nested");
    expect(r.body).not.toContain("TOP-SECRET-FILE-CONTENT");

    // 用响应里返回的绝对路径再次查询：path/parent 正确，且还能继续向下浏览
    const apple = body.directories.find((d: { name: string }) => d.name === "apple");
    expect(path.isAbsolute(apple.path)).toBe(true);
    const again = await app.inject({ method: "GET", url: dirsUrl(apple.path), headers: as("op") });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      path: path.resolve(tree, "apple"),
      parent: path.resolve(tree),
      directories: [{ name: "nested", path: path.resolve(tree, "apple", "nested") }],
    });
  });

  it("目录名比较：大小写不敏感、数字自然序、同序时全序稳定", () => {
    expect(compareDirNames("dir2", "dir10")).toBeLessThan(0);
    expect(compareDirNames("dir10", "dir2")).toBeGreaterThan(0);
    expect(compareDirNames("apple", "Banana")).toBeLessThan(0);
    expect(compareDirNames("Banana", "apple")).toBeGreaterThan(0);
    expect(compareDirNames("Zoo", "apple")).toBeGreaterThan(0);
    // 任意初始顺序排出来都一样
    expect([...EXPECTED_NAMES].reverse().sort(compareDirNames)).toEqual(EXPECTED_NAMES);
    // 仅大小写不同：比较结果反对称且非 0，两种输入顺序排出来一致
    expect(compareDirNames("Alpha", "alpha")).toBeLessThan(0);
    expect(compareDirNames("alpha", "Alpha")).toBeGreaterThan(0);
    expect(["alpha", "Alpha"].sort(compareDirNames)).toEqual(["Alpha", "alpha"]);
    expect(["Alpha", "alpha"].sort(compareDirNames)).toEqual(["Alpha", "alpha"]);
  });

  it("文件系统根：parent 为 null，roots 给出可枚举根入口", async () => {
    const cwdRoot = path.parse(path.resolve(process.cwd())).root;
    const r = await app.inject({ method: "GET", url: dirsUrl(cwdRoot), headers: as("op") });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.path).toBe(cwdRoot);
    expect(body.parent).toBeNull();
    expect(Array.isArray(body.directories)).toBe(true);
    for (const d of body.directories as { name: string; path: string }[]) {
      expect(d.name).not.toContain("\\");
      expect(d.name).not.toContain("/");
      expect(d.path).toBe(path.resolve(cwdRoot, d.name));
    }
    if (process.platform === "win32") {
      expect(body.roots.length).toBeGreaterThan(0);
      for (const root of body.roots as { name: string; path: string }[]) {
        expect(root.name).toMatch(/^[A-Z]:$/);
        expect(root.path).toBe(`${root.name}\\`);
        expect(statSync(root.path).isDirectory()).toBe(true);
      }
      const drive = cwdRoot.slice(0, 2);
      expect(body.roots).toContainEqual({ name: drive, path: cwdRoot });
      const names = (body.roots as { name: string }[]).map((root) => root.name);
      expect(names).toEqual([...names].sort());
      expect(new Set(names).size).toBe(names.length);
    } else {
      expect(body.roots).toEqual([{ name: "/", path: "/" }]);
    }
  });

  it("缺省与空串回退项目根目录下的 tmp_cli，相对路径按默认工作目录解析并返回绝对路径", async () => {
    const cwd = ensureDefaultWorkdir();
    expect(cwd).toBe(path.join(path.resolve(process.cwd()), "tmp_cli"));
    for (const url of ["/api/v1/fs/dirs", "/api/v1/fs/dirs?path="]) {
      const r = await app.inject({ method: "GET", url, headers: as("op") });
      expect(r.statusCode).toBe(200);
      const body = r.json();
      expect(body.path).toBe(cwd);
      expect(body.parent).toBe(path.dirname(cwd));
      expect(statSync(body.path).isDirectory()).toBe(true);
    }

    // 相对路径按默认工作目录解析并规范化
    const rel = await mkdtemp(path.join(cwd, "ttyhub-fs-rel-"));
    try {
      await mkdir(path.join(rel, "nested", "leaf"), { recursive: true });
      const r = await app.inject({
        method: "GET",
        url: dirsUrl(`./${path.basename(rel)}/nested/../nested`),
        headers: as("op"),
      });
      expect(r.statusCode).toBe(200);
      const body = r.json();
      expect(path.isAbsolute(body.path)).toBe(true);
      expect(body.path).toBe(path.resolve(rel, "nested"));
      expect(body.parent).toBe(path.resolve(rel));
      expect(body.directories).toEqual([{ name: "leaf", path: path.resolve(rel, "nested", "leaf") }]);
    } finally {
      await rm(rel, { recursive: true, force: true });
    }
  });

  it("路径空白保真：仅缺省/null/空串回退 cwd，任何非空路径（含纯空白）原样保留不 trim", () => {
    const cwd = path.resolve(tree);
    expect(resolveRequestedDir(undefined, cwd)).toBe(cwd);
    expect(resolveRequestedDir(null, cwd)).toBe(cwd);
    expect(resolveRequestedDir("", cwd)).toBe(cwd);

    // 纯空白是非空路径：按字面相对 cwd 解析，不回退默认目录
    for (const blank of [" ", "  ", "   ", "\t"]) {
      expect(resolveRequestedDir(blank, cwd)).toBe(path.resolve(cwd, blank));
      expect(resolveRequestedDir(blank, cwd)).not.toBe(cwd);
    }
    // 前导/尾随/前后空格逐字符保留；绝对路径形式同样不回退、不裁剪
    for (const name of [" lead", "trail ", "trail  ", " both ", "   "]) {
      expect(resolveRequestedDir(name, cwd)).toBe(path.resolve(cwd, name));
      expect(resolveRequestedDir(path.resolve(cwd, name), cwd)).toBe(path.resolve(cwd, name));
    }
    // 带空格的相对路径仍相对 cwd 解析，空格不丢
    expect(resolveRequestedDir(" lead/trail ", cwd)).toBe(path.resolve(cwd, " lead/trail "));
    // NUL 校验保持
    expect(() => resolveRequestedDir("bad\0path", cwd)).toThrow(/路径不合法/);
    if (process.platform === "win32") {
      // 单独 "C:" 的根目录特例保持；带空格的 " c: " 不是特例，按字面相对路径保留
      expect(resolveRequestedDir("C:", cwd)).toBe("C:\\");
      expect(resolveRequestedDir(" c: ", cwd)).toBe(path.resolve(cwd, " c: "));
    }
  });

  it("前导/尾随/纯空白空格的真实目录：列表精确返回，按返回的 path 可再次打开", async () => {
    const spaces = await makeTemp("ttyhub-fs-spaces-");
    const names = [" lead", "trail ", "trail  ", " both ", "   ", "plain"];
    for (const name of names) await mkdir(path.join(spaces, name));

    const listed = await app.inject({ method: "GET", url: dirsUrl(spaces), headers: as("op") });
    expect(listed.statusCode).toBe(200);
    const body = listed.json();
    expect(body.path).toBe(path.resolve(spaces));
    expect(body.parent).toBe(path.dirname(path.resolve(spaces)));
    expect(body.directories).toHaveLength(names.length);
    expect(body.directories.map((d: { name: string }) => d.name).sort()).toEqual([...names].sort());

    for (const entry of body.directories as { name: string; path: string }[]) {
      expect(entry.path).toBe(path.resolve(spaces, entry.name));
      expect(path.isAbsolute(entry.path)).toBe(true);
      // 返回的 exact path 直接再次查询：含空白也原样保留，能打开的是同一个目录
      const again = await app.inject({ method: "GET", url: dirsUrl(entry.path), headers: as("op") });
      expect(again.statusCode).toBe(200);
      const reopened = again.json();
      expect(reopened.path).toBe(entry.path);
      expect(reopened.parent).toBe(path.resolve(spaces));
      expect(reopened.directories).toEqual([]);
    }

    // 纯空白查询相对 cwd 按字面解析：以临时目录为 cwd，应打开名为空白的目录而不是默认目录
    const viaWhitespace = await browseDirectories("   ", spaces);
    expect(viaWhitespace.path).toBe(path.resolve(spaces, "   "));
    expect(viaWhitespace.parent).toBe(path.resolve(spaces));
    expect(viaWhitespace.directories).toEqual([]);

    // HTTP 查询串解出的纯空白不再当默认目录：按字面解析为 <tmp_cli>/<两个空格>，不存在则报可读 400
    const cwd = ensureDefaultWorkdir();
    const blank = await app.inject({ method: "GET", url: "/api/v1/fs/dirs?path=%20%20", headers: as("op") });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().message).toContain(`目录不存在：${path.resolve(cwd, "  ")}`);
  });

  it("文件路径与不存在路径：返回可读的 400，不泄露堆栈、原始错误码或文件内容", async () => {
    const filePath = path.resolve(tree, "aaa.txt");
    const rf = await app.inject({ method: "GET", url: dirsUrl(filePath), headers: as("op") });
    expect(rf.statusCode).toBe(400);
    const ef = rf.json();
    expect(ef.code).toBe("BAD_REQUEST");
    expect(ef.message).toContain(`路径不是目录：${filePath}`);
    expect(ef.stack).toBeUndefined();
    expect(ef.detail).toBeUndefined();
    expect(rf.body).not.toContain("TOP-SECRET-FILE-CONTENT");
    expect(rf.body).not.toContain("ENOTDIR");
    expect(rf.body).not.toContain("\n    at ");

    const missing = path.resolve(tree, "missing", "deep");
    const rm = await app.inject({ method: "GET", url: dirsUrl(missing), headers: as("op") });
    expect(rm.statusCode).toBe(400);
    const em = rm.json();
    expect(em.code).toBe("BAD_REQUEST");
    expect(em.message).toContain(`目录不存在：${missing}`);
    expect(em.stack).toBeUndefined();
    expect(em.detail).toBeUndefined();
    expect(rm.body).not.toContain("ENOENT");
    expect(rm.body).not.toContain("\n    at ");
  });

  it("指向目录的链接可浏览，断开的坏条目只跳过自身、不拖垮整次枚举", async () => {
    const links = await makeTemp("ttyhub-fs-links-");
    const holder = path.join(links, "holder");
    const target = path.join(links, "target");
    const gone = path.join(links, "gone");
    await mkdir(holder);
    await mkdir(path.join(target, "inside-child"), { recursive: true });
    await mkdir(gone);
    await mkdir(path.join(holder, "plain"));
    // Windows 用目录联接（无需管理员权限），POSIX 用普通目录符号链接
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(target, path.join(holder, "linked"), linkType);
    await symlink(gone, path.join(holder, "broken"), linkType);
    await rm(gone, { recursive: true, force: true });

    const r = await app.inject({ method: "GET", url: dirsUrl(holder), headers: as("op") });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.path).toBe(path.resolve(holder));
    expect(body.directories).toEqual([
      { name: "linked", path: path.resolve(holder, "linked") },
      { name: "plain", path: path.resolve(holder, "plain") },
    ]);
    // 链接目录返回的绝对路径也能继续浏览到目标里的子目录
    const inner = await app.inject({
      method: "GET",
      url: dirsUrl(path.join(holder, "linked")),
      headers: as("op"),
    });
    expect(inner.statusCode).toBe(200);
    expect(inner.json().path).toBe(path.resolve(holder, "linked"));
    expect(inner.json().parent).toBe(path.resolve(holder));
    expect(inner.json().directories).toEqual([
      { name: "inside-child", path: path.resolve(holder, "linked", "inside-child") },
    ]);
  });

  it("权限：匿名 401、viewer 403、operator 与 agent 200；cookie 的 GET 不需要 CSRF", async () => {
    const existing = dirsUrl(tree);
    const missing = dirsUrl(path.resolve(tree, "no-such-dir"));

    const anon = await app.inject({ method: "GET", url: existing });
    expect(anon.statusCode).toBe(401);
    expect(anon.json()).toMatchObject({ code: "UNAUTHORIZED" });
    // 匿名与 viewer 在碰文件系统之前就被拒绝：不存在的路径也只会得到 401/403
    expect((await app.inject({ method: "GET", url: missing })).statusCode).toBe(401);

    const invalid = await app.inject({ method: "GET", url: existing, headers: as("wrong-token") });
    expect(invalid.statusCode).toBe(401);

    const viewer = await app.inject({ method: "GET", url: existing, headers: as("vw") });
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json()).toMatchObject({ code: "FORBIDDEN" });
    expect((await app.inject({ method: "GET", url: missing, headers: as("vw") })).statusCode).toBe(403);

    for (const token of ["op", "ag"]) {
      const ok = await app.inject({ method: "GET", url: existing, headers: as(token) });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().path).toBe(path.resolve(tree));
      expect(ok.json().directories.map((d: { name: string }) => d.name)).toEqual(EXPECTED_NAMES);
    }

    // 登录后的 cookie 会话：GET 不带 X-CSRF-Token 也能读取
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    expect(login.statusCode).toBe(200);
    const cookie = ([] as string[])
      .concat(login.headers["set-cookie"] ?? [])
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(cookie).toContain("ttyhub_session=");
    const viaCookie = await app.inject({ method: "GET", url: existing, headers: { cookie } });
    expect(viaCookie.statusCode).toBe(200);
    expect(viaCookie.json().path).toBe(path.resolve(tree));
  });

  it("根入口探测：吞掉错误、超时不阻塞、POSIX 固定返回 /", async () => {
    expect(candidateRoots("linux")).toEqual([{ name: "/", path: "/" }]);
    expect(candidateRoots("darwin")).toEqual([{ name: "/", path: "/" }]);
    const win = candidateRoots("win32");
    expect(win).toHaveLength(26);
    expect(win[0]).toEqual({ name: "A:", path: "A:\\" });
    expect(win[25]).toEqual({ name: "Z:", path: "Z:\\" });

    const started = Date.now();
    const roots = await listRoots({
      platform: "win32",
      timeoutMs: 40,
      probe: (root) => {
        if (root === "C:\\") return Promise.resolve(true);
        if (root === "D:\\") {
          return Promise.reject(Object.assign(new Error("raw os detail"), { code: "EPERM" }));
        }
        if (root === "E:\\") return new Promise<boolean>(() => {}); // 永不返回：必须被超时放弃
        return Promise.resolve(false);
      },
    });
    const elapsed = Date.now() - started;
    expect(roots).toEqual([{ name: "C:", path: "C:\\" }]);
    expect(elapsed).toBeLessThan(1000);

    let probed = 0;
    const posix = await listRoots({
      platform: "linux",
      probe: async () => {
        probed += 1;
        return false;
      },
    });
    expect(posix).toEqual([{ name: "/", path: "/" }]);
    expect(probed).toBe(0);
  });

  it("根探测缓存：成功/失败/超时在 TTL 内复用，过期后重探，可绕过且不污染默认缓存", async () => {
    const cache: RootProbeCache = createRootProbeCache();
    let now = 10_000;
    let dReachable = false;
    let calls: string[] = [];
    const probe = async (root: string): Promise<boolean> => {
      calls.push(root);
      if (root === "C:\\") return true;
      if (root === "D:\\") {
        if (!dReachable) throw Object.assign(new Error("raw denied detail"), { code: "EACCES" });
        return true;
      }
      if (root === "X:\\") return new Promise<boolean>(() => {}); // 永久挂起：超时记为失败并缓存
      return false;
    };
    const run = (extra: Partial<ListRootsOptions> = {}) =>
      listRoots({ platform: "win32", probe, cache, ttlMs: 5_000, now: () => now, timeoutMs: 30, ...extra });

    const first = await run();
    expect(first).toEqual([{ name: "C:", path: "C:\\" }]);
    expect(calls).toHaveLength(26);
    expect(new Set(calls).size).toBe(26);
    // 成功(C:)、抛错(D:)、超时(X:)、返回 false 的盘符全部写入缓存
    expect(cache.size).toBe(26);
    expect(cache.get("C:\\")).toEqual({ reachable: true, expiresAt: 15_000 });
    expect(cache.get("D:\\")).toEqual({ reachable: false, expiresAt: 15_000 });
    expect(cache.get("X:\\")).toEqual({ reachable: false, expiresAt: 15_000 });

    // TTL 内直接命中缓存，不再发起底层探测（即使 D: 现在已可访问也保持缓存的失败结果）
    calls = [];
    dReachable = true;
    now = 14_999;
    expect(await run()).toEqual([{ name: "C:", path: "C:\\" }]);
    expect(calls).toEqual([]);

    // 到达 expiresAt 即过期：重新探测全部盘符，拿到最新可访问根
    now = 15_000;
    expect(await run()).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "D:", path: "D:\\" },
    ]);
    expect(calls).toHaveLength(26);
    expect(cache.get("D:\\")).toEqual({ reachable: true, expiresAt: 20_000 });

    // 绕过方式：ttlMs: 0 或 cache: null；强制真实探测且不读写这份缓存
    calls = [];
    const beforeBypass = new Map(cache);
    expect(await run({ ttlMs: 0 })).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "D:", path: "D:\\" },
    ]);
    expect(calls).toHaveLength(26);
    expect(await run({ cache: null })).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "D:", path: "D:\\" },
    ]);
    expect(calls).toHaveLength(52);
    expect(cache).toEqual(beforeBypass);

    if (process.platform === "win32") {
      // 默认真实探测走进程级缓存；注入 probe 时不传 cache/ttl 也会绕过它，不同调用互不污染
      const real = await listRoots();
      const drive = path.parse(path.resolve(process.cwd())).root;
      expect(real).toContainEqual({ name: drive.slice(0, 2), path: drive });
      let injectedCalls = 0;
      const injected = await listRoots({
        platform: "win32",
        timeoutMs: 50,
        probe: async (root) => {
          injectedCalls += 1;
          return root === "A:\\";
        },
      });
      expect(injected).toEqual([{ name: "A:", path: "A:\\" }]);
      expect(injectedCalls).toBe(26);
    }
  });

  it("根探测并发受限：单次调用同时探测数不超过上限，结果仍按盘符顺序稳定返回", async () => {
    let active = 0;
    let maxActive = 0;
    const probed: string[] = [];
    const results = await listRoots({
      platform: "win32",
      timeoutMs: 1_000,
      concurrency: 4,
      probe: async (root) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        probed.push(root);
        try {
          await new Promise((resolve) => setTimeout(resolve, 3));
          return root === "C:\\" || root === "Q:\\" || root === "Z:\\";
        } finally {
          active -= 1;
        }
      },
    });
    expect(probed).toHaveLength(26);
    expect(new Set(probed).size).toBe(26);
    expect(maxActive).toBe(4);
    expect(results).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "Q:", path: "Q:\\" },
      { name: "Z:", path: "Z:\\" },
    ]);
    expect(ROOT_PROBE_CONCURRENCY).toBeGreaterThanOrEqual(4);
    expect(ROOT_PROBE_CONCURRENCY).toBeLessThanOrEqual(8);
    expect(ROOT_CACHE_TTL_MS).toBeGreaterThan(0);
    expect(ROOT_CACHE_TTL_MS).toBeLessThanOrEqual(10_000);
  });
});
