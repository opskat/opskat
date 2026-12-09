import { describe, it, expect, vi, afterEach } from "vitest";
import { cachedDateTimeFormat, formatLocalDateTime } from "../formatDateTime";

describe("formatLocalDateTime", () => {
  it("formats an ISO timestamp as YYYY-MM-DD HH:mm in the local time zone", () => {
    const local = new Date(2026, 10, 7, 9, 5, 30);
    expect(formatLocalDateTime(local.toISOString())).toBe("2026-11-07 09:05");
    expect(formatLocalDateTime(new Date(2026, 0, 31, 23, 59).toISOString())).toBe("2026-01-31 23:59");
  });
});

const locales = [undefined, "en", "en-US", "zh-CN", "de-DE", "ja-JP", "ar-EG"];
const dates = [
  new Date(2026, 0, 1, 0, 0, 0),
  new Date(2026, 11, 31, 23, 59, 59),
  new Date(2025, 6, 6, 14, 12, 7),
  new Date(1751811127 * 1000),
  new Date(0),
];

describe("cachedDateTimeFormat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("formats exactly like Date#toLocaleDateString with the same locale and options", () => {
    const options: Intl.DateTimeFormatOptions = { month: "2-digit", day: "2-digit" };
    const format = cachedDateTimeFormat(options);
    for (const locale of locales) {
      for (const date of dates) {
        expect(format(date, locale)).toBe(date.toLocaleDateString(locale, options));
      }
    }
  });

  it("builds one formatter per locale no matter how many dates it formats", () => {
    const format = cachedDateTimeFormat({ month: "2-digit", day: "2-digit" });
    const Real = Intl.DateTimeFormat;
    const ctor = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
    ) {
      return new Real(...args);
    });
    for (let i = 0; i < 100; i++) {
      format(new Date(i * 86_400_000));
      format(new Date(i * 86_400_000), "zh-CN");
    }
    expect(ctor).toHaveBeenCalledTimes(2);
  });
});
