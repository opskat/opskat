import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { SideAssistantPanel } from "../SideAssistantPanel";
import { useAIStore } from "@/stores/aiStore";
import { useTabStore } from "@/stores/tabStore";

const mockUseFullscreen = vi.fn(() => false);
vi.mock("@/hooks/useFullscreen", () => ({
  useFullscreen: () => mockUseFullscreen(),
}));

describe("SideAssistantPanel layout and resize", () => {
  beforeEach(() => {
    localStorage.clear();
    mockUseFullscreen.mockReturnValue(false);
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAIStore.setState({
      configured: true,
      conversations: [],
      conversationMessages: {},
      conversationStreaming: {},
      sidebarTabs: [
        {
          id: "t1",
          conversationId: 1,
          title: "测试会话",
          createdAt: 1,
          uiState: { inputDraft: { content: "" }, scrollTop: 0, editTarget: null },
        },
      ],
      activeSidebarTabId: "t1",
      tabStates: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("does not render the top drag spacer or header collapse button when topBarHidden is false (default)", () => {
    const { container } = render(<SideAssistantPanel collapsed={false} onToggle={vi.fn()} />);
    expect(container.querySelector('[style*="--wails-draggable"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "ai.sidebar.collapse" })).toBeNull();
  });

  it("renders the h-8 top drag spacer and PanelRightClose collapse button when topBarHidden is true and not fullscreen", () => {
    const { container } = render(<SideAssistantPanel collapsed={false} onToggle={vi.fn()} topBarHidden={true} />);
    const spacer = container.querySelector('[style*="--wails-draggable"]');
    expect(spacer).not.toBeNull();
    expect(spacer?.className).toContain("h-8");
    const collapseBtn = screen.getByRole("button", { name: "ai.sidebar.collapse" });
    expect(collapseBtn.querySelector("svg.lucide-panel-right-close")).not.toBeNull();
  });

  it("does not render the top drag spacer when topBarHidden is true but fullscreen is active", () => {
    mockUseFullscreen.mockReturnValue(true);
    const { container } = render(<SideAssistantPanel collapsed={false} onToggle={vi.fn()} topBarHidden={true} />);
    expect(container.querySelector('[style*="--wails-draggable"]')).toBeNull();
  });

  it("disables width transition during resize drag and restores it on mouseup", () => {
    const { container } = render(<SideAssistantPanel collapsed={false} onToggle={vi.fn()} />);
    const outer = container.firstElementChild as HTMLElement;
    const inner = outer.firstElementChild as HTMLElement;
    const handle = inner.querySelector(".cursor-col-resize") as HTMLElement;

    expect(outer.className).toContain("transition-[width]");
    expect(outer.className).toContain("duration-200");
    // Expanded inner container follows outer width via w-full without fixed inline width
    expect(inner.className).toContain("w-full");
    expect(inner.style.width).toBe("");

    fireEvent.mouseDown(handle, { clientX: 500 });
    expect(outer.className).not.toContain("transition-[width]");
    expect(outer.className).not.toContain("duration-200");

    fireEvent.mouseUp(document);
    expect(outer.className).toContain("transition-[width]");
    expect(outer.className).toContain("duration-200");
  });

  it("preserves fixed inner width while collapsed so content slides out without squishing", () => {
    const { container } = render(<SideAssistantPanel collapsed={true} onToggle={vi.fn()} />);
    const outer = container.firstElementChild as HTMLElement;
    const inner = outer.firstElementChild as HTMLElement;

    expect(outer.style.width).toBe("0px");
    expect(inner.style.width).toBe("360px");
  });
});
