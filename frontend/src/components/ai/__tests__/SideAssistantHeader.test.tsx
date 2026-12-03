import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { SideAssistantHeader } from "../SideAssistantHeader";

describe("SideAssistantHeader", () => {
  it("hides collapse button by default (when TopBar is visible) and uses Maximize2 with no duplicate title attributes", () => {
    render(
      <SideAssistantHeader
        onToggleCollapse={vi.fn()}
        onOpenHistory={vi.fn()}
        onNewChat={vi.fn()}
        onPromoteToTab={vi.fn()}
        canPromote={true}
      />
    );

    const historyBtn = screen.getByRole("button", { name: "ai.sidebar.history" });
    const promoteBtn = screen.getByRole("button", { name: "ai.sidebar.promoteToTab" });
    const newChatBtn = screen.getByRole("button", { name: "ai.sidebar.newChat" });

    expect(screen.queryByRole("button", { name: "ai.sidebar.collapse" })).toBeNull();

    for (const btn of [historyBtn, promoteBtn, newChatBtn]) {
      expect(btn).not.toHaveAttribute("title");
    }

    expect(promoteBtn.querySelector("svg.lucide-maximize-2, svg.lucide-maximize2")).not.toBeNull();
    expect(promoteBtn.querySelector("svg.lucide-arrow-up-right")).toBeNull();
  });

  it("renders collapse button with PanelRightClose icon and no title attribute when showCollapse is true", () => {
    render(
      <SideAssistantHeader
        onToggleCollapse={vi.fn()}
        onOpenHistory={vi.fn()}
        onNewChat={vi.fn()}
        onPromoteToTab={vi.fn()}
        canPromote={true}
        showCollapse={true}
      />
    );

    const collapseBtn = screen.getByRole("button", { name: "ai.sidebar.collapse" });
    expect(collapseBtn).not.toHaveAttribute("title");
    expect(collapseBtn.querySelector("svg.lucide-panel-right-close")).not.toBeNull();
    expect(collapseBtn.querySelector("svg.lucide-panel-right-open")).toBeNull();
  });
});
