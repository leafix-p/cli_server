/** 解析 DSH 固定形状的 YAML 模板（测试辅助，避免依赖未声明的第三方 YAML 库）。 */
export function parseDshYaml(text: string): any[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const scalar = (raw: string): unknown => {
    const v = raw.trim();
    if (v.startsWith('"')) {
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }
    if (v === "true") return true;
    if (v === "false") return false;
    return v;
  };
  const valueOf = (key: string): unknown => {
    const re = new RegExp(`^\\s+${key}:\\s*(.*)$`);
    for (const line of lines) {
      const match = re.exec(line);
      if (match) return scalar(match[1]!);
    }
    return undefined;
  };
  const idMatch = /^\s+- id:\s*(.+)$/m.exec(text);
  const nameMatch = /^\s+name:\s*(.+)$/m.exec(text);
  const args: unknown[] = [];
  const argsIndex = lines.findIndex((line) => /^\s+args:\s*$/.test(line));
  if (argsIndex >= 0) {
    for (let i = argsIndex + 1; i < lines.length; i++) {
      const match = /^\s+- (.+)$/.exec(lines[i]!);
      if (!match) break;
      args.push(scalar(match[1]!));
    }
  }
  return [
    {
      insert: [
        {
          id: idMatch ? scalar(idMatch[1]!) : undefined,
          name: nameMatch ? scalar(nameMatch[1]!) : undefined,
          config: {
            serverName: valueOf("serverName"),
            transport: valueOf("transport"),
            command: valueOf("command"),
            args,
            cwd: valueOf("cwd"),
            failOnStartupError: valueOf("failOnStartupError"),
          },
        },
      ],
    },
  ];
}
