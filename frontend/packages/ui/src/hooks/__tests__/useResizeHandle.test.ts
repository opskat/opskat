import { afterEach, describe, expect, it } from "vitest";
import { act, render, renderHook } from "@testing-library/react";
import { createElement, useRef } from "react";
import type React from "react";
import { useResizeHandle } from "../useResizeHandle";

function mouseDownAt(clientX: number) {
  return { preventDefault() {}, clientX, clientY: 0 } as unknown as React.MouseEvent;
}

describe("useResizeHandle", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("follows a shrinking maxSize and restores the stored size when it grows back", () => {
    localStorage.setItem("panel_width", "1200");
    const { result, rerender } = renderHook(
      ({ maxSize }) => useResizeHandle({ defaultSize: 360, minSize: 280, maxSize, storageKey: "panel_width" }),
      { initialProps: { maxSize: 2000 } }
    );
    expect(result.current.size).toBe(1200);

    rerender({ maxSize: 600 });
    expect(result.current.size).toBe(600);

    rerender({ maxSize: 2000 });
    expect(result.current.size).toBe(1200);
  });

  it("starts a drag from the displayed size after maxSize shrank, not from the stored one", () => {
    localStorage.setItem("panel_width", "1200");
    const { result, rerender } = renderHook(
      ({ maxSize }) =>
        useResizeHandle({ defaultSize: 360, minSize: 280, maxSize, reverse: true, storageKey: "panel_width" }),
      { initialProps: { maxSize: 2000 } }
    );
    rerender({ maxSize: 600 });

    act(() => {
      result.current.handleMouseDown(mouseDownAt(1000));
    });
    act(() => {
      document.dispatchEvent(new MouseEvent("mousemove", { clientX: 1100 }));
    });
    act(() => {
      document.dispatchEvent(new MouseEvent("mouseup"));
    });

    expect(result.current.size).toBe(500);
    expect(localStorage.getItem("panel_width")).toBe("500");
  });

  it("hands the element back to React's width after a press-and-release without moving", () => {
    localStorage.setItem("panel_width", "300");
    let handleMouseDown: (e: React.MouseEvent) => void = () => {};
    function Panel() {
      const ref = useRef<HTMLDivElement>(null);
      const handle = useResizeHandle({
        defaultSize: 224,
        minSize: 160,
        maxSize: 480,
        storageKey: "panel_width",
        targetRef: ref,
      });
      handleMouseDown = handle.handleMouseDown;
      return createElement("div", { ref, "data-testid": "panel", style: { width: handle.size } });
    }
    const { getByTestId } = render(createElement(Panel));

    act(() => {
      handleMouseDown(mouseDownAt(300));
    });
    act(() => {
      document.dispatchEvent(new MouseEvent("mouseup"));
    });

    expect(getByTestId("panel").style.width).toBe("300px");
  });
});
