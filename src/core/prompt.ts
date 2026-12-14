/**
 * 提示符检测：只在「行尾」匹配，避免把中间出现的 $ # > 误判。
 * 串口场景不可靠，调用方应优先使用 silence 条件。
 */
const PATTERNS: RegExp[] = [
  /(?:^|\n)PS [^\r\n]*?>\s*$/,
  /(?:^|\n)[A-Za-z]:\\[^\r\n]*?>\s*$/,
  /(?:^|\n)[^\r\n]*?[$#>]\s*$/,
];

export function detectPrompt(text: string): boolean {
  return PATTERNS.some((re) => re.test(text));
}
