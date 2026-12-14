import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "@/stores/tabStore";

const workspaceTab = (id: string, assetId: number, assetName: string): Tab => ({
  id,
  type: "terminal",
  label: assetName,
  meta: { type: "terminal", assetId, assetName, assetIcon: "", host: "192.0.2.10", port: 22, username: "root" },
});

/** 重新加载 store 模块：侧栏标签从 localStorage 恢复，等同于重启应用。 */
async function bootApp() {
  vi.resetModules();
  const { useAssetStore } = await import("@/stores/assetStore");
  const { useTabStore } = await import("@/stores/tabStore");
  const { useAIStore, setAIAutoLinkActiveTab } = await import("@/stores/aiStore");
  useAssetStore.setState({
    assets: [
      { ID: 10, Name: "web-01", Type: "ssh" },
      { ID: 20, Name: "web-02", Type: "ssh" },
    ] as never,
  });
  useTabStore.setState({
    tabs: [workspaceTab("t10", 10, "web-01"), workspaceTab("t20", 20, "web-02")],
    activeTabId: "t10",
  });
  return {
    ai: () => useAIStore.getState(),
    chat: () => useAIStore.getState().sidebarTabs[0],
    switchTo: (activeTabId: string) => useTabStore.setState({ activeTabId }),
    setAIAutoLinkActiveTab,
  };
}

describe("auto-link the active tab to a new chat", () => {
  beforeEach(() => localStorage.clear());

  it("is off until the user turns it on", async () => {
    const app = await bootApp();
    app.ai().openNewSidebarTab();
    app.switchTo("t20");
    expect(app.chat().linkedAssetId).toBeUndefined();

    app.setAIAutoLinkActiveTab(true);
    app.switchTo("t10");
    expect(app.chat().linkedAssetId).toBe(10);
  });

  it("keeps a cleared link cleared after a restart", async () => {
    let app = await bootApp();
    app.setAIAutoLinkActiveTab(true);
    app.ai().unbindSidebarTab(app.ai().openNewSidebarTab());

    app = await bootApp();
    app.switchTo("t20");
    expect(app.chat().linkedAssetId).toBeUndefined();
  });

  it("keeps a hand-picked link after a restart", async () => {
    let app = await bootApp();
    app.setAIAutoLinkActiveTab(true);
    app.ai().bindSidebarTab(app.ai().openNewSidebarTab(), { workspaceTabId: "t10" });

    app = await bootApp();
    app.switchTo("t20");
    expect(app.chat().linkedAssetId).toBe(10);
  });
});
