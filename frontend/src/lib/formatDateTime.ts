/** 把 ISO 时间（如 RFC3339 UTC）按本地时区格式化为 YYYY-MM-DD HH:mm，与语言无关。 */
export function formatLocalDateTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 返回按 locale 缓存 Intl.DateTimeFormat 的格式化函数，输出与同 locale、同 options 的
 * Date#toLocaleDateString / toLocaleString 逐字节一致。列表逐行格式化日期时用它：
 * toLocale*String 每次调用都新建一个格式器（WebKit 里约 77µs/次，复用格式器约 0.6µs）。
 * locale 省略时取运行时默认语言，与 toLocale*String(undefined, …) 相同。
 */
export function cachedDateTimeFormat(options: Intl.DateTimeFormatOptions): (date: Date, locale?: string) => string {
  const byLocale = new Map<string | undefined, Intl.DateTimeFormat>();
  return (date, locale) => {
    let formatter = byLocale.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, options);
      byLocale.set(locale, formatter);
    }
    return formatter.format(date);
  };
}
