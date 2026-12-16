import { describe, it, expect } from "vitest";
import {
  buildTemplatePayload,
  isLoopbackOrigin,
  normalizeBrokerUrl,
  resolveTemplateBrokerUrl,
  type TemplateFormState,
} from "../web/agents";

function form(overrides: Partial<TemplateFormState> = {}): TemplateFormState {
  return {
    target: "generic",
    transport: "http",
    transportsForTarget: ["stdio", "http"],
    urlMode: "custom",
    currentOrigin: "http://127.0.0.1:8848",
    customUrl: "",
    lanUrl: "http://192.168.50.20:8848",
    lanReason: "",
    serverName: "",
    sessionId: "",
    includeToken: false,
    token: null,
    ...overrides,
  };
}

describe("模板 broker 地址解析：局域网 / 自定义地址留空自动使用当前设备 IP", () => {
  it("局域网 / 自定义地址留空（含纯空白）时自动使用后端探测到的设备局域网地址，并归一化为 origin", () => {
    for (const customUrl of ["", "   ", "\t\n"]) {
      for (const lanUrl of ["http://192.168.50.20:8848", "http://192.168.50.20:8848/"]) {
        const built = buildTemplatePayload(form({ customUrl, lanUrl }));
        expect(built).toEqual({ ok: true, payload: { target: "generic", transport: "http", url: "http://192.168.50.20:8848" } });
      }
    }
    expect(resolveTemplateBrokerUrl(form({ customUrl: "  " }))).toEqual({ ok: true, url: "http://192.168.50.20:8848" });
  });

  it("stdio 模板同样支持局域网留空自动地址（保留 target/transport，不改变原有字段）", () => {
    const built = buildTemplatePayload(
      form({ target: "claude-desktop", transport: "stdio", transportsForTarget: ["stdio"], customUrl: "", lanUrl: "http://10.0.0.8:9000" }),
    );
    expect(built).toEqual({ ok: true, payload: { target: "claude-desktop", transport: "stdio", url: "http://10.0.0.8:9000" } });
  });

  it("手填自定义地址优先于自动探测地址；格式非法时明确报错而不是悄悄回退", () => {
    const custom = buildTemplatePayload(form({ customUrl: " http://192.168.1.77:9443/ " }));
    expect(custom).toEqual({ ok: true, payload: { target: "generic", transport: "http", url: "http://192.168.1.77:9443" } });

    const invalid = buildTemplatePayload(form({ customUrl: "http://192.168.1.77:9443/path" }));
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain("不要带路径");
      expect(invalid.field).toBe("agentsTplUrl");
    }
    const badScheme = resolveTemplateBrokerUrl(form({ customUrl: "ftp://192.168.1.77:9443" }));
    expect(badScheme.ok).toBe(false);
    if (!badScheme.ok) expect(badScheme.error).toContain("http://");
  });

  it("留空但后端没有可用局域网地址时返回可操作错误：带原因（如仅监听回环）或通用提示", () => {
    const reason = "服务仅监听本机地址 127.0.0.1，局域网不可访问；可用 --bind 0.0.0.0 启动";
    const built = buildTemplatePayload(form({ lanUrl: null, lanReason: reason }));
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.field).toBe("agentsTplUrl");
      expect(built.error).toContain("自动使用当前设备的局域网地址");
      expect(built.error).toContain(reason);
      expect(built.error).toContain("--bind 0.0.0.0");
      expect(built.error).toContain("手动填写");
    }

    const noDetected = resolveTemplateBrokerUrl(form({ lanUrl: null, lanReason: "未检测到可用的局域网 IPv4 地址" }));
    expect(noDetected.ok).toBe(false);
    if (!noDetected.ok) {
      expect(noDetected.error).toContain("未检测到可用的局域网 IPv4 地址");
      expect(noDetected.error).toContain("手动填写");
    }

    const headless = resolveTemplateBrokerUrl(form({ lanUrl: null, lanReason: "" }));
    expect(headless.ok).toBe(false);
    if (!headless.ok) expect(headless.error).toContain("未获取到 broker 的可用局域网地址");
  });

  it("当前访问地址模式保持原语义：显式使用当前 origin（即使它是回环地址，也不偷偷替换）", () => {
    expect(buildTemplatePayload(form({ urlMode: "current", currentOrigin: "http://127.0.0.1:8848" }))).toEqual({
      ok: true,
      payload: { target: "generic", transport: "http", url: "http://127.0.0.1:8848" },
    });
    expect(resolveTemplateBrokerUrl(form({ urlMode: "current", currentOrigin: "http://192.168.1.33:8848/" }))).toEqual({
      ok: true,
      url: "http://192.168.1.33:8848",
    });
  });

  it("isLoopbackOrigin 识别本机回环（localhost / 127.* / ::1），不把局域网/域名当回环", () => {
    for (const origin of [
      "http://localhost:8848",
      "https://localhost:8848",
      "http://LOCALHOST:8848/",
      "http://127.0.0.1:8848",
      "http://127.8.9.10:8848",
      "http://[::1]:8848",
    ]) {
      expect(isLoopbackOrigin(origin), origin).toBe(true);
    }
    for (const origin of ["http://192.168.1.33:8848", "http://10.0.0.5:8848", "http://broker.lan:8848", "not a url", "http://128.0.0.1:8848"]) {
      expect(isLoopbackOrigin(origin), origin).toBe(false);
    }
  });

  it("原有地址校验保持不变", () => {
    expect(normalizeBrokerUrl("http://192.168.1.10:8848/").ok).toBe(true);
    expect(normalizeBrokerUrl("http://user:pass@192.168.1.10:8848").ok).toBe(false);
    expect(normalizeBrokerUrl("http://192.168.1.10:8848?x=1").ok).toBe(false);
    expect(normalizeBrokerUrl("ftp://192.168.1.10:8848").ok).toBe(false);
    expect(normalizeBrokerUrl("").ok).toBe(false);
  });
});
