import os from "node:os";

export interface LanAddress {
  name: string;
  address: string;
  score: number;
}

const VIRTUAL_IFACE =
  /(vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|^br-|veth|virbr|tailscale|zerotier|mihomo|clash|sing-box|wintun|wireguard|^wg\d*|openvpn|^utun\d*|^tun\d*|^tap\d*|^ppp\d*|^vti\d*|nordlynx|^zt[a-z0-9]+|npcap|loopback|bluetooth|蓝牙)/i;
const PHYSICAL_LIKE_IFACE =
  /(^|[\s_-])(ethernet|wi-?fi|wlan|wireless)|\b(eth\d+|wl\w*\d+|ww\w*\d+|en[opsx]\w*\d+)\b|^\s*(en|wl|ww)\w*\d+\s*$|以太网|无线|本地连接/i;

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isBenchmarkIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 198 && (b === 18 || b === 19);
}

/**
 * 收集并排序可用于局域网访问的 IPv4 地址：
 * 跳过内部回环与 169.254 链路本地地址；实体网卡、私有网段优先，常见虚拟网卡/VPN/代理网段靠后。
 */
export function rankLanAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanAddress[] {
  const result: LanAddress[] = [];
  let order = 0;
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (entry.internal) continue;
      const address = entry.address;
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) continue;
      if (address.startsWith("169.254.") || address === "0.0.0.0") continue;
      let score = 0;
      if (isPrivateIPv4(address)) score += 20;
      else if (isBenchmarkIPv4(address)) score -= 20;
      else score += 5;
      if (PHYSICAL_LIKE_IFACE.test(name)) score += 30;
      if (VIRTUAL_IFACE.test(name)) score -= 100;
      result.push({ name, address, score: score * 10000 - order });
      order += 1;
    }
  }
  return result
    .sort((a, b) => b.score - a.score)
    .map((item, index) => ({ name: item.name, address: item.address, score: 1000 - index }));
}

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

/** 从 Host 头里去掉端口，返回主机名（兼容 IPv6 方括号）。 */
export function hostnameOfHostHeader(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(1, end) : trimmed;
  }
  // 未加方括号的裸 IPv6（如 bind 配置里的 ::1）没有端口可拆
  if (trimmed.indexOf(":") !== trimmed.lastIndexOf(":")) return trimmed;
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(trimmed.slice(idx + 1))) return trimmed.slice(0, idx);
  return trimmed;
}

export function isLoopbackHost(host: string): boolean {
  const h = hostnameOfHostHeader(host).toLowerCase();
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || h.startsWith("127.");
}

export function isWildcardBind(bind: string): boolean {
  const b = bind.trim();
  return b === "" || b === "0.0.0.0" || b === "::" || b === "[::]";
}

export type LanResolution =
  | { available: true; url: string; addresses: string[] }
  | { available: false; url: null; addresses: string[]; reason: string };

/**
 * 计算局域网 MCP 配置使用的地址：
 * - 只监听回环：不可用；
 * - 监听具体非回环地址：使用该地址；
 * - 监听通配地址：优先沿用浏览器访问时使用的非回环 Host，否则从网卡探测。
 */
export function resolveLanUrl(options: {
  bind: string;
  port: number;
  hostHeader?: string;
  protocol?: string;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}): LanResolution {
  const { bind, port } = options;
  const addresses = rankLanAddresses(options.interfaces).map((item) => `http://${item.address}:${port}`);
  if (isLoopbackHost(bind)) {
    return {
      available: false,
      url: null,
      addresses: [],
      reason: `服务仅监听本机地址 ${bind}，局域网不可访问；可用 --bind 0.0.0.0 启动`,
    };
  }
  if (!isWildcardBind(bind)) {
    const url = `http://${formatHostForUrl(bind)}:${port}`;
    return { available: true, url, addresses: addresses.length > 0 ? addresses : [url] };
  }
  const hostHeader = options.hostHeader?.trim() ?? "";
  if (hostHeader && !isLoopbackHost(hostHeader)) {
    const scheme = options.protocol === "https" ? "https" : "http";
    const url = `${scheme}://${hostHeader}`;
    return { available: true, url, addresses: addresses.includes(url) ? addresses : [url, ...addresses] };
  }
  if (addresses.length > 0) {
    return { available: true, url: addresses[0]!, addresses };
  }
  return { available: false, url: null, addresses: [], reason: "未检测到可用的局域网 IPv4 地址" };
}
