import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { asset_entity, snippet_entity, snippet_svc } from "../../wailsjs/go/models";
import { useTabStore } from "../stores/tabStore";
import { useSettingsUiStore } from "../stores/settingsUiStore";
import { useAssetStore } from "../stores/assetStore";
import { useRecentAssetStore } from "../stores/recentAssetStore";
import { useSnippetStore } from "../stores/snippetStore";
import { CommandPalette } from "../components/command/CommandPalette";
import * as openAssetDefaultModule from "../lib/openAssetDefault";
import { ListSnippets, ListSnippetCategories } from "../../wailsjs/go/extension/Extension";
import { runSnippetOnAsset } from "../components/snippet/snippetRun";

// Keep the real runnable helpers; stub only the side-effecting runner.
vi.mock("../components/snippet/snippetRun", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/snippet/snippetRun")>();
  return { ...actual, runSnippetOnAsset: vi.fn() };
});

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function makeAsset(id: number, name: string, type = "ssh"): asset_entity.Asset {
  return new asset_entity.Asset({
    ID: id,
    Name: name,
    Type: type,
    GroupID: 0,
    Icon: "",
    Tags: "",
    Description: "",
    Config: "",
    CmdPolicy: "",
    SortOrder: 0,
    sshTunnelId: 0,
    Status: 1,
    Createtime: 0,
    Updatetime: 0,
  });
}

function makeTerminalTab(id: string, label: string, assetId: number) {
  return {
    id,
    type: "terminal" as const,
    label,
    icon: "",
    meta: {
      type: "terminal" as const,
      assetId,
      assetName: label,
      assetIcon: "",
      host: "10.0.0.1",
      port: 22,
      username: "root",
    },
  };
}

function makeAITab(id: string, label: string) {
  return {
    id,
    type: "ai" as const,
    label,
    meta: {
      type: "ai" as const,
      conversationId: null,
      title: label,
    },
  };
}

function makeSnippet(id: number, name: string, category: string, description = ""): snippet_entity.Snippet {
  return new snippet_entity.Snippet({
    ID: id,
    Name: name,
    Category: category,
    Content: `run ${name}`,
    Description: description,
    Source: "user",
  });
}

function makeCategory(id: string, assetType: string): snippet_svc.Category {
  return { id, assetType, label: id.toUpperCase(), source: "builtin" } as snippet_svc.Category;
}

function makePageTab(id: string, pageId: string) {
  return {
    id,
    type: "page" as const,
    label: pageId,
    icon: "",
    meta: {
      type: "page" as const,
      pageId,
    },
  };
}

const onConnectAsset = vi.fn();
const onClose = vi.fn();

function renderPalette(open: boolean) {
  return render(<CommandPalette open={open} onClose={onClose} onConnectAsset={onConnectAsset} />);
}

// ──────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────

describe("CommandPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useAssetStore.setState({ assets: [], groups: [] });
    useRecentAssetStore.setState({ recentIds: [] });
    useSnippetStore.setState({ all: [], categories: [], runTarget: null });
    vi.mocked(ListSnippets).mockResolvedValue([]);
    vi.mocked(ListSnippetCategories).mockResolvedValue([]);
    vi.mocked(runSnippetOnAsset).mockResolvedValue(undefined);
  });

  // 1. Closed dialog renders nothing observable
  it("closed: renders nothing observable", () => {
    renderPalette(false);
    // Input should not be visible when closed
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  // 2. Open + empty query: shows opened section listing all tabs + recent section listing recent assets minus already-opened
  it("open + empty query: shows opened tabs and recent assets (deduped)", () => {
    const asset1 = makeAsset(1, "Server A");
    const asset2 = makeAsset(2, "Server B");
    const asset3 = makeAsset(3, "Server C");

    // Set up 2 open tabs (tab 1 references asset 1)
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    const tab2 = makeAITab("tab-ai", "AI Session");
    useTabStore.setState({ tabs: [tab1, tab2], activeTabId: null });

    // Set up assets in store
    useAssetStore.setState({ assets: [asset1, asset2, asset3], groups: [] });

    // Recent: asset1 (already in tab), asset2, asset3
    useRecentAssetStore.setState({ recentIds: [1, 2, 3] });

    renderPalette(true);

    // Should see both open tabs
    expect(screen.getByText("Server A")).toBeDefined();
    expect(screen.getByText("AI Session")).toBeDefined();

    // Recent section: asset1 is already in opened (tab has assetId=1), so only asset2 and asset3 show
    expect(screen.getByText("Server B")).toBeDefined();
    expect(screen.getByText("Server C")).toBeDefined();

    // i18n keys are returned as-is by mock (key = displayed text)
    expect(screen.getByText("commandPalette.section.opened")).toBeDefined();
    expect(screen.getByText("commandPalette.section.recent")).toBeDefined();
  });

  // 3. Open + query "abc": filters opened section by tab.label, asset section uses filterAssets, no asset duplicates
  it("open + non-empty query: filters both sections and deduplicates asset ids", () => {
    const asset1 = makeAsset(1, "abc-server");
    const asset2 = makeAsset(2, "xyz-server");

    const tab1 = makeTerminalTab("tab-1", "abc-server", 1);
    const tab2 = makeTerminalTab("tab-2", "xyz-server", 2);
    useTabStore.setState({ tabs: [tab1, tab2], activeTabId: null });
    useAssetStore.setState({ assets: [asset1, asset2], groups: [] });

    renderPalette(true);

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "abc" } });

    // opened section label should be present (tab "abc-server" matches "abc")
    expect(screen.getByText("commandPalette.section.opened")).toBeDefined();

    // "xyz-server" content should NOT appear at all (doesn't match "abc")
    // Use queryAllByText with a function matcher that checks full text content of each element
    const allText = document.body.textContent ?? "";
    expect(allText).not.toContain("xyz-server");

    // asset section should NOT appear because asset1 is deduped (already in opened tab)
    // and asset2 doesn't match "abc"
    expect(screen.queryByText("commandPalette.section.assets")).toBeNull();
  });

  // 4. ↓ then Enter on an opened tab → calls activateTab and onClose(false)
  it("keyboard: down arrow + enter on opened tab calls activateTab and closes palette", () => {
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    const tab2 = makeTerminalTab("tab-2", "Server B", 2);
    useTabStore.setState({ tabs: [tab1, tab2], activeTabId: null });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // Press ArrowDown to move to first row (activeIndex starts at 0, first row is already selected)
    fireEvent.keyDown(input, { key: "Enter" });

    expect(useTabStore.getState().activeTabId).toBe("tab-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("keyboard: down arrow moves selection and enter activates second tab", () => {
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    const tab2 = makeTerminalTab("tab-2", "Server B", 2);
    useTabStore.setState({ tabs: [tab1, tab2], activeTabId: null });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // Move down one to select second tab
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(useTabStore.getState().activeTabId).toBe("tab-2");
    expect(onClose).toHaveBeenCalled();
  });

  // 5. ↓ ↓ Enter on an asset → calls onConnectAsset (for canConnect asset) and onClose(false)
  it("keyboard: enter on an asset row calls openAssetDefault", () => {
    const spy = vi.spyOn(openAssetDefaultModule, "openAssetDefault");

    const asset1 = makeAsset(1, "My Server", "ssh");
    useAssetStore.setState({ assets: [asset1], groups: [] });
    // No open tabs, so asset1 goes to recent section
    useRecentAssetStore.setState({ recentIds: [1] });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // First row is the recent asset
    fireEvent.keyDown(input, { key: "Enter" });

    expect(spy).toHaveBeenCalledWith(asset1, onConnectAsset);
    expect(onClose).toHaveBeenCalled();
  });

  // 6. Escape key inside the input → calls onClose
  it("escape key calls onClose", () => {
    renderPalette(true);
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  // 7. IME composing: keydown with isComposing=true does NOT move activeIndex
  it("IME composing: keydown is ignored (no activeIndex change, no activateTab)", () => {
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    const tab2 = makeTerminalTab("tab-2", "Server B", 2);
    useTabStore.setState({ tabs: [tab1, tab2], activeTabId: null });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // ArrowDown with isComposing=true should be ignored
    fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });

    // Enter with isComposing=true should NOT activate anything
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    // activeTabId should remain null (no tab was activated)
    expect(useTabStore.getState().activeTabId).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  // 8. activeIndex clamps at boundaries (no wrap)
  it("activeIndex clamps at 0 (no wrap on ArrowUp at top)", () => {
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    useTabStore.setState({ tabs: [tab1], activeTabId: null });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // Already at index 0, ArrowUp should clamp (not wrap)
    fireEvent.keyDown(input, { key: "ArrowUp" });

    // Press Enter — should still activate the first (and only) tab
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useTabStore.getState().activeTabId).toBe("tab-1");
  });

  it("activeIndex clamps at last row (no wrap on ArrowDown at bottom)", () => {
    const tab1 = makeTerminalTab("tab-1", "Server A", 1);
    useTabStore.setState({ tabs: [tab1], activeTabId: null });

    renderPalette(true);

    const input = screen.getByRole("textbox");

    // ArrowDown from index 0 with only 1 row — should clamp at 0
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });

    // Enter should still activate the first (and only) tab
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useTabStore.getState().activeTabId).toBe("tab-1");
  });

  // 9. Built-in page tab: label uses i18n key, icon comes from builtin page meta (not the Server fallback)
  it("page tab: label uses i18n key and icon comes from builtin page meta", () => {
    useTabStore.setState({ tabs: [makePageTab("tab-settings", "settings")], activeTabId: null });

    const { container } = renderPalette(true);

    // label resolved via resolveTabLabel → i18n key (mock returns key as-is)
    expect(screen.getByText("nav.settings")).toBeDefined();
    // raw internal label is not shown
    expect(screen.queryByText("settings")).toBeNull();
    // icon is the builtin Settings icon, not the default Server fallback
    expect(container.querySelector("svg.lucide-settings")).not.toBeNull();
    expect(container.querySelector("svg.lucide-server")).toBeNull();
  });

  // ── Snippets section ─────────────────────────────

  // Seed snippet-store state AND make loadAll (fired on open) resolve the SAME
  // array ref, so useSyncExternalStore bails out (no re-render outside act).
  function seedSnippets(all: snippet_entity.Snippet[], categories: snippet_svc.Category[]) {
    useSnippetStore.setState({ all, categories });
    vi.mocked(ListSnippets).mockResolvedValue(all);
  }

  it("snippets: empty query lists only runnable snippets", () => {
    seedSnippets(
      [makeSnippet(1, "deploy-app", "shell"), makeSnippet(2, "flush-cache", "redis")],
      [makeCategory("shell", "ssh"), makeCategory("redis", "redis")]
    );

    renderPalette(true);

    expect(screen.getByText("commandPalette.section.snippets")).toBeDefined();
    // runnable (ssh) snippet shown
    expect(screen.getByText("deploy-app")).toBeDefined();
    // non-runnable (redis) snippet excluded
    expect(screen.queryByText("flush-cache")).toBeNull();
  });

  it("snippets: typed query filters snippets by name", () => {
    seedSnippets(
      [makeSnippet(1, "deploy-web", "shell"), makeSnippet(2, "restart-db", "shell")],
      [makeCategory("shell", "ssh")]
    );

    renderPalette(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "deploy" } });

    // The matched name is highlighted (split into <mark> + text nodes), so assert
    // on the aggregated text content rather than a single text node.
    const allText = document.body.textContent ?? "";
    expect(allText).toContain("deploy-web");
    expect(allText).not.toContain("restart-db");
  });

  it("snippets: enter on a snippet matching the active terminal tab runs on that asset (no host pick)", () => {
    const asset = makeAsset(7, "myhost", "ssh");
    useAssetStore.setState({ assets: [asset], groups: [] });
    useTabStore.setState({ tabs: [makeTerminalTab("tab-1", "myhost", 7)], activeTabId: "tab-1" });
    seedSnippets([makeSnippet(10, "deploy-app", "shell")], [makeCategory("shell", "ssh")]);

    renderPalette(true);
    // Query so only the snippet row remains (the terminal tab label "myhost" won't match).
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "deploy" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(runSnippetOnAsset).toHaveBeenCalledWith(asset, "run deploy-app");
    expect(useSnippetStore.getState().runTarget).toBeNull(); // did not fall back to host picker
    expect(onClose).toHaveBeenCalled();
  });

  it("snippets: enter on a snippet with no matching active tab requests a host pick", () => {
    useTabStore.setState({ tabs: [], activeTabId: null });
    seedSnippets([makeSnippet(11, "deploy-app", "shell")], [makeCategory("shell", "ssh")]);

    renderPalette(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "deploy" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(runSnippetOnAsset).not.toHaveBeenCalled();
    expect(useSnippetStore.getState().runTarget?.ID).toBe(11);
    expect(onClose).toHaveBeenCalled();
  });

  it("actions: registers import-from-tools and backup-restore shortcuts jumping to their settings tabs", () => {
    useTabStore.setState({ tabs: [], activeTabId: null });
    useSettingsUiStore.setState({ activeTab: "ai" });

    renderPalette(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "importFromTools" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(useTabStore.getState().activeTabId).toBe("settings");
    expect(useSettingsUiStore.getState().activeTab).toBe("import");

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "backupRestore" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(useTabStore.getState().activeTabId).toBe("settings");
    expect(useSettingsUiStore.getState().activeTab).toBe("backup");
  });
});
