import { describe, it, expect } from "vitest";
import { hostnameOfHostHeader, rankLanAddresses, resolveLanUrl } from "../src/server/network";

function iface(name: string, address: string, internal = false): any {
  return {
    name,
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

const SAMPLE = {
  "VMware Network Adapter VMnet8": [iface("VMware Network Adapter VMnet8", "192.168.48.1")],
  "vEthernet (Default Switch)": [iface("vEthernet (Default Switch)", "172.26.240.1")],
  Mihomo: [iface("Mihomo", "198.18.0.1")],
  以太网: [iface("以太网", "192.168.1.10"), iface("以太网", "fe80::1")],
  Loopback: [iface("Loopback", "127.0.0.1", true)],
  APIPA: [iface("APIPA", "169.254.10.20")],
};

describe("局域网地址探测", () => {
  it("优先实体网卡的私有 IPv4，虚拟网卡、代理网段、回环与链路本地不排在最前", () => {
    const ranked = rankLanAddresses(SAMPLE as any);
    expect(ranked[0]).toMatchObject({ name: "以太网", address: "192.168.1.10" });
    expect(ranked.map((item) => item.address)).not.toContain("127.0.0.1");
    expect(ranked.map((item) => item.address)).not.toContain("169.254.10.20");
    expect(ranked.map((item) => item.address)).not.toContain("fe80::1");
  });

  it("Host 头解析兼容端口与 IPv6", () => {
    expect(hostnameOfHostHeader("192.168.1.50:8848")).toBe("192.168.1.50");
    expect(hostnameOfHostHeader("localhost:8848")).toBe("localhost");
    expect(hostnameOfHostHeader("[::1]:8848")).toBe("::1");
    expect(hostnameOfHostHeader("192.168.1.50")).toBe("192.168.1.50");
  });

  it("通配监听：本机 Host 回退到网卡探测；局域网 Host 原样沿用；具体地址直接使用", () => {
    const probed = resolveLanUrl({ bind: "0.0.0.0", port: 8848, hostHeader: "127.0.0.1:8848", interfaces: SAMPLE as any });
    expect(probed).toMatchObject({ available: true, url: "http://192.168.1.10:8848" });
    if (probed.available) expect(probed.addresses[0]).toBe("http://192.168.1.10:8848");

    const fromLan = resolveLanUrl({ bind: "0.0.0.0", port: 8848, hostHeader: "192.168.1.50:8848", interfaces: SAMPLE as any });
    expect(fromLan).toMatchObject({ available: true, url: "http://192.168.1.50:8848" });

    const specific = resolveLanUrl({ bind: "192.168.1.10", port: 9000, hostHeader: "127.0.0.1:9000", interfaces: {} });
    expect(specific).toMatchObject({ available: true, url: "http://192.168.1.10:9000" });
  });

  it("仅监听回环或没有可用网卡时明确标记不可用并给出原因", () => {
    for (const bind of ["127.0.0.1", "localhost", "::1"]) {
      const res = resolveLanUrl({ bind, port: 8848, hostHeader: "127.0.0.1:8848", interfaces: SAMPLE as any });
      expect(res.available).toBe(false);
      if (!res.available) expect(res.reason).toContain("仅监听本机地址");
    }
    const none = resolveLanUrl({ bind: "0.0.0.0", port: 8848, hostHeader: "localhost:8848", interfaces: {} });
    expect(none.available).toBe(false);
    if (!none.available) expect(none.reason).toContain("未检测到");
  });
});
