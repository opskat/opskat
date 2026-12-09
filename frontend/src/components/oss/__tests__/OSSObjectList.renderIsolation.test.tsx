import type { ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { OSSObjectList } from "../OSSObjectList";
import type { oss_svc } from "../../../../wailsjs/go/models";

// 每个对象行恰好渲染一个 Checkbox,数它的渲染次数就是数对象行的渲染次数。
const { checkboxRenders } = vi.hoisted(() => ({ checkboxRenders: { count: 0 } }));
vi.mock("@opskat/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opskat/ui")>();
  const Checkbox = (props: ComponentProps<typeof actual.Checkbox>) => {
    checkboxRenders.count += 1;
    return <actual.Checkbox {...props} />;
  };
  return { ...actual, Checkbox };
});

function obj(key: string): oss_svc.ObjectItem {
  return {
    key,
    size: 1,
    lastModified: 1751811127,
    etag: "",
    storageClass: "STANDARD",
    contentType: "",
    isPrefix: false,
  } as oss_svc.ObjectItem;
}

function objectsOf(n: number) {
  return Array.from({ length: n }, (_, i) => obj(`docs/f${i}.txt`));
}

// 父组件(OSSBrowserPanel)每次渲染都会传入新的内联回调;这里每次都造一组新的来模拟它。
function freshProps(objects: oss_svc.ObjectItem[], selection: Set<string>, focusedKey: string | null) {
  return {
    prefixes: ["docs/sub/"],
    objects,
    selection,
    focusedKey,
    loading: false,
    error: null,
    onRetry: () => {},
    loadingPage: false,
    truncated: true,
    onNavigatePrefix: () => {},
    onToggleSelect: () => {},
    onFocusObject: () => {},
    onScrollNearBottom: () => {},
    onDownload: () => {},
    onDownloadFolder: () => {},
  };
}

describe("OSSObjectList render isolation", () => {
  beforeEach(() => {
    checkboxRenders.count = 0;
  });

  it.each([50, 400])("checking one of %i objects re-renders only that row", (n) => {
    const objects = objectsOf(n);
    const { rerender } = render(<OSSObjectList {...freshProps(objects, new Set(), null)} />);
    expect(checkboxRenders.count).toBe(n);

    checkboxRenders.count = 0;
    act(() => {
      rerender(<OSSObjectList {...freshProps(objects, new Set(["docs/f7.txt"]), null)} />);
    });
    expect(checkboxRenders.count).toBeLessThanOrEqual(1);
    expect(screen.getByTestId("oss-select-docs/f7.txt")).toHaveAttribute("data-state", "checked");
  });

  it.each([50, 400])("moving the focus among %i objects re-renders only the two affected rows", (n) => {
    const objects = objectsOf(n);
    const { rerender } = render(<OSSObjectList {...freshProps(objects, new Set(), "docs/f1.txt")} />);

    checkboxRenders.count = 0;
    act(() => {
      rerender(<OSSObjectList {...freshProps(objects, new Set(), "docs/f2.txt")} />);
    });
    expect(checkboxRenders.count).toBeLessThanOrEqual(2);
    expect(screen.getByTestId("oss-object-docs/f2.txt").className.split(/\s+/)).toContain("bg-accent");
    expect(screen.getByTestId("oss-object-docs/f1.txt").className.split(/\s+/)).not.toContain("bg-accent");
  });

  it("rows that were not re-rendered still call the latest callbacks and see the latest selection", () => {
    const objects = objectsOf(3);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { rerender } = render(<OSSObjectList {...freshProps(objects, new Set(), null)} />);

    const latest = {
      ...freshProps(objects, new Set(["docs/f0.txt", "docs/f2.txt"]), null),
      onToggleSelect: vi.fn(),
      onFocusObject: vi.fn(),
      onDownload: vi.fn(),
      onNavigatePrefix: vi.fn(),
      onDownloadFolder: vi.fn(),
    };
    rerender(<OSSObjectList {...latest} />);

    fireEvent.click(screen.getByTestId("oss-select-docs/f1.txt"));
    expect(latest.onToggleSelect).toHaveBeenCalledWith("docs/f1.txt");
    fireEvent.click(screen.getByTestId("oss-object-docs/f1.txt"));
    expect(latest.onFocusObject).toHaveBeenCalledWith("docs/f1.txt");
    fireEvent.click(screen.getByTestId("oss-download-docs/f1.txt"));
    expect(latest.onDownload).toHaveBeenCalledWith("docs/f1.txt");
    fireEvent.doubleClick(screen.getByTestId("oss-folder-docs/sub/"));
    expect(latest.onNavigatePrefix).toHaveBeenCalledWith("docs/sub/");
    fireEvent.click(screen.getByTestId("oss-download-docs/sub/"));
    expect(latest.onDownloadFolder).toHaveBeenCalledWith("docs/sub/");
    fireEvent.keyDown(screen.getByTestId("oss-object-docs/f1.txt"), { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith("docs/f0.txt\ndocs/f2.txt");
  });
});
