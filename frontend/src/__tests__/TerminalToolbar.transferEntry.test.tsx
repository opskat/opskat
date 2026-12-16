import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openTransferTab } from "@/stores/transferStore";
import { TerminalToolbar } from "../components/terminal/TerminalToolbar";
import { useAssetStore } from "../stores/assetStore";
import { useSFTPStore } from "../stores/sftpStore";
import { useTabStore } from "../stores/tabStore";
import { useTerminalStore } from "../stores/terminalStore";
import { asset_entity } from "../../wailsjs/go/models";

vi.mock("@/stores/transferStore", async () => {
  const actual = await vi.importActual<typeof import("@/stores/transferStore")>("@/stores/transferStore");
  return { ...actual, openTransferTab: vi.fn() };
});

function seed({ assetType, transport, cwd }: { assetType: string; transport: "ssh" | "local"; cwd?: string }) {
  useTabStore.setState({
    tabs: [
      {
        id: "tab-1",
        type: "terminal",
        label: "web-01",
        meta: {
          type: "terminal",
          assetId: 401,
          assetName: "web-01",
          assetIcon: "",
          host: "10.0.0.1",
          port: 22,
          username: "root",
        },
      },
    ],
    activeTabId: "tab-1",
  });
  useAssetStore.setState({
    assets: [new asset_entity.Asset({ ID: 401, Name: "web-01", Type: assetType, GroupID: 0, Icon: "", Status: 1 })],
  });
  useSFTPStore.setState({
    fileManagerOpenTabs: {},
    fileManagerPaths: {},
    toggleFileManager: vi.fn(),
    transfers: {},
    fileManagerWidth: 420,
    setFileManagerWidth: vi.fn(),
    setFileManagerPath: vi.fn(),
  } as never);
  useTerminalStore.setState({
    tabData: {
      "tab-1": {
        splitTree: { type: "terminal", sessionId: "ssh-1" },
        activePaneId: "ssh-1",
        panes: { "ssh-1": { sessionId: "ssh-1", transport, connected: true, connectedAt: Date.now() } },
        directoryFollowMode: "off",
      },
    },
    sessionSync:
      cwd !== undefined
        ? {
            "ssh-1": {
              sessionId: "ssh-1",
              cwd,
              cwdKnown: true,
              supported: true,
              promptReady: true,
              promptClean: true,
              busy: false,
              status: "ready",
            },
          }
        : {},
    connections: {},
    connectingAssetIds: new Set(),
  } as never);
}

describe("TerminalToolbar file transfer entry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the transfer tab with the terminal's current directory for ssh terminals", () => {
    seed({ assetType: "ssh", transport: "ssh", cwd: "/var/log/nginx" });
    render(<TerminalToolbar tabId="tab-1" />);

    fireEvent.click(screen.getByRole("button", { name: "transfer.entry.open" }));

    expect(openTransferTab).toHaveBeenCalledWith({
      assetId: 401,
      assetName: "web-01",
      assetType: "ssh",
      dir: "/var/log/nginx",
    });
  });

  it("omits the directory when the terminal cwd is unknown", () => {
    seed({ assetType: "ssh", transport: "ssh" });
    render(<TerminalToolbar tabId="tab-1" />);

    fireEvent.click(screen.getByRole("button", { name: "transfer.entry.open" }));

    expect(openTransferTab).toHaveBeenCalledWith({ assetId: 401, assetName: "web-01", assetType: "ssh" });
    expect(vi.mocked(openTransferTab).mock.calls[0][0]).not.toHaveProperty("dir");
  });

  it("hides the transfer entry for terminals whose asset lacks transfer capability", () => {
    seed({ assetType: "local", transport: "local" });
    render(<TerminalToolbar tabId="tab-1" />);

    expect(screen.queryByRole("button", { name: "transfer.entry.open" })).not.toBeInTheDocument();
  });
});
