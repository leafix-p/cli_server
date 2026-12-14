import type { SessionRegistry } from "./registry";

/**
 * serialport 各平台绑定的字段略有差异；Windows 绑定在运行时还会带上 friendlyName
 * （例如 "USB-SERIAL CH340 (COM3)"），类型定义里没有，这里补上。
 */
export interface SerialPortInfo {
  path: string;
  manufacturer?: string | undefined;
  serialNumber?: string | undefined;
  pnpId?: string | undefined;
  locationId?: string | undefined;
  vendorId?: string | undefined;
  productId?: string | undefined;
  friendlyName?: string | undefined;
}

export interface PortView extends SerialPortInfo {
  /** 给人和 UI 看的名字，例如 "USB-SERIAL CH340 (COM3)" */
  label: string;
  /** 是否已被某个会话持有 */
  busy: boolean;
  sessionId: string | null;
}

export type PortLister = () => Promise<SerialPortInfo[]>;

/** 与 routes/sessions.ts 里的 deviceKey 保持同一格式。 */
export function deviceKeyOfPort(path: string): string {
  return `serial:${path}`;
}

/** COM3 应排在 COM11 前面，按自然序比较。 */
export function comparePortPaths(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** 默认枚举器：动态 import，测试里不加载原生绑定也能跑路由。 */
export const defaultPortLister: PortLister = async () => {
  const { SerialPort } = await import("serialport");
  const ports = (await SerialPort.list()) as unknown as SerialPortInfo[];
  return ports.map((p) => ({
    path: p.path,
    manufacturer: p.manufacturer,
    serialNumber: p.serialNumber,
    pnpId: p.pnpId,
    locationId: p.locationId,
    vendorId: p.vendorId,
    productId: p.productId,
    friendlyName: p.friendlyName,
  }));
};

/** 补上展示名与占用状态；registry 可省略（仅列举端口时不需要）。 */
export function toPortViews(
  ports: SerialPortInfo[],
  registry?: Pick<SessionRegistry, "findByDevice">,
): PortView[] {
  return [...ports]
    .sort((a, b) => comparePortPaths(a.path, b.path))
    .map((port) => {
      const holder = registry?.findByDevice(deviceKeyOfPort(port.path));
      const label =
        port.friendlyName?.trim() ||
        (port.manufacturer ? `${port.manufacturer} (${port.path})` : port.path);
      return {
        ...port,
        label,
        busy: holder !== undefined,
        sessionId: holder?.id ?? null,
      };
    });
}
