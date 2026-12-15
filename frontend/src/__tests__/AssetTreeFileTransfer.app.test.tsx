import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openTransferTab } from "@/stores/transferStore";
import App from "../App";
import { useAssetStore } from "@/stores/assetStore";
import { useTabStore } from "@/stores/tabStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { asset_entity, group_entity } from "../../wailsjs/go/models";
import { ListAssets, ListGroups } from "../../wailsjs/go/system/System";

vi.mock("@/stores/transferStore", async () => {
  const actual = await vi.importActual<typeof import("@/stores/transferStore")>("@/stores/transferStore");
  return { ...actual, openTransferTab: vi.fn() };
});

const { stub } = vi.hoisted(() => ({ stub: (name: string) => () => <div data-testid={name} /> }));
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: stub("sidebar") }));
vi.mock("@/components/layout/MainPanel", () => ({ MainPanel: stub("main-panel") }));
vi.mock("@/components/ai/SideAssistantPanel", () => ({ SideAssistantPanel: stub("side-ai") }));
vi.mock("@/components/layout/WindowControls", () => ({ WindowControls: stub("window-controls") }));
vi.mock("@/components/layout/TopBar", () => ({ TopBar: stub("top-bar") }));
vi.mock("@/components/layout/LeftPanel", () => ({
  LeftPanel: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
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
  WindowIsFullscreen: vi.fn().mockResolvedValue(false),
}));

function makeAsset(id: number, name: string, type: string): asset_entity.Asset {
  return new asset_entity.Asset({
    ID: id,
    Name: name,
    Type: type,
    GroupID: 0,
    Icon: "",
    Status: 1,
  });
}

describe("asset tree file transfer entry wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useTabStore.setState({ tabs: [], activeTabId: null });
    useTerminalStore.setState({ tabData: {}, connections: {}, connectingAssetIds: new Set() });
    const asset = makeAsset(301, "web-01", "ssh");
    vi.mocked(ListAssets).mockResolvedValue([asset] as never);
    vi.mocked(ListGroups).mockResolvedValue([] as never);
    useAssetStore.setState({
      assets: [asset],
      groups: [] as group_entity.Group[],
      selectedAssetId: null,
      collapsedGroupIds: [],
      initialized: true,
      loading: false,
    });
  });

  it("opens the transfer tab for the clicked asset without a directory", async () => {
    await act(async () => {
      render(<App />);
    });

    fireEvent.contextMenu(await screen.findByText("web-01"));
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByText("transfer.entry.open"));

    expect(openTransferTab).toHaveBeenCalledWith({ assetId: 301, assetName: "web-01", assetType: "ssh" });
  });
});
