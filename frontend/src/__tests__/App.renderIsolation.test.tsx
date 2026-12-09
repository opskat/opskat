import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { useTerminalStore } from "../stores/terminalStore";
import { profiled } from "./renderCount";

// Children are stubs without store subscriptions, so a Profiler commit means App itself re-rendered.
const { stub } = vi.hoisted(() => ({ stub: (name: string) => () => <div data-testid={name} /> }));
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: stub("sidebar") }));
vi.mock("@/components/layout/AssetTree", () => ({ AssetTree: stub("asset-tree") }));
vi.mock("@/components/layout/MainPanel", () => ({ MainPanel: stub("main-panel") }));
vi.mock("@/components/ai/SideAssistantPanel", () => ({ SideAssistantPanel: stub("side-ai") }));
vi.mock("@/components/layout/WindowControls", () => ({ WindowControls: stub("window-controls") }));
vi.mock("@/components/layout/TopBar", () => ({ TopBar: stub("top-bar") }));
vi.mock("@/components/layout/LeftPanel", () => ({ LeftPanel: stub("left-panel") }));
vi.mock("@/components/layout/SideTabList", () => ({ SideTabList: stub("side-tab-list") }));
vi.mock("@/components/command/CommandPaletteDialog", () => ({ CommandPaletteDialog: stub("palette") }));
vi.mock("@/components/snippet/SnippetAssetDrawer", () => ({ SnippetAssetDrawer: stub("snippet") }));
vi.mock("@/components/ai/PermissionDialog", () => ({ PermissionDialog: stub("perm") }));
vi.mock("@/components/approval/OpsctlApprovalDialog", () => ({ OpsctlApprovalDialog: stub("appr") }));
vi.mock("@/components/approval/OpsctlMFADialog", () => ({ OpsctlMFADialog: stub("mfa") }));
vi.mock("@/components/settings/CommandReviewConfigErrorListener", () => ({
  CommandReviewConfigErrorListener: stub("cr"),
}));
vi.mock("@/components/ActiveTasksQuitDialog", () => ({ ActiveTasksQuitDialog: stub("quit") }));
vi.mock("@/extension", async (orig) => ({
  ...(await orig<object>()),
  ExtensionInstallConfirmDialog: stub("ext-install"),
}));
vi.mock("@/components/ErrorBoundary", () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/extension/init", () => ({ bootstrapExtensions: vi.fn(async () => {}) }));
vi.mock("../../wailsjs/runtime/runtime", () => ({
  EventsOn: vi.fn(() => () => {}),
  EventsEmit: vi.fn(),
  WindowToggleMaximise: vi.fn(),
}));

describe("App render isolation", () => {
  it("does not re-render when terminal sync state changes", async () => {
    const { tree, counter } = profiled(<App />);
    await act(async () => {
      render(tree);
    });
    const before = counter.commits;
    await act(async () => {
      useTerminalStore.setState({
        sessionSync: { s1: { enabled: true, cwd: "/tmp" } as never },
      });
    });
    expect(counter.commits).toBe(before);
  });

  describe("asset tree sidebar drag", () => {
    beforeEach(() => {
      localStorage.clear();
    });

    async function renderAndGrabHandle() {
      const { tree, counter } = profiled(<App />);
      await act(async () => {
        render(tree);
      });
      const wrapper = screen.getByTestId("asset-tree").parentElement as HTMLElement;
      const handle = wrapper.querySelector(".cursor-col-resize") as HTMLElement;
      return { counter, wrapper, handle };
    }

    async function drag(handle: HTMLElement, fromX: number, moves: number[]) {
      await act(async () => {
        fireEvent.mouseDown(handle, { clientX: fromX });
      });
      for (const x of moves) {
        await act(async () => {
          document.dispatchEvent(new MouseEvent("mousemove", { clientX: x }));
        });
      }
      await act(async () => {
        document.dispatchEvent(new MouseEvent("mouseup"));
      });
    }

    it("does not re-render App on every mousemove while dragging", async () => {
      const { counter, handle } = await renderAndGrabHandle();
      async function commitsDuring(moves: number[]) {
        const before = counter.commits;
        await drag(handle, 300, moves);
        return counter.commits - before;
      }
      // 先拖一次预热：首次按下会让 Provider 等外层组件各提交一次，与拖拽本身无关。
      await commitsDuring([301]);

      const oneMove = await commitsDuring([301]);
      // 60 次 mousemove：每次右移 1px，保持在 160–480 区间内。
      const sixtyMoves = await commitsDuring(Array.from({ length: 60 }, (_, i) => 301 + i));

      // 拖拽只在开始/结束时提交（切换拖拽遮罩、同步最终宽度），不随 mousemove 次数增长。
      expect(sixtyMoves).toBe(oneMove);
    });

    it("clamps the dragged width to 160–480 and persists it on release", async () => {
      const { wrapper, handle } = await renderAndGrabHandle();
      expect(wrapper.style.width).toBe("224px");

      await drag(handle, 300, [900]);
      expect(wrapper.style.width).toBe("480px");
      expect(localStorage.getItem("asset_tree_width")).toBe("480");

      await drag(handle, 300, [-500]);
      expect(wrapper.style.width).toBe("160px");
      expect(localStorage.getItem("asset_tree_width")).toBe("160");
    });

    it("does not animate width while dragging", async () => {
      const { wrapper, handle } = await renderAndGrabHandle();
      expect(wrapper.className).toContain("transition-[width]");

      await act(async () => {
        fireEvent.mouseDown(handle, { clientX: 300 });
      });
      expect(wrapper.className).not.toContain("transition-[width]");

      await act(async () => {
        document.dispatchEvent(new MouseEvent("mouseup"));
      });
      expect(wrapper.className).toContain("transition-[width]");
    });
  });
});
