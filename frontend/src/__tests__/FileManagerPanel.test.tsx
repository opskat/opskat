import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef } from "react";
import { FileManagerPanel } from "../components/terminal/FileManagerPanel";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useAssetStore } from "../stores/assetStore";
import { isMac } from "../stores/shortcutStore";
import { useTerminalStore, type TerminalDirectorySyncState } from "../stores/terminalStore";
import { useSFTPStore, type SFTPTransfer } from "../stores/sftpStore";
import { useExternalEditStore } from "../stores/externalEditStore";
import { useTabStore, type EditorTabMeta } from "../stores/tabStore";
import { openTransferTab } from "../stores/transferStore";
import {
  builtInEditorID,
  type ExternalEditMergePrepareResult,
  type ExternalEditSession,
  type ExternalEditSettings,
} from "../lib/externalEditApi";
import {
  ChangeSSHDirectory,
  SFTPDelete,
  SFTPListDir,
  SFTPPaste,
  SFTPRename,
  SFTPSelectUploadDir,
  SFTPSelectUploadFile,
  SFTPStatTargets,
  SFTPUploadFile,
} from "../../wailsjs/go/ssh/SSH";
import { OnFileDrop } from "../../wailsjs/runtime/runtime";
import { StatLocalPaths } from "../../wailsjs/go/system/System";
import { sftp_svc } from "../../wailsjs/go/models";
import { profiled } from "./renderCount";
import { formatBytes, formatDate, planChainRender } from "../components/terminal/file-manager/utils";
import {
  OpenExternalEdit,
  PrepareExternalEditMerge,
  SaveExternalEditSessionText,
  SaveExternalEditSettings,
} from "../../wailsjs/go/external_edit/ExternalEdit";

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
const { clipboardWriteText } = vi.hoisted(() => ({
  clipboardWriteText: vi.fn(),
}));
const { codeDiffViewerMock, codeEditorMountMock } = vi.hoisted(() => ({
  codeDiffViewerMock: vi.fn(),
  codeEditorMountMock: vi.fn(),
}));
const { prepareExternalEditMergeMock, getExternalEditSettingsMock } = vi.hoisted(() => ({
  prepareExternalEditMergeMock: vi.fn(),
  getExternalEditSettingsMock: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: toastError,
    success: toastSuccess,
  },
}));

vi.mock("@/stores/transferStore", async () => {
  const actual = await vi.importActual<typeof import("@/stores/transferStore")>("@/stores/transferStore");
  return { ...actual, openTransferTab: vi.fn() };
});

vi.mock("../lib/externalEditApi", async () => {
  const actual = await vi.importActual<typeof import("../lib/externalEditApi")>("../lib/externalEditApi");
  return {
    ...actual,
    prepareExternalEditMerge: prepareExternalEditMergeMock,
    getExternalEditSettings: getExternalEditSettingsMock,
  };
});

vi.mock("@/components/CodeDiffViewer", () => ({
  CodeDiffViewer: (props: {
    activeBlockIndex?: number;
    modified?: string;
    navigationToken?: number;
    onDiffStatsChange?: (stats: { total: number; blocks: unknown[] }) => void;
    original?: string;
    testId?: string;
  }) => {
    codeDiffViewerMock(props);
    window.setTimeout(() => props.onDiffStatsChange?.({ total: 2, blocks: [{ id: "a" }, { id: "b" }] }), 0);
    return (
      <div
        data-active-block-index={props.activeBlockIndex}
        data-navigation-token={props.navigationToken}
        data-testid={props.testId}
      >
        {props.original}
        {props.modified}
      </div>
    );
  },
}));

vi.mock("@/components/CodeEditor", () => ({
  CodeEditor: ({
    value,
    onChange,
    onMount,
    readOnly,
    testId,
  }: {
    value?: string;
    onChange?: (value: string) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
    readOnly?: boolean;
    testId?: string;
  }) => {
    const mountedRef = useRef(false);
    const editorRef = useRef({
      createDecorationsCollection: vi.fn((decorations: unknown[]) => ({ clear: vi.fn(), decorations })),
      revealLineInCenter: vi.fn(),
      setPosition: vi.fn(),
    });
    const monacoRef = useRef({
      Range: vi.fn(function Range(
        this: unknown,
        startLine: number,
        startColumn: number,
        endLine: number,
        endColumn: number
      ) {
        return { startLineNumber: startLine, startColumn, endLineNumber: endLine, endColumn };
      }),
      editor: { OverviewRulerLane: { Full: 7 } },
    });
    useEffect(() => {
      if (!onMount || mountedRef.current) return;
      mountedRef.current = true;
      codeEditorMountMock({ testId, readOnly });
      onMount(editorRef.current, monacoRef.current);
    }, [onMount, readOnly, testId]);
    return readOnly ? (
      <pre data-testid={testId}>{value}</pre>
    ) : (
      <textarea data-testid={testId} value={value || ""} onChange={(event) => onChange?.(event.target.value)} />
    );
  },
}));

function makeSyncState(partial: Partial<TerminalDirectorySyncState> = {}): TerminalDirectorySyncState {
  return {
    sessionId: "s1",
    cwd: "/srv/app",
    cwdKnown: true,
    shell: "/bin/bash",
    shellType: "bash",
    supported: true,
    promptReady: true,
    promptClean: true,
    busy: false,
    status: "ready",
    ...partial,
  };
}

function makeExternalEditSession(partial: Partial<ExternalEditSession> & { id: string }): ExternalEditSession {
  return {
    assetId: 101,
    assetName: "asset-101",
    documentKey: "101:/srv/app/demo.txt",
    sessionId: "ssh-b",
    remotePath: "/srv/app/demo.txt",
    remoteRealPath: "/srv/app/demo.txt",
    localPath: "/tmp/opskat-sensitive/demo.txt",
    workspaceRoot: "/tmp/opskat-sensitive",
    workspaceDir: "/tmp/opskat-sensitive/demo",
    editorId: "system-text",
    editorName: "System Text Editor",
    editorPath: "/opt/sensitive/editor",
    originalSha256: "a",
    originalSize: 1,
    originalModTime: 1,
    originalEncoding: "utf-8",
    lastLocalSha256: "b",
    dirty: true,
    state: "dirty",
    hidden: false,
    expired: false,
    createdAt: 1,
    updatedAt: 10,
    lastLaunchedAt: 10,
    lastSyncedAt: 1,
    ...partial,
    id: partial.id,
  };
}

function makeExternalEditSettings(defaultEditorId: string): ExternalEditSettings {
  return {
    defaultEditorId,
    workspaceRoot: "/tmp/opskat-sensitive",
    cleanupRetentionDays: 7,
    maxReadFileSizeMB: 1,
    editors: [
      { id: builtInEditorID, name: "OpsKat", path: "", builtIn: true, available: true, default: false },
      {
        id: "system-text",
        name: "System Text Editor",
        path: "/opt/sensitive/editor",
        builtIn: true,
        available: true,
        default: false,
      },
    ].map((editor) => ({ ...editor, default: editor.id === defaultEditorId })),
    customEditors: [],
  };
}

const realExternalEditPrepareMerge = useExternalEditStore.getState().prepareMerge;
function makeTransfer(
  partial: Partial<SFTPTransfer> & Pick<SFTPTransfer, "transferId" | "tabId" | "sessionId">
): SFTPTransfer {
  return {
    direction: "upload",
    currentFile: "test.txt",
    filesCompleted: 0,
    filesTotal: 1,
    bytesDone: 100,
    bytesTotal: 100,
    speed: 0,
    status: "active",
    ...partial,
  };
}

// FileList 测量自己容器的实际宽度来给缩进封顶,而不是接一个 panelWidth prop(面板宽度状态
// 归 FileManagerPanel 所有,不属于这个切片改动的文件);setup.ts 把 getBoundingClientRect
// 全局钉死成固定尺寸,这里临时改写返回值来模拟一个更窄/更宽的面板。
function mockMeasuredPanelWidth(px: number) {
  return vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: px,
    bottom: 4000,
    width: px,
    height: 4000,
    toJSON() {
      return this;
    },
  } as DOMRect);
}

function createDragDataTransfer(): DataTransfer {
  const data = new Map<string, string>();
  return {
    dropEffect: "move",
    effectAllowed: "all",
    files: [] as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: [],
    clearData: vi.fn((type?: string) => {
      if (type) data.delete(type);
      else data.clear();
    }),
    getData: vi.fn((type: string) => data.get(type) ?? ""),
    setData: vi.fn((type: string, value: string) => {
      data.set(type, value);
    }),
    setDragImage: vi.fn(),
  } as unknown as DataTransfer;
}

type DirListing = sftp_svc.FileEntry[] | Promise<sftp_svc.FileEntry[]>;

function dirEntry(name: string): sftp_svc.FileEntry {
  return { name, isDir: true, size: 0, modTime: 0 } as sftp_svc.FileEntry;
}

function fileEntry(name: string): sftp_svc.FileEntry {
  return { name, isDir: false, size: 12, modTime: 0 } as sftp_svc.FileEntry;
}

/** 每个目录一份返回值；用数组包住多份表示按调用次序依次取用，用尽后重复最后一份。 */
function mockDirListings(listings: Record<string, DirListing | DirListing[]>) {
  const calls: Record<string, number> = {};
  vi.mocked(SFTPListDir).mockImplementation((_sessionId: string, path: string) => {
    const listing = listings[path];
    if (listing === undefined) return Promise.resolve([]);
    if (Array.isArray(listing) && listing.some((item) => Array.isArray(item) || item instanceof Promise)) {
      const sequence = listing as DirListing[];
      const index = Math.min(calls[path] ?? 0, sequence.length - 1);
      calls[path] = (calls[path] ?? 0) + 1;
      return Promise.resolve(sequence[index]);
    }
    return Promise.resolve(listing as sftp_svc.FileEntry[]);
  });
}

function listDirCalls(path: string) {
  return vi.mocked(SFTPListDir).mock.calls.filter((call) => call[1] === path);
}

/** 默认所有目标都空闲；existing 里列出的路径视为已存在（或检查失败）。 */
function mockTargetStats(existing: Record<string, Partial<sftp_svc.TargetStat>>) {
  vi.mocked(SFTPStatTargets).mockImplementation((_sessionId: string, paths: string[]) =>
    Promise.resolve(
      paths.map(
        (path) => ({ path, exists: false, isDir: false, size: 0, modTime: 0, ...existing[path] }) as sftp_svc.TargetStat
      )
    )
  );
}

function existingFile(path: string, keepBothPath: string): Partial<sftp_svc.TargetStat> {
  return { exists: true, isDir: false, size: 2048, modTime: 1_700_000_000, keepBothPath, path };
}

function dropNativeFiles(paths: string[]) {
  const handler = vi.mocked(OnFileDrop).mock.calls.at(-1)?.[0];
  if (!handler) throw new Error("file manager did not register a native drop handler");
  act(() => handler(10, 10, paths));
}

function rowOf(text: string): HTMLElement {
  return screen.getByText(text).closest("[data-sftp-entry-row]") as HTMLElement;
}

function expandToggle(path: string): HTMLElement {
  return screen.getByTestId(`sftp-expand-${path}`);
}

describe("FileManagerPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clipboardWriteText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: clipboardWriteText,
      },
    });
    vi.mocked(PrepareExternalEditMerge).mockResolvedValue(undefined as never);
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings("system-text"));
    useTabStore.setState({ tabs: [], activeTabId: null });
    useTerminalStore.setState({
      tabData: {
        tab1: {
          splitTree: { type: "terminal", sessionId: "s1" },
          activePaneId: "s1",
          panes: { s1: { sessionId: "s1", transport: "ssh", connected: true, connectedAt: Date.now() } },
          directoryFollowMode: "off",
        },
        tab2: {
          splitTree: { type: "terminal", sessionId: "s2" },
          activePaneId: "s2",
          panes: { s2: { sessionId: "s2", transport: "ssh", connected: true, connectedAt: Date.now() } },
          directoryFollowMode: "off",
        },
      },
      sessionSync: {
        s1: makeSyncState(),
        s2: makeSyncState({ sessionId: "s2", cwd: "/srv/www" }),
      },
      connections: {},
      connectingAssetIds: new Set(),
    });
    useSFTPStore.setState({
      transfers: {},
      fileManagerOpenTabs: { tab1: true, tab2: true },
      fileManagerPaths: { tab1: "/srv/app", tab2: "/srv/www" },
      fileManagerWidth: 280,
      folderTreeVisible: true,
      folderTreeNarrowVisible: false,
      folderTreeWidth: 180,
      folderTreeHeight: null,
    });
    useExternalEditStore.setState({
      sessions: {},
      loading: false,
      savingSessionId: null,
      autoSavePhases: {},
      pendingConflict: null,
      compareResult: null,
      mergeResult: null,
      selectedError: null,
      fetchSessions: vi.fn(),
      saveSession: vi.fn(),
      refreshSession: vi.fn(),
      compareSession: vi.fn(),
      prepareMerge: realExternalEditPrepareMerge,
      applyMerge: vi.fn(),
      resolveConflict: vi.fn(),
      dismissConflict: vi.fn(),
      dismissCompare: vi.fn(),
      dismissMerge: vi.fn(),
      openErrorDetail: vi.fn((sessionId: string) => {
        useExternalEditStore.setState((state) => ({ selectedError: state.sessions[sessionId] || null }));
      }),
      dismissErrorDetail: vi.fn(),
      applyEvent: vi.fn(),
    });
    codeDiffViewerMock.mockClear();
    codeEditorMountMock.mockClear();
    vi.mocked(SFTPListDir).mockResolvedValue([]);
    mockTargetStats({});
  });

  it("resizes through the shared drag lifecycle and commits once on mouseup", () => {
    const onWidthChange = vi.fn();
    const { container } = render(
      <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={onWidthChange} />
    );
    const handle = container.querySelector(".cursor-col-resize") as HTMLElement;

    fireEvent.mouseDown(handle, { clientX: 300 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent(document, new MouseEvent("mousemove", { clientX: 250 }));
    expect(onWidthChange).not.toHaveBeenCalled();
    fireEvent(document, new MouseEvent("mouseup"));

    expect(onWidthChange).toHaveBeenCalledTimes(1);
    expect(onWidthChange).toHaveBeenCalledWith(330);
    expect(document.body.style.cursor).toBe("");
  });

  it("does not re-render on another tab's transfer progress", async () => {
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);
    const { tree, counter } = profiled(
      <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
    );
    render(tree);
    await screen.findByText("demo.txt");
    await new Promise((resolve) => window.setTimeout(resolve, 50));
    const before = counter.commits;

    act(() => {
      useSFTPStore.setState({
        transfers: {
          other: {
            transferId: "other",
            tabId: "tab2",
            sessionId: "s2",
            direction: "upload",
            currentFile: "b.bin",
            filesCompleted: 0,
            filesTotal: 1,
            bytesDone: 10,
            bytesTotal: 100,
            speed: 1,
            status: "active",
          },
        },
      });
    });

    expect(counter.commits).toBe(before);
  });

  it("copies a file address from the file context menu", async () => {
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    fireEvent.contextMenu(await screen.findByText("demo.txt"), { clientX: 24, clientY: 24 });
    await screen.findByRole("button", { name: "sftp.menu.copyFilePath" });
    await new Promise((resolve) => window.setTimeout(resolve, 175));
    fireEvent.click(screen.getByRole("button", { name: "sftp.menu.copyFilePath" }));

    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith("/srv/app/demo.txt"));
    expect(toastSuccess).toHaveBeenCalledWith("sftp.filePathCopied", { position: "top-center", duration: 1000 });
  });

  it("opens the current directory in file transfer from the blank-area context menu", async () => {
    useAssetStore.setState({
      assets: [{ ID: 501, Name: "web-01", Type: "ssh" }] as never,
    });
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    const { container } = render(
      <FileManagerPanel assetId={501} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
    );
    await waitFor(() => expect(screen.getByText("demo.txt")).toBeInTheDocument());

    const scroller = container.querySelector("[data-sftp-entry-row]")!.closest("div.text-xs")!.parentElement!;
    fireEvent.contextMenu(scroller, { clientX: 24, clientY: 24 });
    const item = await screen.findByText("transfer.entry.openCurrentDir");
    await new Promise((resolve) => window.setTimeout(resolve, 175));
    fireEvent.click(item);

    expect(openTransferTab).toHaveBeenCalledWith({
      assetId: 501,
      assetName: "web-01",
      assetType: "ssh",
      dir: "/srv/app",
    });
    useAssetStore.setState({ assets: [] });
  });

  it("hides the transfer entry for assets without transfer capability", async () => {
    useAssetStore.setState({
      assets: [{ ID: 502, Name: "cache-01", Type: "redis" }] as never,
    });
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    const { container } = render(
      <FileManagerPanel assetId={502} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
    );
    await waitFor(() => expect(screen.getByText("demo.txt")).toBeInTheDocument());

    const scroller = container.querySelector("[data-sftp-entry-row]")!.closest("div.text-xs")!.parentElement!;
    fireEvent.contextMenu(scroller, { clientX: 24, clientY: 24 });
    await screen.findByText("action.refresh");
    expect(screen.queryByText("transfer.entry.openCurrentDir")).not.toBeInTheDocument();
    useAssetStore.setState({ assets: [] });
  });

  it("keeps Ctrl/Cmd+C for the file manager while an asset is selected", async () => {
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);
    useAssetStore.setState({ selectedAssetId: 1 });

    // Mount the app-level shortcut listener: it used to capture Ctrl/Cmd+C globally
    // and stop propagation, so the file manager's own listener never saw the key.
    function ShortcutHost() {
      useKeyboardShortcuts({ onToggleAIPanel: vi.fn(), onToggleSidebar: vi.fn(), onToggleCommandPalette: vi.fn() });
      return null;
    }

    render(
      <>
        <ShortcutHost />
        <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
      </>
    );

    fireEvent.click(await screen.findByText("demo.txt"));

    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyC",
          key: "c",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    await waitFor(() =>
      expect(within(screen.getByTestId("sftp-status-bar")).getByText("sftp.clipboardCopy")).toBeInTheDocument()
    );
    expect(clipboardWriteText).not.toHaveBeenCalled();
  });

  it("syncs the file manager to the active terminal cwd", async () => {
    const user = userEvent.setup();
    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    vi.clearAllMocks();

    useTerminalStore.getState().setSessionSyncState("s1", makeSyncState({ cwd: "/srv/releases" }));

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.panelFromTerminal" }));

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/releases"));
    expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/releases");

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.panelFromTerminal" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("keeps panel-from-terminal mode aligned when switching the active split pane", async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      tabData: {
        tab1: {
          splitTree: {
            type: "split",
            direction: "vertical",
            ratio: 0.5,
            first: { type: "terminal", sessionId: "s1" },
            second: { type: "terminal", sessionId: "s2" },
          },
          activePaneId: "s1",
          panes: {
            s1: { sessionId: "s1", transport: "ssh", connected: true, connectedAt: Date.now() },
            s2: { sessionId: "s2", transport: "ssh", connected: true, connectedAt: Date.now() },
          },
          directoryFollowMode: "off",
        },
      },
    } as never);

    const { rerender } = render(
      <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
    );

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    vi.clearAllMocks();

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.panelFromTerminal" }));

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    vi.clearAllMocks();

    useTerminalStore.getState().setActivePaneId("tab1", "s2");
    rerender(<FileManagerPanel tabId="tab1" sessionId="s2" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s2", "/srv/www"));
    expect(SFTPListDir).not.toHaveBeenCalledWith("s2", "/srv/app");
    expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/www");
  });

  it("changes the active terminal directory to the current file manager path", async () => {
    const user = userEvent.setup();
    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    vi.clearAllMocks();

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.terminalFromPanel" }));

    expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv/app");

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.terminalFromPanel" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("starts file and folder uploads from the file manager status bar", async () => {
    const user = userEvent.setup();
    vi.mocked(SFTPSelectUploadFile).mockResolvedValue("/home/me/report.txt");
    vi.mocked(SFTPSelectUploadDir).mockResolvedValue("/home/me/site");
    vi.mocked(SFTPUploadFile).mockResolvedValue("upload-1");

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

    const statusBar = screen.getByTestId("sftp-status-bar");
    await user.click(within(statusBar).getByRole("button", { name: "sftp.uploadTo" }));
    await user.click(await screen.findByRole("menuitem", { name: "sftp.upload" }));
    await waitFor(() =>
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/report.txt", "/srv/app/report.txt")
    );

    await user.click(within(statusBar).getByRole("button", { name: "sftp.uploadTo" }));
    await user.click(await screen.findByRole("menuitem", { name: "sftp.uploadDir" }));
    await waitFor(() => expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/site", "/srv/app/site"));
  });

  it("opens the new folder dialog from the file manager status bar", async () => {
    const user = userEvent.setup();
    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

    await user.click(within(screen.getByTestId("sftp-status-bar")).getByRole("button", { name: "sftp.newFolder" }));

    expect(await screen.findByText("sftp.newFolder")).toBeInTheDocument();
  });

  it("keeps panel navigation aligned with the terminal when follow mode is enabled", async () => {
    const user = userEvent.setup();
    vi.mocked(SFTPListDir)
      .mockResolvedValueOnce([{ name: "logs", isDir: true, size: 0, modTime: 0 }])
      .mockResolvedValueOnce([]);

    useTerminalStore.getState().setDirectoryFollowMode("tab1", "always");

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText("logs")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "sftp.sync.followShort" })).toHaveTextContent("sftp.sync.followActive");
    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.followToggle" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await user.keyboard("{Escape}");
    vi.clearAllMocks();

    await user.dblClick(screen.getByText("logs"));

    await waitFor(() => {
      expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv/app/logs");
      expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app/logs");
    });
  });

  it("does not enable follow mode while the active pane is busy", async () => {
    const user = userEvent.setup();
    useTerminalStore.getState().setSessionSyncState("s1", makeSyncState({ busy: true, promptClean: false }));

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "sftp.sync.followShort" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "sftp.sync.followToggle" }));

    expect(toastError).toHaveBeenCalledWith("sftp.sync.busy");
    expect(useTerminalStore.getState().tabData.tab1.directoryFollowMode).toBe("off");
  });

  it("removes the bottom external edit panel and exposes only the unified pending entry", async () => {
    useExternalEditStore.setState({
      sessions: {
        draft: makeExternalEditSession({ id: "draft", state: "conflict", recordState: "conflict", updatedAt: 30 }),
        stale: makeExternalEditSession({ id: "stale", state: "stale", supersededBySessionId: "draft", updatedAt: 20 }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    expect(await screen.findByTestId("external-edit-pending-entry")).toHaveTextContent("externalEdit.pending.entry");
    expect(screen.queryByText("externalEdit.panel.conflicts")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.panel.errors")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.panel.recoveries")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-main-draft")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-retained-drafts")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "externalEdit.actions.compare" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "externalEdit.actions.merge" })).not.toBeInTheDocument();
  });

  it("keeps clean reread drafts and retained stale drafts out of the main file manager surface", async () => {
    useExternalEditStore.setState({
      sessions: {
        stale: makeExternalEditSession({
          id: "stale",
          state: "stale",
          supersededBySessionId: "snapshot",
          updatedAt: 30,
        }),
        snapshot: makeExternalEditSession({
          id: "snapshot",
          state: "clean",
          dirty: false,
          sourceSessionId: "stale",
          updatedAt: 20,
        }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    expect(screen.queryByTestId("external-edit-pending-entry")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-active-reread-draft")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-retained-drafts")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.panel.rereadBaselineHint")).not.toBeInTheDocument();
  });

  it("renders compare as a dedicated IDEA-style read-only workbench", async () => {
    useExternalEditStore.setState({
      compareResult: {
        documentKey: "101:/srv/app/demo.txt",
        primaryDraftSessionId: "draft",
        latestSnapshotSessionId: "snapshot",
        fileName: "demo.txt",
        remotePath: "/srv/app/demo.txt",
        remoteContent: "remote\n",
        localContent: "local\n",
        readOnly: true,
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    const workbench = await screen.findByTestId("external-edit-compare-workbench");
    expect(workbench).toHaveClass("fixed");
    expect(screen.queryByTestId("external-edit-compare-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-edit-compare-idea-layout")).toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-compare-resize-top")).not.toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.compare.projectView")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.compare.status")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.compare.localLeftRemoteRight")).toBeInTheDocument();
    expect(screen.getByTestId("external-edit-compare-diff-editor")).toHaveTextContent("remote");
    expect(screen.getByTestId("external-edit-compare-diff-editor")).toHaveTextContent("local");
    expect(codeDiffViewerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activeBlockIndex: 0,
        modified: "remote\n",
        navigationToken: expect.any(Number),
        original: "local\n",
      })
    );
    await waitFor(() => expect(screen.getByTestId("external-edit-compare-diff-count")).toHaveTextContent("1 / 2"));
    expect(within(workbench).getByRole("button", { name: "externalEdit.compare.previous" })).toBeDisabled();
    expect(within(workbench).getByRole("button", { name: "externalEdit.compare.next" })).toBeEnabled();
    expect(screen.getByText("externalEdit.compare.localLeftHelper")).toBeInTheDocument();
  });

  it("handles remote-missing recreate only from the unified pending dialog", async () => {
    const user = userEvent.setup();
    const resolveConflict = vi.fn();
    useExternalEditStore.setState({
      sessions: {
        missing: makeExternalEditSession({ id: "missing", state: "remote_missing", recordState: "conflict" }),
      },
      resolveConflict,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    expect(screen.queryByRole("button", { name: "externalEdit.actions.saveAgain" })).not.toBeInTheDocument();
    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    await user.click(await screen.findByRole("button", { name: "externalEdit.actions.saveAgain" }));

    expect(resolveConflict).toHaveBeenCalledWith("missing", "recreate");
  });

  it("shows only merge, accept-remote, and overwrite as conflict main actions", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      sessions: {
        conflict: makeExternalEditSession({
          id: "conflict",
          state: "conflict",
          recordState: "conflict",
          updatedAt: 30,
        }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.merge" })).toBeInTheDocument();
    expect(
      within(pendingDialog).getByRole("button", { name: "externalEdit.actions.acceptRemote" })
    ).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.overwrite" })).toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.compare" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.reread" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.reopenLocal" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.hideRecord" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.deleteLocal" })
    ).not.toBeInTheDocument();
  });

  it("shows continue, reread, and overwrite for recovery pending records", async () => {
    const user = userEvent.setup();
    const continuePendingSession = vi.fn(async () => null);
    const resolveConflict = vi.fn();
    useExternalEditStore.setState({
      sessions: {
        recovery: makeExternalEditSession({
          id: "recovery",
          documentKey: "101:/srv/app/recovery.txt",
          remotePath: "/srv/app/recovery.txt",
          remoteRealPath: "/srv/app/recovery.txt",
          state: "dirty",
          resumeRequired: true,
          updatedAt: 20,
        }),
      },
      continuePendingSession,
      resolveConflict,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(
      within(pendingDialog).getByRole("button", { name: /继续修改|externalEdit\.actions\.continueEdit/ })
    ).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.reread" })).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.overwrite" })).toBeInTheDocument();
    expect(within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.merge" })).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.reopenLocal" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.hideRecord" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.deleteLocal" })
    ).not.toBeInTheDocument();

    await user.click(
      within(pendingDialog).getByRole("button", { name: /继续修改|externalEdit\.actions\.continueEdit/ })
    );
    await user.click(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.reread" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "externalEdit.actions.reread" })
    );
    await user.click(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.overwrite" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "externalEdit.actions.overwrite" })
    );

    expect(continuePendingSession).toHaveBeenCalledWith("recovery", "recovery");
    expect(resolveConflict).toHaveBeenCalledWith("recovery", "reread");
    expect(resolveConflict).toHaveBeenCalledWith("recovery", "overwrite");
  });

  it("uses a three-section pending dialog layout and keeps action buttons in a dedicated wrapping row", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      sessions: {
        conflict: makeExternalEditSession({
          id: "conflict",
          state: "conflict",
          recordState: "conflict",
          documentKey: "101:/srv/app/projects/very/deep/path/demo-long-name.txt",
          remotePath:
            "/srv/app/projects/very/deep/path/with-a-very-long-segment/and-another-segment/demo-long-name.txt",
          remoteRealPath:
            "/srv/app/projects/very/deep/path/with-a-very-long-segment/and-another-segment/demo-long-name.txt",
          updatedAt: 30,
        }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const dialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(dialog.className).toContain("grid-rows-[auto,minmax(0,1fr),auto]");
    expect(dialog.className).toContain("gap-0");

    expect(screen.getByTestId("external-edit-pending-dialog-header")).toBeInTheDocument();
    expect(screen.getByTestId("external-edit-pending-dialog-body")).toBeInTheDocument();
    expect(screen.getByTestId("external-edit-pending-dialog-footer")).toBeInTheDocument();

    const content = screen.getByTestId("external-edit-pending-content-conflict");
    const actions = screen.getByTestId("external-edit-pending-actions-conflict");
    expect(content.className).toContain("space-y-1.5");
    expect(actions.className).toContain("w-full");
    expect(actions.className).toContain("flex-wrap");

    const file = screen.getByTestId("external-edit-pending-file-conflict");
    const path = screen.getByTestId("external-edit-pending-path-conflict");
    const summary = screen.getByTestId("external-edit-pending-summary-conflict");
    expect(file.className).toContain("break-words");
    expect(path.className).toContain("break-all");
    expect(path.className).toContain("whitespace-normal");
    expect(summary.className).toContain("whitespace-normal");

    const merge = within(actions).getByRole("button", { name: "externalEdit.actions.merge" });
    const overwrite = within(actions).getByRole("button", { name: "externalEdit.actions.overwrite" });
    expect(merge.className).toContain("!whitespace-normal");
    expect(merge.className).toContain("break-words");
    expect(overwrite.className).toContain("!whitespace-normal");

    const footerClose = within(screen.getByTestId("external-edit-pending-dialog-footer")).getByRole("button", {
      name: "action.close",
    });
    expect(footerClose).toBeInTheDocument();
  });

  it("opens a three-way editor-based merge dialog from the unified pending dialog for conflict decisions", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      sessions: {
        conflict: makeExternalEditSession({
          id: "conflict",
          state: "conflict",
          recordState: "conflict",
          updatedAt: 30,
        }),
      },
      prepareMerge: vi.fn(async () => {
        const result = {
          documentKey: "101:/srv/app/demo.txt",
          primaryDraftSessionId: "conflict",
          fileName: "demo.txt",
          remotePath: "/srv/app/demo.txt",
          localContent: "local\n",
          remoteContent: "remote\n",
          finalContent: "local\n",
          remoteHash: "remote-hash",
        };
        useExternalEditStore.setState({ mergeResult: result });
        return result;
      }),
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    await user.click(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.merge" }));

    const workbench = await screen.findByTestId("external-edit-merge-workbench");
    expect(workbench).toHaveClass("fixed");
    expect(screen.queryByTestId("external-edit-merge-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-edit-merge-idea-layout")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.merge.changelist")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.merge.status")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.merge.localCenterRemote")).toBeInTheDocument();
    expect(within(workbench).getByText("externalEdit.merge.editableCenter")).toBeInTheDocument();
    expect(within(workbench).getAllByText("externalEdit.merge.readOnlySide").length).toBe(2);
    expect(screen.getByTestId("external-edit-merge-conflict-count")).toHaveTextContent("1 / 1");
    expect(within(workbench).getByRole("button", { name: "externalEdit.merge.previous" })).toBeDisabled();
    expect(within(workbench).getByRole("button", { name: "externalEdit.merge.next" })).toBeDisabled();
    expect(codeEditorMountMock).toHaveBeenCalledWith(expect.objectContaining({ testId: "external-edit-merge-local" }));
    expect(codeEditorMountMock).toHaveBeenCalledWith(expect.objectContaining({ testId: "external-edit-merge-final" }));
    expect(codeEditorMountMock).toHaveBeenCalledWith(expect.objectContaining({ testId: "external-edit-merge-remote" }));
    expect(within(workbench).getByTestId("external-edit-merge-local")).toHaveTextContent("local");
    expect(within(workbench).getByTestId("external-edit-merge-remote")).toHaveTextContent("remote");
    fireEvent.change(within(workbench).getByTestId("external-edit-merge-final"), { target: { value: "merged" } });
    await user.click(within(workbench).getByRole("button", { name: "action.cancel" }));

    expect(await screen.findByText("externalEdit.merge.closeDirtyTitle")).toBeInTheDocument();
  });

  it("renders only transfers owned by the current tab", async () => {
    useSFTPStore.setState({
      transfers: {
        t1: makeTransfer({ transferId: "t1", tabId: "tab1", sessionId: "s1", currentFile: "file-one.txt" }),
        t2: makeTransfer({ transferId: "t2", tabId: "tab2", sessionId: "s2", currentFile: "file-two.txt" }),
      },
    });

    render(<FileManagerPanel tabId="tab2" sessionId="s2" isOpen width={280} onWidthChange={vi.fn()} />);

    expect(screen.queryByText("file-one.txt")).not.toBeInTheDocument();
    expect(screen.getByText("file-two.txt")).toBeInTheDocument();
  });

  it("refreshes only when an upload owned by the current tab completes", async () => {
    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    vi.clearAllMocks();

    useSFTPStore.setState({
      transfers: {
        t2: makeTransfer({
          transferId: "t2",
          tabId: "tab2",
          sessionId: "s2",
          currentFile: "other-tab.txt",
          status: "done",
        }),
      },
    });
    await Promise.resolve();
    expect(SFTPListDir).not.toHaveBeenCalled();

    useSFTPStore.setState({
      transfers: {
        t1: makeTransfer({
          transferId: "t1",
          tabId: "tab1",
          sessionId: "s1",
          currentFile: "current-tab.txt",
          status: "done",
        }),
      },
    });

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
  });

  it("removes the recovery detail dialog shell from the delivery surface", async () => {
    useExternalEditStore.setState({
      sessions: {
        recovery: makeExternalEditSession({
          id: "recovery",
          documentKey: "101:/srv/app/recovery.txt",
          remotePath: "/srv/app/recovery.txt",
          remoteRealPath: "/srv/app/recovery.txt",
          localPath: "C:\\Users\\owner\\AppData\\Local\\OpsKat\\tmp\\secret.txt",
          state: "dirty",
          saveMode: "manual_restored",
          resumeRequired: true,
        }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    expect(screen.queryByText("externalEdit.recovery.title")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.recovery.description")).not.toBeInTheDocument();
  });

  it("opens merge from a pending remote-changed conflict without a fallback list action", async () => {
    const user = userEvent.setup();
    const conflict = makeExternalEditSession({
      id: "conflict",
      documentKey: "101:/srv/app/ee68_c_conflict.txt",
      remotePath: "/srv/app/ee68_c_conflict.txt",
      remoteRealPath: "/srv/app/ee68_c_conflict.txt",
      state: "conflict",
      recordState: "conflict",
      updatedAt: 30,
    });
    const prepareMerge = vi.fn(async () => {
      const result = {
        documentKey: conflict.documentKey,
        primaryDraftSessionId: conflict.id,
        fileName: "ee68_c_conflict.txt",
        remotePath: conflict.remotePath,
        localContent: "CASE68-C-LOCAL-EDIT-1\n",
        remoteContent: "CASE68-C-REMOTE-EDIT-1\n",
        finalContent: "CASE68-C-LOCAL-EDIT-1\n",
        remoteHash: "remote-hash",
        session: conflict,
      };
      useExternalEditStore.setState({ mergeResult: result });
      return result;
    });
    useExternalEditStore.setState({
      sessions: { conflict },
      pendingConflict: {
        status: "conflict_remote_changed",
        message: "remote changed",
        session: conflict,
        conflict: { documentKey: conflict.documentKey, primaryDraftSessionId: conflict.id },
      },
      prepareMerge,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(within(pendingDialog).queryByText("externalEdit.panel.reviewInList")).not.toBeInTheDocument();
    await user.click(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.merge" }));

    expect(prepareMerge).toHaveBeenCalledWith("conflict");
    const workbench = await screen.findByTestId("external-edit-merge-workbench");
    expect(screen.queryByTestId("external-edit-merge-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-edit-merge-idea-layout")).toBeInTheDocument();
    expect(within(workbench).getByTestId("external-edit-merge-local")).toHaveTextContent("CASE68-C-LOCAL-EDIT-1");
    expect(within(workbench).getByTestId("external-edit-merge-remote")).toHaveTextContent("CASE68-C-REMOTE-EDIT-1");
  });

  it("opens the merge dialog from the unified pending dialog through the real store action", async () => {
    const user = userEvent.setup();
    const conflict = makeExternalEditSession({
      id: "conflict",
      documentKey: "101:/srv/app/ee68_c_conflict.txt",
      remotePath: "/srv/app/ee68_c_conflict.txt",
      remoteRealPath: "/srv/app/ee68_c_conflict.txt",
      state: "conflict",
      recordState: "conflict",
      updatedAt: 30,
    });
    prepareExternalEditMergeMock.mockResolvedValueOnce({
      documentKey: conflict.documentKey,
      primaryDraftSessionId: conflict.id,
      fileName: "ee68_c_conflict.txt",
      remotePath: conflict.remotePath,
      localContent: "CASE68-C-LOCAL-EDIT-1\n",
      remoteContent: "CASE68-C-REMOTE-EDIT-1\n",
      finalContent: "CASE68-C-LOCAL-EDIT-1\n",
      remoteHash: "remote-hash",
    } as ExternalEditMergePrepareResult);
    useExternalEditStore.setState({ sessions: { conflict } });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    await user.click(await screen.findByRole("button", { name: "externalEdit.actions.merge" }));

    expect(prepareExternalEditMergeMock).toHaveBeenCalledWith("conflict");
    const workbench = await screen.findByTestId("external-edit-merge-workbench");
    expect(screen.queryByTestId("external-edit-merge-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-edit-merge-idea-layout")).toBeInTheDocument();
    expect(within(workbench).getByTestId("external-edit-merge-local")).toHaveTextContent("CASE68-C-LOCAL-EDIT-1");
    expect(within(workbench).getByTestId("external-edit-merge-remote")).toHaveTextContent("CASE68-C-REMOTE-EDIT-1");
  });

  it("sanitizes prepare merge failures inside the pending dialog", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      sessions: {
        conflict: makeExternalEditSession({
          id: "conflict",
          state: "conflict",
          recordState: "conflict",
          updatedAt: 30,
        }),
      },
      prepareMerge: vi.fn(async () => {
        throw new Error("SSH session ssh-b failed at C:\\Users\\owner\\AppData\\Local\\OpsKat\\tmp\\draft.txt");
      }),
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    await user.click(await screen.findByRole("button", { name: "externalEdit.actions.merge" }));

    await waitFor(() => expect(screen.getAllByText("externalEdit.error.safeActionFailed").length).toBeGreaterThan(0));
    expect(screen.queryByText(/ssh-b/)).not.toBeInTheDocument();
    expect(screen.queryByText(/AppData\\Local\\OpsKat/)).not.toBeInTheDocument();
  });

  it("sanitizes oversize failures during the first external-edit open", async () => {
    const user = userEvent.setup();
    vi.mocked(OpenExternalEdit).mockRejectedValueOnce(
      new Error("读取远程文件失败: 远程文件过大，无法完整读取: /srv/app/secrets.txt (2097152 bytes > 1048576 bytes)")
    );
    vi.mocked(SFTPListDir).mockResolvedValueOnce([{ name: "secrets.txt", isDir: false, size: 2097152, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("secrets.txt"));

    expect(
      await screen.findByText(
        "当前文件超过最大读取阈值，无法继续完整读取。请前往 设置 > External Edit 调整最大读取大小后再重试"
      )
    ).toBeInTheDocument();
    expect(OpenExternalEdit).toHaveBeenCalled();
    expect(screen.queryByText(/\/srv\/app\/secrets\.txt/)).not.toBeInTheDocument();
    expect(screen.queryByText(/2097152 bytes/)).not.toBeInTheDocument();
  });

  it("opens the built-in editor tab when it is the default editor", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    vi.mocked(OpenExternalEdit).mockResolvedValue(
      makeExternalEditSession({ id: "edit-1", editorId: builtInEditorID }) as never
    );
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("demo.txt"));

    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(1));
    expect(OpenExternalEdit).toHaveBeenCalledWith({
      assetId: 101,
      sessionId: "s1",
      remotePath: "/srv/app/demo.txt",
      editorId: builtInEditorID,
    });
    const [tab] = useTabStore.getState().tabs;
    expect(tab.type).toBe("editor");
    expect(tab.label).toBe("demo.txt");
    expect(tab.meta).toEqual<EditorTabMeta>({
      type: "editor",
      sessionId: "edit-1",
      assetId: 101,
      assetName: "asset-101",
      remotePath: "/srv/app/demo.txt",
    });
    expect(useTabStore.getState().activeTabId).toBe(tab.id);
  });

  it("focuses the existing editor tab instead of opening a second session", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    vi.mocked(OpenExternalEdit).mockResolvedValue(
      makeExternalEditSession({ id: "edit-1", editorId: builtInEditorID }) as never
    );
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("demo.txt"));
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(1));
    useTabStore.setState({ activeTabId: null });
    await user.dblClick(screen.getByText("demo.txt"));

    await waitFor(() => expect(useTabStore.getState().activeTabId).toBe("editor-edit-1"));
    expect(OpenExternalEdit).toHaveBeenCalledTimes(1);
    expect(useTabStore.getState().tabs).toHaveLength(1);
  });

  it("leaves a built-in editor conflict to the editor tab instead of taking over with the pending dialog", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    const session = makeExternalEditSession({ id: "edit-1", editorId: builtInEditorID });
    vi.mocked(OpenExternalEdit).mockResolvedValue(session as never);
    vi.mocked(SaveExternalEditSessionText).mockResolvedValue({
      status: "conflict_remote_changed",
      message: "远程文件已变更",
      session: { ...session, state: "conflict" },
      conflict: { documentKey: session.documentKey, primaryDraftSessionId: session.id },
    } as never);
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
    await user.dblClick(await screen.findByText("demo.txt"));
    await waitFor(() => expect(useTabStore.getState().tabs).toHaveLength(1));

    await act(async () => {
      await useExternalEditStore.getState().saveSessionText("edit-1", "changed");
    });

    // the editor tab owns this conflict; the panel must not portal a modal over it.
    expect(screen.queryByTestId("external-edit-pending-dialog")).not.toBeInTheDocument();
  });

  it("still launches an external editor from the context menu while the built-in one is default", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    vi.mocked(OpenExternalEdit).mockResolvedValue(makeExternalEditSession({ id: "edit-1" }) as never);
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    fireEvent.contextMenu(await screen.findByText("demo.txt"), { clientX: 24, clientY: 24 });
    await screen.findByRole("button", { name: "externalEdit.actions.open" });
    await new Promise((resolve) => window.setTimeout(resolve, 175));
    await user.click(screen.getByRole("button", { name: "externalEdit.actions.open" }));

    await waitFor(() =>
      expect(OpenExternalEdit).toHaveBeenCalledWith({
        assetId: 101,
        sessionId: "s1",
        remotePath: "/srv/app/demo.txt",
        editorId: "system-text",
      })
    );
    expect(useTabStore.getState().tabs).toHaveLength(0);
  });

  it("opens the file with a chosen editor from the Open with submenu without changing saved settings", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue({
      defaultEditorId: "vscode",
      workspaceRoot: "/tmp/opskat-sensitive",
      cleanupRetentionDays: 7,
      maxReadFileSizeMB: 1,
      editors: [
        { id: builtInEditorID, name: "OpsKat", path: "", builtIn: true, available: true, default: false },
        {
          id: "vscode",
          name: "VS Code",
          path: "D:\\app\\Microsoft VS Code\\Code.exe",
          builtIn: true,
          available: true,
          default: true,
        },
        {
          id: "cursor",
          name: "Cursor",
          path: "D:\\app\\Cursor\\Cursor.exe",
          builtIn: true,
          available: true,
          default: false,
        },
        {
          id: "zed",
          name: "Zed",
          path: "",
          builtIn: true,
          available: false,
          default: false,
        },
        {
          id: "system-text",
          name: "System Text Editor",
          path: "/opt/sensitive/editor",
          builtIn: true,
          available: true,
          default: false,
        },
      ],
      customEditors: [],
    });
    vi.mocked(OpenExternalEdit).mockResolvedValue(makeExternalEditSession({ id: "edit-cursor" }) as never);
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    fireEvent.contextMenu(await screen.findByText("demo.txt"), { clientX: 24, clientY: 24 });
    const openWithTrigger = await screen.findByTestId("sftp-menu-open-with");
    await new Promise((resolve) => window.setTimeout(resolve, 175));

    await user.hover(openWithTrigger);

    const submenu = await screen.findByTestId("sftp-menu-open-with-submenu");
    const items = await within(submenu).findAllByRole("menuitem");
    expect(items.map((el) => el.getAttribute("data-testid"))).toEqual([
      "sftp-menu-open-with-editor-vscode",
      "sftp-menu-open-with-editor-cursor",
      "sftp-menu-open-with-editor-system-text",
    ]);
    expect(within(submenu).getByTestId("sftp-menu-open-with-editor-vscode")).toHaveTextContent(
      "externalEdit.settings.defaultBadge"
    );
    expect(within(submenu).queryByText("OpsKat")).not.toBeInTheDocument();
    expect(within(submenu).queryByText("Zed")).not.toBeInTheDocument();

    await user.click(within(submenu).getByTestId("sftp-menu-open-with-editor-cursor"));

    await waitFor(() =>
      expect(OpenExternalEdit).toHaveBeenCalledWith({
        assetId: 101,
        sessionId: "s1",
        remotePath: "/srv/app/demo.txt",
        editorId: "cursor",
      })
    );
    expect(SaveExternalEditSettings).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sftp-menu-open-with")).not.toBeInTheDocument();
  });

  it("shows a disabled empty state inside the Open with submenu when no external editors are available", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue({
      defaultEditorId: builtInEditorID,
      workspaceRoot: "/tmp/opskat-sensitive",
      cleanupRetentionDays: 7,
      maxReadFileSizeMB: 1,
      editors: [
        { id: builtInEditorID, name: "OpsKat", path: "", builtIn: true, available: true, default: true },
        { id: "vscode", name: "VS Code", path: "", builtIn: true, available: false, default: false },
      ],
      customEditors: [],
    });
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    fireEvent.contextMenu(await screen.findByText("demo.txt"), { clientX: 24, clientY: 24 });
    const openWithTrigger = await screen.findByTestId("sftp-menu-open-with");
    await new Promise((resolve) => window.setTimeout(resolve, 175));

    await user.click(openWithTrigger);

    const emptyItem = await screen.findByTestId("sftp-menu-open-with-empty");
    expect(emptyItem).toHaveTextContent("externalEdit.actions.noExternalEditors");
    expect(emptyItem).toBeDisabled();
  });

  it("offers settings, download and the external editor when the built-in editor cannot open the file", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    vi.mocked(OpenExternalEdit).mockRejectedValueOnce(
      new Error("读取远程文件失败: 远程文件过大，无法完整读取: /srv/app/secrets.txt (2097152 bytes > 1048576 bytes)")
    );
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "secrets.txt", isDir: false, size: 2097152, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("secrets.txt"));

    const dialog = await screen.findByTestId("built-in-editor-blocked");
    expect(within(dialog).getByText("externalEdit.builtIn.oversizeReason")).toBeInTheDocument();
    expect(useTabStore.getState().tabs).toHaveLength(0);
    expect(screen.queryByText(/2097152 bytes/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "externalEdit.builtIn.download" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "externalEdit.builtIn.goToSettings" })).toBeInTheDocument();

    vi.mocked(OpenExternalEdit).mockResolvedValue(makeExternalEditSession({ id: "edit-1" }) as never);
    await user.click(within(dialog).getByRole("button", { name: "externalEdit.builtIn.openExternal" }));

    await waitFor(() =>
      expect(OpenExternalEdit).toHaveBeenLastCalledWith({
        assetId: 101,
        sessionId: "s1",
        remotePath: "/srv/app/secrets.txt",
        editorId: "system-text",
      })
    );
    expect(useTabStore.getState().tabs.some((tab) => tab.type === "editor")).toBe(false);
  });

  it("names the undecodable reason instead of the raw backend error", async () => {
    const user = userEvent.setup();
    getExternalEditSettingsMock.mockResolvedValue(makeExternalEditSettings(builtInEditorID));
    vi.mocked(OpenExternalEdit).mockRejectedValueOnce(new Error("当前文件不是可编辑文本文件"));
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "app.bin", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("app.bin"));

    const dialog = await screen.findByTestId("built-in-editor-blocked");
    expect(within(dialog).getByText("externalEdit.builtIn.undecodableReason")).toBeInTheDocument();
    expect(useTabStore.getState().tabs).toHaveLength(0);
  });

  it("keeps double-click on the external editor path unchanged", async () => {
    const user = userEvent.setup();
    vi.mocked(OpenExternalEdit).mockResolvedValue(makeExternalEditSession({ id: "edit-1" }) as never);
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "demo.txt", isDir: false, size: 12, modTime: 0 }]);

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.dblClick(await screen.findByText("demo.txt"));

    await waitFor(() =>
      expect(OpenExternalEdit).toHaveBeenCalledWith({
        assetId: 101,
        sessionId: "s1",
        remotePath: "/srv/app/demo.txt",
        editorId: undefined,
      })
    );
    expect(useTabStore.getState().tabs).toHaveLength(0);
  });

  it("sanitizes apply merge failures before showing them in the file view", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      mergeResult: {
        documentKey: "101:/srv/app/demo.txt",
        primaryDraftSessionId: "conflict",
        fileName: "demo.txt",
        remotePath: "/srv/app/demo.txt",
        localContent: "local\n",
        remoteContent: "remote\n",
        finalContent: "local\n",
        remoteHash: "remote-hash",
      },
      applyMerge: vi.fn(async () => {
        throw new Error("editor path /Applications/SecretEditor.app failed for session ssh-b");
      }),
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: "externalEdit.actions.saveMerge" }));

    expect(await screen.findByText("externalEdit.error.safeActionFailed")).toBeInTheDocument();
    expect(screen.queryByText(/SecretEditor/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ssh-b/)).not.toBeInTheDocument();
  });

  it("sanitizes reread failures inside the pending dialog for recovery decisions", async () => {
    const user = userEvent.setup();
    const resolveConflict = vi.fn(async () => {
      throw new Error("cannot launch C:\\Tools\\SecretEditor.exe for C:\\Users\\owner\\draft.txt");
    });
    useExternalEditStore.setState({
      sessions: {
        recovery: makeExternalEditSession({
          id: "recovery",
          documentKey: "101:/srv/app/recovery.txt",
          remotePath: "/srv/app/recovery.txt",
          remoteRealPath: "/srv/app/recovery.txt",
          state: "dirty",
          saveMode: "manual_restored",
          resumeRequired: true,
        }),
      },
      resolveConflict,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    await user.click(await screen.findByRole("button", { name: "externalEdit.actions.reread" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "externalEdit.actions.reread" })
    );

    expect(await screen.findByText("externalEdit.error.safeActionFailed")).toBeInTheDocument();
    expect(screen.queryByText(/SecretEditor/)).not.toBeInTheDocument();
    expect(screen.queryByText(/owner\\draft/)).not.toBeInTheDocument();
  });

  it("shows runtime conflict in the same three-action matrix", async () => {
    const conflict = makeExternalEditSession({
      id: "runtime-conflict",
      documentKey: "101:/srv/app/runtime-conflict.txt",
      remotePath: "/srv/app/runtime-conflict.txt",
      remoteRealPath: "/srv/app/runtime-conflict.txt",
      state: "conflict",
      recordState: "conflict",
      updatedAt: 30,
    });
    useExternalEditStore.setState({
      sessions: {},
      pendingConflict: {
        status: "conflict_remote_changed",
        session: conflict,
        conflict: { documentKey: conflict.documentKey, primaryDraftSessionId: conflict.id },
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.merge" })).toBeInTheDocument();
    expect(
      within(pendingDialog).getByRole("button", { name: "externalEdit.actions.acceptRemote" })
    ).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.overwrite" })).toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.reread" })
    ).not.toBeInTheDocument();
  });

  // markSessionState 在会话已被移除时返回 nil，SaveResult.Session 因此可能缺席
  // （session.go:797-804，markRemoteMissingConflict 就会这样返回）。面板拿它去找编辑器 tab
  // 时不能崩在渲染里；同时 pendingItems 按 session 建项，没有 session 就没有条目，
  // 弹出来只会是一个空对话框 portal 到 body 上盖住真正在呈现这次失败的界面。
  it("does not open an empty pending dialog for a conflict result that carries no session", async () => {
    useExternalEditStore.setState({
      sessions: {},
      pendingConflict: {
        status: "remote_missing",
        message: "远程文件不存在",
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    expect(await screen.findByTestId("sftp-status-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-pending-dialog")).not.toBeInTheDocument();
  });

  // 每个终端 tab 都常驻一个文件面板（MainPanel.tsx 用 visibility 隐藏而非卸载），而
  // pendingConflict 是全局的一份：别的资产的冲突同样不该让这个面板弹对话框 —— pendingItems
  // 按 assetId 过滤，弹出来还是一个空对话框盖住真正在处理这次冲突的那个面板。
  it("does not open the pending dialog for a conflict that belongs to another asset", async () => {
    const conflict = makeExternalEditSession({
      id: "other-asset-conflict",
      assetId: 202,
      assetName: "asset-202",
      documentKey: "202:/srv/app/other.txt",
      remotePath: "/srv/app/other.txt",
      remoteRealPath: "/srv/app/other.txt",
      state: "conflict",
      recordState: "conflict",
    });
    useExternalEditStore.setState({
      sessions: {},
      pendingConflict: {
        status: "conflict_remote_changed",
        session: conflict,
        conflict: { documentKey: conflict.documentKey, primaryDraftSessionId: conflict.id },
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    expect(await screen.findByTestId("sftp-status-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-pending-dialog")).not.toBeInTheDocument();
  });

  it("shows runtime non-conflict pending in the same three-action matrix", async () => {
    const user = userEvent.setup();
    const pending = makeExternalEditSession({
      id: "runtime-pending",
      documentKey: "101:/srv/app/runtime-pending.txt",
      remotePath: "/srv/app/runtime-pending.txt",
      remoteRealPath: "/srv/app/runtime-pending.txt",
      state: "dirty",
      recordState: "active",
      saveMode: "auto_live",
      pendingReview: true,
      updatedAt: 30,
    });
    const continuePendingSession = vi.fn(async () => ({ ...pending, pendingReview: false, updatedAt: 40 }));
    useExternalEditStore.setState({
      sessions: { [pending.id]: pending },
      continuePendingSession,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    await user.click(
      within(pendingDialog).getByRole("button", { name: /继续修改|externalEdit\.actions\.continueEdit/ })
    );
    expect(continuePendingSession).toHaveBeenCalledWith("runtime-pending", "runtime");
    expect(
      within(pendingDialog).getByRole("button", { name: /继续修改|externalEdit\.actions\.continueEdit/ })
    ).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.reread" })).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.overwrite" })).toBeInTheDocument();
    expect(within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.merge" })).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.acceptRemote" })
    ).not.toBeInTheDocument();
  });

  it("keeps remote-missing and error actions outside the unified 2/3 action matrix", async () => {
    const user = userEvent.setup();
    useExternalEditStore.setState({
      sessions: {
        missing: makeExternalEditSession({
          id: "missing",
          documentKey: "101:/srv/app/missing.txt",
          remotePath: "/srv/app/missing.txt",
          remoteRealPath: "/srv/app/missing.txt",
          state: "remote_missing",
          recordState: "conflict",
          updatedAt: 30,
        }),
        error: makeExternalEditSession({
          id: "error",
          documentKey: "101:/srv/app/error.txt",
          remotePath: "/srv/app/error.txt",
          remoteRealPath: "/srv/app/error.txt",
          recordState: "error",
          lastError: { step: "write_remote_file", summary: "failed", suggestion: "retry", at: 1 },
          updatedAt: 20,
        }),
      },
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await user.click(await screen.findByTestId("external-edit-pending-entry"));
    const pendingDialog = await screen.findByTestId("external-edit-pending-dialog");
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.saveAgain" })).toBeInTheDocument();
    expect(within(pendingDialog).getByRole("button", { name: "externalEdit.actions.viewError" })).toBeInTheDocument();
    expect(within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.merge" })).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.acceptRemote" })
    ).not.toBeInTheDocument();
    expect(
      within(pendingDialog).queryByRole("button", { name: "externalEdit.actions.reread" })
    ).not.toBeInTheDocument();
  });

  it("keeps clipboard residue hidden from file manager runtime surfaces", async () => {
    const clipboard = makeExternalEditSession({
      id: "clipboard",
      documentKey: "101:/srv/app/folder/clipboard-d29e2e94d3cae23119571647cf236bee83860f702e384e36d17305631c609c88.png",
      remotePath: "/srv/app/folder/clipboard-d29e2e94d3cae23119571647cf236bee83860f702e384e36d17305631c609c88.png",
      remoteRealPath: "/srv/app/folder/clipboard-d29e2e94d3cae23119571647cf236bee83860f702e384e36d17305631c609c88.png",
      localPath:
        "C:\\Users\\asus\\AppData\\Local\\com.golutra\\clipboard-images\\clipboard-6607ba08467079f385199f18c460e71b33008a531841e07a90f9b4b613629f88.png",
      workspaceDir: "C:\\Users\\asus\\AppData\\Local\\com.golutra\\clipboard-images",
      state: "conflict",
      recordState: "error",
      resumeRequired: true,
      lastError: { step: "write_remote_file", summary: "failed", suggestion: "retry", at: 1 },
      updatedAt: 50,
    });
    const active = makeExternalEditSession({
      id: "active",
      documentKey: "101:/srv/app/demo.txt",
      remotePath: "/srv/app/demo.txt",
      remoteRealPath: "/srv/app/demo.txt",
      state: "clean",
      dirty: false,
      updatedAt: 40,
    });
    const retainedClipboard = makeExternalEditSession({
      ...clipboard,
      id: "retained-clipboard",
      state: "stale",
      recordState: "conflict",
      supersededBySessionId: "active",
    });
    useExternalEditStore.setState({
      sessions: { active, clipboard, retainedClipboard },
      pendingConflict: {
        status: "conflict_remote_changed",
        message: "clipboard conflict",
        session: clipboard,
        conflict: { documentKey: clipboard.documentKey, primaryDraftSessionId: clipboard.id },
      },
      compareResult: {
        documentKey: clipboard.documentKey,
        primaryDraftSessionId: clipboard.id,
        fileName: "clipboard.png",
        remotePath: clipboard.remotePath,
        localContent: "local",
        remoteContent: "remote",
        readOnly: true,
        session: clipboard,
      },
      mergeResult: {
        documentKey: clipboard.documentKey,
        primaryDraftSessionId: clipboard.id,
        fileName: "clipboard.png",
        remotePath: clipboard.remotePath,
        localContent: "local",
        remoteContent: "remote",
        finalContent: "local",
        remoteHash: "remote-hash",
        session: clipboard,
      },
      selectedError: clipboard,
    });

    render(<FileManagerPanel assetId={101} tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
    expect(screen.queryByText(/clipboard-d29e2e94/)).not.toBeInTheDocument();
    expect(screen.queryByText(/clipboard-images/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-pending-entry")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-pending-dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-retained-drafts")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-compare-dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-edit-merge-dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.error.title")).not.toBeInTheDocument();
    expect(screen.queryByText("externalEdit.recovery.title")).not.toBeInTheDocument();
  });

  it("selects one row on click, toggles with ctrl-click, and takes a range on shift-click", async () => {
    vi.mocked(SFTPListDir).mockResolvedValue([
      { name: "a.log", isDir: false, size: 1, modTime: 0 },
      { name: "b.log", isDir: false, size: 2, modTime: 0 },
      { name: "c.log", isDir: false, size: 3, modTime: 0 },
      { name: "d.log", isDir: false, size: 4, modTime: 0 },
    ]);

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("a.log")).toBeInTheDocument());

    const row = (name: string) => screen.getByText(name).closest("[data-sftp-entry-row]") as HTMLElement;
    const selectedNames = () =>
      Array.from(document.querySelectorAll("[data-sftp-entry-row]"))
        .filter((el) => el.className.includes("bg-primary/15"))
        .map((el) => el.textContent?.match(/^[a-d]\.log/)?.[0])
        .filter(Boolean);

    fireEvent.click(row("b.log"));
    expect(selectedNames()).toEqual(["b.log"]);

    // ctrl-click adds, then removes the same row
    fireEvent.click(row("d.log"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["b.log", "d.log"]);
    fireEvent.click(row("d.log"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["b.log"]);

    // plain click collapses back to a single row
    fireEvent.click(row("a.log"));
    expect(selectedNames()).toEqual(["a.log"]);

    // shift-click takes the whole range from the last clicked row
    fireEvent.click(row("c.log"), { shiftKey: true });
    expect(selectedNames()).toEqual(["a.log", "b.log", "c.log"]);
  });

  it("clears the selection when clicking empty space below the rows", async () => {
    vi.mocked(SFTPListDir).mockResolvedValue([{ name: "a.log", isDir: false, size: 1, modTime: 0 }]);

    const { container } = render(
      <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />
    );
    await waitFor(() => expect(screen.getByText("a.log")).toBeInTheDocument());

    const row = screen.getByText("a.log").closest("[data-sftp-entry-row]") as HTMLElement;
    fireEvent.click(row);
    expect(row.className).toContain("bg-primary/15");

    const scroller = container.querySelector("[data-sftp-entry-row]")!.closest("div.text-xs")!.parentElement!;
    fireEvent.click(scroller);
    expect((screen.getByText("a.log").closest("[data-sftp-entry-row]") as HTMLElement).className).not.toContain(
      "bg-primary/15"
    );
  });

  it("moves a dragged file into a dropped folder", async () => {
    mockDirListings({
      "/srv/app": [
        { name: "logs", isDir: true, size: 0, modTime: 0 },
        { name: "app.log", isDir: false, size: 42, modTime: 0 },
      ] as sftp_svc.FileEntry[],
    });

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText("app.log")).toBeInTheDocument());

    const fileRow = screen.getByText("app.log").closest("[data-sftp-entry-row]");
    const folderRow = screen.getByText("logs").closest("[data-sftp-entry-row]");
    expect(fileRow).toBeTruthy();
    expect(folderRow).toBeTruthy();

    const dataTransfer = createDragDataTransfer();
    fireEvent.dragStart(fileRow!, { dataTransfer });
    fireEvent.dragOver(folderRow!, { dataTransfer });
    fireEvent.drop(folderRow!, { dataTransfer });

    await waitFor(() => {
      expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/app.log", "/srv/app/logs/app.log");
    });
  });

  it("moves a file when pointer-dragged onto a folder row", async () => {
    mockDirListings({
      "/srv/app": [
        { name: "logs", isDir: true, size: 0, modTime: 0 },
        { name: "app.log", isDir: false, size: 42, modTime: 0 },
      ] as sftp_svc.FileEntry[],
    });

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText("app.log")).toBeInTheDocument());

    const fileRow = screen.getByText("app.log").closest("[data-sftp-entry-row]");
    const folderRow = screen.getByText("logs").closest("[data-sftp-entry-row]");
    expect(fileRow).toBeTruthy();
    expect(folderRow).toBeTruthy();

    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(folderRow as Element);

    try {
      fireEvent.pointerDown(fileRow!, { button: 0, buttons: 1, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerMove(fileRow!, { buttons: 1, clientX: 48, clientY: 48, pointerId: 1 });
      fireEvent.pointerUp(fileRow!, { button: 0, clientX: 48, clientY: 48, pointerId: 1 });

      await waitFor(() => {
        expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/app.log", "/srv/app/logs/app.log");
      });
    } finally {
      elementFromPoint.mockRestore();
    }
  });

  it("moves a file up one level when it is pointer-dragged onto the .. row", async () => {
    mockDirListings({ "/srv/app": [fileEntry("app.log")] });

    render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
    await screen.findByText("app.log");

    const fileRow = rowOf("app.log");
    const parentRow = rowOf("..");
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(parentRow);

    try {
      fireEvent.pointerDown(fileRow, { button: 0, buttons: 1, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerMove(fileRow, { buttons: 1, clientX: 48, clientY: 48, pointerId: 1 });
      // 落点在 ".." 上时也要说清这一放会执行什么，和目录行一致。
      expect(within(parentRow).getByTestId("sftp-drop-hint")).toBeInTheDocument();
      fireEvent.pointerUp(fileRow, { button: 0, clientX: 48, clientY: 48, pointerId: 1 });

      await waitFor(() => {
        expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/app.log", "/srv/app.log");
      });
    } finally {
      elementFromPoint.mockRestore();
    }
  });

  describe("directory tree", () => {
    it("expands a directory in place without changing the current path", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d"), fileEntry("app.log")],
        "/srv/app/conf.d": [fileEntry("default.conf")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");

      fireEvent.click(expandToggle("/srv/app/conf.d"));

      expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app/conf.d");
      await screen.findByText("default.conf");
      expect(rowOf("conf.d").dataset.sftpDepth).toBe("0");
      expect(rowOf("default.conf").dataset.sftpDepth).toBe("1");
      expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/app");
      expect(screen.getByTestId("sftp-path-input")).toHaveValue("/srv/app");
    });

    it("shows a loading placeholder for a child layer that is still being fetched", async () => {
      let resolveChild: (entries: sftp_svc.FileEntry[]) => void = () => {};
      mockDirListings({
        "/srv/app": [dirEntry("conf.d")],
        "/srv/app/conf.d": new Promise<sftp_svc.FileEntry[]>((resolve) => {
          resolveChild = resolve;
        }),
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");

      fireEvent.click(expandToggle("/srv/app/conf.d"));

      expect(await screen.findByText("sftp.tree.loading")).toBeInTheDocument();
      resolveChild([fileEntry("default.conf")]);
      await screen.findByText("default.conf");
      expect(screen.queryByText("sftp.tree.loading")).toBeNull();
    });

    it("marks an expanded but empty child layer as an empty directory", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d"), fileEntry("app.log")],
        "/srv/app/conf.d": [],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");

      fireEvent.click(expandToggle("/srv/app/conf.d"));

      const placeholder = await screen.findByText("sftp.empty");
      expect(placeholder.closest("[data-sftp-depth]")?.getAttribute("data-sftp-depth")).toBe("1");
      expect(screen.getByText("app.log")).toBeInTheDocument();
    });

    it("reports a denied child layer with its reason and retries it in place", async () => {
      vi.mocked(SFTPListDir).mockImplementation((_sessionId: string, path: string) => {
        if (path === "/srv/app") return Promise.resolve([dirEntry("conf.d"), dirEntry("logs")]);
        if (path !== "/srv/app/conf.d") return Promise.resolve([]);
        return listDirCalls(path).length === 1
          ? Promise.reject(new Error("permission denied"))
          : Promise.resolve([fileEntry("default.conf")]);
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");

      fireEvent.click(expandToggle("/srv/app/conf.d"));

      expect(await screen.findByText(/permission denied/)).toBeInTheDocument();
      expect(screen.getByText("logs")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "sftp.retry" }));

      await screen.findByText("default.conf");
      expect(screen.queryByText(/permission denied/)).toBeNull();
    });

    it("re-renders a remembered layer from cache while refreshing it in the background", async () => {
      let resolveSecond: (entries: sftp_svc.FileEntry[]) => void = () => {};
      mockDirListings({
        "/srv/app": [dirEntry("conf.d")],
        "/srv/app/conf.d": [
          [fileEntry("default.conf")],
          new Promise<sftp_svc.FileEntry[]>((resolve) => {
            resolveSecond = resolve;
          }),
        ],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");

      fireEvent.click(expandToggle("/srv/app/conf.d"));
      await screen.findByText("default.conf");

      fireEvent.click(expandToggle("/srv/app/conf.d"));
      expect(screen.queryByText("default.conf")).toBeNull();

      fireEvent.click(expandToggle("/srv/app/conf.d"));
      // 后台刷新还在飞行中：缓存条目必须立刻可见，而不是退回加载中占位。
      expect(screen.getByText("default.conf")).toBeInTheDocument();
      expect(screen.queryByText("sftp.tree.loading")).toBeNull();
      expect(listDirCalls("/srv/app/conf.d")).toHaveLength(2);

      resolveSecond([fileEntry("renamed.conf")]);
      await screen.findByText("renamed.conf");
      expect(screen.queryByText("default.conf")).toBeNull();
    });

    it("invalidates every expanded layer when the panel is refreshed", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d")],
        "/srv/app/conf.d": [[fileEntry("old.conf")], [fileEntry("new.conf")]],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");
      fireEvent.click(expandToggle("/srv/app/conf.d"));
      await screen.findByText("old.conf");

      fireEvent.click(screen.getByTitle("sftp.refresh"));

      await screen.findByText("new.conf");
      expect(screen.queryByText("old.conf")).toBeNull();
      expect(listDirCalls("/srv/app")).toHaveLength(2);
    });

    it("keeps the expanded layers remembered by absolute path across a re-root", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d"), dirEntry("logs")],
        "/srv/app/conf.d": [fileEntry("default.conf")],
        "/srv/app/logs": [fileEntry("access.log")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");
      fireEvent.click(expandToggle("/srv/app/conf.d"));
      await screen.findByText("default.conf");

      fireEvent.doubleClick(rowOf("logs"));
      await screen.findByText("access.log");
      expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/app/logs");
      expect(screen.queryByText("default.conf")).toBeNull();

      fireEvent.click(screen.getByTitle("sftp.parentDir"));

      expect(await screen.findByText("default.conf")).toBeInTheDocument();
      expect(rowOf("default.conf").dataset.sftpDepth).toBe("1");
    });

    it("re-requests a remembered layer whose cache was dropped while another root was in view", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d"), dirEntry("logs")],
        "/srv/app/conf.d": [fileEntry("default.conf")],
        "/srv/app/logs": [fileEntry("access.log")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");
      fireEvent.click(expandToggle("/srv/app/conf.d"));
      await screen.findByText("default.conf");

      fireEvent.doubleClick(rowOf("logs"));
      await screen.findByText("access.log");
      fireEvent.click(screen.getByTitle("sftp.refresh"));
      await screen.findByText("access.log");

      fireEvent.click(screen.getByTitle("sftp.parentDir"));

      expect(await screen.findByText("default.conf")).toBeInTheDocument();
      expect(screen.queryByText("sftp.tree.loading")).toBeNull();
    });

    it("acts on the absolute path of a row that lives in an expanded child layer", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("conf.d")],
        "/srv/app/conf.d": [fileEntry("default.conf")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("conf.d");
      fireEvent.click(expandToggle("/srv/app/conf.d"));
      await screen.findByText("default.conf");

      fireEvent.contextMenu(screen.getByText("default.conf"), { clientX: 24, clientY: 24 });
      await screen.findByRole("button", { name: "sftp.menu.copyFilePath" });
      await new Promise((resolve) => window.setTimeout(resolve, 175));
      fireEvent.click(screen.getByRole("button", { name: "sftp.menu.copyFilePath" }));

      await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith("/srv/app/conf.d/default.conf"));
    });
  });

  describe("collapsed chains, indentation cap and extended drag targets", () => {
    function segmentOf(text: string): HTMLElement {
      return screen.getByText(text).closest("[data-sftp-entry-path]") as HTMLElement;
    }

    it("renders a file-less single-child directory chain as one row with independently expandable segments", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a")],
        "/srv/app/a": [dirEntry("b")],
        "/srv/app/a/b": [fileEntry("note.txt")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("a");

      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");

      // "a" and "b" render as one merged row, each independently addressable.
      expect(screen.getByText("a").closest("[data-sftp-entry-row]")).toBe(
        screen.getByText("b").closest("[data-sftp-entry-row]")
      );
      expect(SFTPListDir).not.toHaveBeenCalledWith("s1", "/srv/app/a/b");

      fireEvent.click(expandToggle("/srv/app/a/b"));
      await screen.findByText("note.txt");
      expect(rowOf("note.txt").dataset.sftpDepth).toBe("1");

      // collapsing the first segment breaks the merge and hides everything below it.
      fireEvent.click(expandToggle("/srv/app/a"));
      expect(screen.queryByText("b")).toBeNull();
      expect(screen.queryByText("note.txt")).toBeNull();
      expect(screen.getByText("a")).toBeInTheDocument();
    });

    it("navigates to the exact segment that was double-clicked inside a collapsed chain", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a")],
        "/srv/app/a": [dirEntry("b")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("a");
      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");

      fireEvent.doubleClick(screen.getByText("a"));

      await waitFor(() => expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/app/a"));
    });

    it("plans an overflowing collapsed chain so the deepest segment stays inside the row width", () => {
      // 真机实测:面板内容宽 279px、深度 1 的六段链把最深段的展开按钮画到面板右缘之外 23px,
      // 而行的 overflow-x 是 visible —— 它既不被裁掉也点不到。首段与最深段必须都留下,中段折进
      // 一个省略号,省略号自己代表被省略的最深一段(点它换根过去,链里的目录不会因此无法抵达)。
      const chain = ["lvl6", "lvl7", "lvl8", "lvl9", "lvl10", "lvl11"];
      const plan = planChainRender(chain, 1, 279, 60);

      expect(plan.width).toBeLessThanOrEqual(plan.available);
      expect(plan.items).toEqual([
        { kind: "segment", index: 0 },
        { kind: "ellipsis", index: 4 },
        { kind: "segment", index: 5 },
      ]);
    });

    it("keeps every segment of a collapsed chain that fits the row width", () => {
      const chain = ["lvl6", "lvl7", "lvl8", "lvl9", "lvl10", "lvl11"];
      const plan = planChainRender(chain, 1, 1200, 60);

      expect(plan.width).toBeLessThanOrEqual(plan.available);
      expect(plan.items.map((item) => item.kind)).toEqual(Array(chain.length).fill("segment"));
    });

    it("elides the middle of an overflowing chain and keeps the deepest segment clickable", async () => {
      const levels = ["lvl6", "lvl7", "lvl8", "lvl9", "lvl10", "lvl11"];
      const pathOf = (upTo: number) => `/srv/app/${levels.slice(0, upTo + 1).join("/")}`;
      const listings: Record<string, sftp_svc.FileEntry[]> = { "/srv/app": [dirEntry("lvl6"), fileEntry("keep.log")] };
      levels.forEach((_, i) => {
        listings[pathOf(i)] = i + 1 < levels.length ? [dirEntry(levels[i + 1])] : [fileEntry("deep.conf")];
      });
      mockDirListings(listings);

      // 真机实测的面板内容宽度(默认 280 的面板内是 279px)。
      const widthSpy = mockMeasuredPanelWidth(279);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
        await screen.findByText("lvl6");
        // 每一步都点当前最深那一段:它是链继续往下走的唯一入口,任何深度下都必须在行内且可点。
        for (let i = 0; i < levels.length - 1; i += 1) {
          fireEvent.click(expandToggle(pathOf(i)));
          await screen.findByText(levels[i + 1]);
        }

        const chainRow = rowOf("lvl6");
        expect(within(chainRow).getByTestId(`sftp-expand-${pathOf(0)}`)).toBeInTheDocument();
        expect(within(chainRow).getByTestId(`sftp-expand-${pathOf(levels.length - 1)}`)).toBeInTheDocument();
        for (const middle of [1, 2, 3, 4]) {
          expect(within(chainRow).queryByTestId(`sftp-expand-${pathOf(middle)}`)).toBeNull();
        }
        // 省略号自己是入口:点它换根到被省略的最深一段,那些目录不因省略而无法抵达。
        fireEvent.click(within(chainRow).getByTestId(`sftp-chain-ellipsis-${pathOf(4)}`));
        await waitFor(() => expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe(pathOf(4)));
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("caps indentation growth once depth exceeds the panel's width budget", async () => {
      const depthCount = 12;
      const listings: Record<string, sftp_svc.FileEntry[]> = {};
      let path = "/srv/app";
      for (let i = 0; i < depthCount; i += 1) {
        // each level also holds a file so the chain never collapses; indentation must
        // still be observable across 12 distinct rows rather than one merged row.
        listings[path] = [dirEntry(`d${i}`), fileEntry(`f${i}.txt`)];
        path = `${path}/d${i}`;
      }
      listings[path] = [fileEntry("leaf.txt")];
      mockDirListings(listings);

      const widthSpy = mockMeasuredPanelWidth(200);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
        await screen.findByText("d0");

        let dirPath = "/srv/app/d0";
        for (let i = 0; i < depthCount; i += 1) {
          fireEvent.click(expandToggle(dirPath));
          const nextLabel = i + 1 < depthCount ? `d${i + 1}` : "leaf.txt";
          await screen.findByText(nextLabel);
          dirPath = `${dirPath}/d${i + 1}`;
        }

        const shallowPadding = parseFloat(rowOf("d1").style.paddingLeft);
        const deepPadding = parseFloat(rowOf("leaf.txt").style.paddingLeft);
        // 12 levels at the fixed 12px step would add >130px; capped growth must land far below that.
        expect(deepPadding - shallowPadding).toBeLessThan(60);
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("keeps a long file name readable by eliding its middle instead of its end", async () => {
      const longName = "extremely-descriptive-nginx-configuration-file-name-for-testing.conf";
      vi.mocked(SFTPListDir).mockResolvedValue([{ name: longName, isDir: false, size: 1, modTime: 0 }]);

      const widthSpy = mockMeasuredPanelWidth(160);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);

        await waitFor(() => {
          const rows = document.querySelectorAll("[data-sftp-entry-row]");
          expect(rows.length).toBeGreaterThan(0);
        });

        // the ".." parent-directory row renders first when currentPath !== "/"; the file is last.
        const rows = document.querySelectorAll("[data-sftp-entry-row]");
        const row = rows[rows.length - 1] as HTMLElement;
        const rendered = row.textContent ?? "";
        expect(rendered).not.toContain(longName);
        expect(rendered).toContain("…");
        expect(rendered.startsWith(longName.slice(0, 3))).toBe(true);
        expect(rendered.includes(longName.slice(-2))).toBe(true);
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("highlights and moves a drop onto a deeply nested expanded directory", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("x"), fileEntry("item.log")],
        // "y" also holds a file so "x"/"y" stay two distinct rows instead of one merged chain.
        "/srv/app/x": [dirEntry("y"), fileEntry("readme.txt")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("item.log");
      fireEvent.click(expandToggle("/srv/app/x"));
      await screen.findByText("y");

      const fileRow = screen.getByText("item.log").closest("[data-sftp-entry-row]")!;
      const deepRow = screen.getByText("y").closest("[data-sftp-entry-row]")!;
      const dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(fileRow, { dataTransfer });
      fireEvent.dragOver(deepRow, { dataTransfer });
      expect(deepRow.className).toContain("bg-primary/10");
      fireEvent.drop(deepRow, { dataTransfer });

      await waitFor(() => {
        expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/item.log", "/srv/app/x/y/item.log");
      });
    });

    it("moves a drop onto a specific segment of a collapsed chain rather than the deepest one", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a"), fileEntry("item.log")],
        "/srv/app/a": [dirEntry("b")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("item.log");
      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");

      const fileRow = screen.getByText("item.log").closest("[data-sftp-entry-row]")!;
      const segmentA = segmentOf("a");
      const dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(fileRow, { dataTransfer });
      fireEvent.dragOver(segmentA, { dataTransfer });
      fireEvent.drop(segmentA, { dataTransfer });

      await waitFor(() => {
        expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/item.log", "/srv/app/a/item.log");
      });
    });

    it("describes the move the drop will perform on the segment it landed on", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a"), fileEntry("item.log")],
        "/srv/app/a": [dirEntry("b")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("item.log");
      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");

      const fileRow = screen.getByText("item.log").closest("[data-sftp-entry-row]") as HTMLElement;
      const segmentA = segmentOf("a");
      const segmentB = segmentOf("b");
      const dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(fileRow, { dataTransfer });
      fireEvent.dragOver(segmentA, { dataTransfer });

      // the description sits on the segment that was actually hit, not on the deepest one.
      expect(within(segmentA).getByTestId("sftp-drop-hint")).toBeInTheDocument();
      expect(within(segmentB).queryByTestId("sftp-drop-hint")).toBeNull();

      fireEvent.dragEnd(fileRow, { dataTransfer });
      expect(screen.queryByTestId("sftp-drop-hint")).toBeNull();
    });

    it("rejects dropping a directory onto itself or onto the directory it already lives in", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a")],
        "/srv/app/a": [dirEntry("b")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("a");
      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");

      const bRow = screen.getByText("b").closest("[data-sftp-entry-row]")!;
      const segmentA = segmentOf("a");

      // dropping "b" onto itself
      let dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(bRow, { dataTransfer });
      fireEvent.dragOver(bRow, { dataTransfer });
      expect(bRow.className).not.toContain("bg-primary/10");
      fireEvent.drop(bRow, { dataTransfer });

      // dropping "b" onto "a", the directory it is already in
      dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(bRow, { dataTransfer });
      fireEvent.dragOver(segmentA, { dataTransfer });
      expect(segmentA.className).not.toContain("bg-primary/10");
      fireEvent.drop(segmentA, { dataTransfer });

      await new Promise((resolve) => window.setTimeout(resolve, 0));
      expect(SFTPRename).not.toHaveBeenCalled();
    });

    it("does not treat a file row as a valid drop target", async () => {
      mockDirListings({
        "/srv/app": [fileEntry("a.log"), fileEntry("b.log")],
      });

      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("a.log");
      await screen.findByText("b.log");

      const sourceRow = screen.getByText("a.log").closest("[data-sftp-entry-row]")!;
      const fileTargetRow = screen.getByText("b.log").closest("[data-sftp-entry-row]")!;
      const dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(sourceRow, { dataTransfer });
      fireEvent.dragOver(fileTargetRow, { dataTransfer });
      expect(fileTargetRow.className).not.toContain("bg-primary/10");
      fireEvent.drop(fileTargetRow, { dataTransfer });

      await new Promise((resolve) => window.setTimeout(resolve, 0));
      expect(SFTPRename).not.toHaveBeenCalled();
    });
  });
  describe("tree guides, ancestor lineage and the date column", () => {
    /** 每层都额外放一个文件,独子链折叠因此不生效 —— 用来观察逐级的参考线与祖先链。 */
    function nestedListings(levels: number) {
      const listings: Record<string, sftp_svc.FileEntry[]> = {};
      let path = "/srv/app";
      for (let i = 0; i < levels; i += 1) {
        listings[path] = [dirEntry(`d${i}`), fileEntry(`f${i}.txt`)];
        path = `${path}/d${i}`;
      }
      listings[path] = [fileEntry("leaf.txt")];
      return listings;
    }

    async function expandChain(levels: number) {
      let dirPath = "/srv/app/d0";
      for (let i = 0; i < levels; i += 1) {
        fireEvent.click(expandToggle(dirPath));
        await screen.findByText(i + 1 < levels ? `d${i + 1}` : "leaf.txt");
        dirPath = `${dirPath}/d${i + 1}`;
      }
    }

    const guidesOf = (row: HTMLElement) => Array.from(row.querySelectorAll<HTMLElement>("[data-sftp-guide-depth]"));
    const leftOf = (el: HTMLElement) => parseFloat(el.style.left);
    /** 行内容的起点(缩进位置);参考线要落在祖先的这个位置上,而不是面板边缘。 */
    const contentLeftOf = (row: HTMLElement) => parseFloat(row.style.paddingLeft);

    it("draws one vertical guide at each ancestor's own indent position", async () => {
      mockDirListings(nestedListings(3));
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("d0");
      await expandChain(3);

      expect(guidesOf(rowOf("d0"))).toHaveLength(0);
      expect(guidesOf(rowOf("d1"))).toHaveLength(1);

      const guides = guidesOf(rowOf("leaf.txt"));
      expect(guides.map((guide) => guide.dataset.sftpGuideDepth)).toEqual(["0", "1", "2"]);
      expect(guides.map(leftOf)).toEqual([
        contentLeftOf(rowOf("d0")),
        contentLeftOf(rowOf("d1")),
        contentLeftOf(rowOf("d2")),
      ]);
    });

    it("keeps one guide per ancestor once indentation is capped in a narrow panel", async () => {
      const levels = 12;
      mockDirListings(nestedListings(levels));
      const widthSpy = mockMeasuredPanelWidth(200);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={200} onWidthChange={vi.fn()} />);
        await screen.findByText("d0");
        await expandChain(levels);

        const guides = guidesOf(rowOf("leaf.txt"));
        expect(guides).toHaveLength(levels);
        // 封顶后每级只差极小量,但每一级祖先仍各有一条线,且都落在那一级自己的缩进位置上。
        const lefts = guides.map(leftOf);
        expect(lefts.every((left, i) => i === 0 || left > lefts[i - 1])).toBe(true);
        expect(lefts[levels - 1]).toBe(contentLeftOf(rowOf(`d${levels - 1}`)));
        expect(lefts[levels - 2]).toBe(contentLeftOf(rowOf(`d${levels - 2}`)));
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("connects a row to its immediate parent's guide", async () => {
      mockDirListings(nestedListings(2));
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("d0");
      await expandChain(2);

      const leaf = rowOf("leaf.txt");
      const connector = leaf.querySelector<HTMLElement>("[data-sftp-guide-connector]") as HTMLElement;
      expect(connector).not.toBeNull();
      expect(leftOf(connector)).toBe(contentLeftOf(rowOf("d1")));
      expect(leftOf(connector) + parseFloat(connector.style.width)).toBe(contentLeftOf(leaf));
    });

    it("highlights the whole ancestor chain while a deep row is hovered", async () => {
      mockDirListings(nestedListings(3));
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("d0");
      await expandChain(3);

      fireEvent.mouseOver(rowOf("leaf.txt"));
      expect(rowOf("d0").dataset.sftpHoverLineage).toBe("true");
      expect(rowOf("d1").dataset.sftpHoverLineage).toBe("true");
      expect(rowOf("d2").dataset.sftpHoverLineage).toBe("true");
      expect(rowOf("f0.txt").dataset.sftpHoverLineage).toBeUndefined();
      expect(rowOf("f2.txt").dataset.sftpHoverLineage).toBeUndefined();

      fireEvent.mouseOver(rowOf("f0.txt"));
      expect(rowOf("d0").dataset.sftpHoverLineage).toBeUndefined();
      expect(rowOf("d1").dataset.sftpHoverLineage).toBeUndefined();
    });

    it("highlights the ancestor chain of the selected row", async () => {
      mockDirListings(nestedListings(3));
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("d0");
      await expandChain(3);

      fireEvent.click(rowOf("leaf.txt"));
      await waitFor(() => expect(rowOf("d2").dataset.sftpLineage).toBe("true"));
      expect(rowOf("d0").dataset.sftpLineage).toBe("true");
      expect(rowOf("d1").dataset.sftpLineage).toBe("true");
      expect(rowOf("f1.txt").dataset.sftpLineage).toBeUndefined();

      fireEvent.click(rowOf("f0.txt"));
      await waitFor(() => expect(rowOf("d0").dataset.sftpLineage).toBeUndefined());
      expect(rowOf("d2").dataset.sftpLineage).toBeUndefined();
    });

    it("keeps guides and lineage coherent when the parent is a collapsed chain", async () => {
      mockDirListings({
        "/srv/app": [dirEntry("a")],
        "/srv/app/a": [dirEntry("b")],
        "/srv/app/a/b": [fileEntry("note.txt")],
      });
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("a");
      fireEvent.click(expandToggle("/srv/app/a"));
      await screen.findByText("b");
      fireEvent.click(expandToggle("/srv/app/a/b"));
      await screen.findByText("note.txt");

      const chainRow = rowOf("a");
      expect(rowOf("b")).toBe(chainRow);
      // 折叠链在树里就是一行,它下面的行只挂一级 —— 参考线跟着落在链行自己的缩进位置上。
      const guides = guidesOf(rowOf("note.txt"));
      expect(guides).toHaveLength(1);
      expect(leftOf(guides[0])).toBe(contentLeftOf(chainRow));

      fireEvent.mouseOver(rowOf("note.txt"));
      expect(chainRow.dataset.sftpHoverLineage).toBe("true");

      fireEvent.click(rowOf("note.txt"));
      await waitFor(() => expect(chainRow.dataset.sftpLineage).toBe("true"));
    });

    it("drops the date on directory rows and keeps size plus date on file rows", async () => {
      const modTime = Math.floor(new Date(2026, 2, 4, 10, 0, 0).getTime() / 1000);
      mockDirListings({
        "/srv/app": [
          { name: "logs", isDir: true, size: 0, modTime } as sftp_svc.FileEntry,
          { name: "app.log", isDir: false, size: 2048, modTime } as sftp_svc.FileEntry,
        ],
      });
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("app.log");

      expect(within(rowOf("app.log")).getByText(formatBytes(2048))).toBeInTheDocument();
      expect(within(rowOf("app.log")).getByText(formatDate(modTime))).toBeInTheDocument();
      expect(within(rowOf("logs")).queryByText(formatDate(modTime))).toBeNull();
    });

    it("gives the name the width freed by a missing date column", async () => {
      const base = "very-long-remote-entry-name-that-must-be-elided-in-a-narrow-panel";
      mockDirListings({ "/srv/app": [dirEntry(`d-${base}`), fileEntry(`f-${base}`)] });
      const widthSpy = mockMeasuredPanelWidth(320);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={320} onWidthChange={vi.fn()} />);
        const dirLabel = (await screen.findByTitle(`d-${base}`)).textContent ?? "";
        const fileLabel = screen.getByTitle(`f-${base}`).textContent ?? "";

        // 同长度、同深度的两个名字:目录行不画日期,那份宽度必须落到名字上。
        expect(fileLabel).toContain("…");
        expect(dirLabel.length).toBeGreaterThan(fileLabel.length);
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("keeps the date column at the panel's default width", async () => {
      const modTime = Math.floor(new Date(2026, 2, 4, 10, 0, 0).getTime() / 1000);
      mockDirListings({
        "/srv/app": [{ name: "app.log", isDir: false, size: 2048, modTime } as sftp_svc.FileEntry],
      });
      // 默认宽度(sftpStore 的 280)的面板内实测只有 279px 内容宽:阈值踩在默认宽度上,
      // 用户不拖宽面板就永远看不到日期。
      const widthSpy = mockMeasuredPanelWidth(279);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />);
        await screen.findByText("app.log");

        expect(within(rowOf("app.log")).getByText(formatDate(modTime))).toBeInTheDocument();
      } finally {
        widthSpy.mockRestore();
      }
    });

    it("collapses the whole date column while the panel is narrower than the column budget", async () => {
      const modTime = Math.floor(new Date(2026, 2, 4, 10, 0, 0).getTime() / 1000);
      mockDirListings({
        "/srv/app": [{ name: "app.log", isDir: false, size: 2048, modTime } as sftp_svc.FileEntry],
      });
      // 被拖到明显比默认宽度窄(阈值 240 以下)的面板才收起整列。
      const widthSpy = mockMeasuredPanelWidth(210);
      try {
        render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={210} onWidthChange={vi.fn()} />);
        await screen.findByText("app.log");

        expect(within(rowOf("app.log")).getByText(formatBytes(2048))).toBeInTheDocument();
        expect(within(rowOf("app.log")).queryByText(formatDate(modTime))).toBeNull();
      } finally {
        widthSpy.mockRestore();
      }
    });
  });
  describe("same-name conflicts", () => {
    const panel = () => <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={vi.fn()} />;

    beforeEach(() => {
      vi.mocked(StatLocalPaths).mockImplementation(async (paths) =>
        paths.map((path) => ({ path, isDir: false, size: 0, modTime: 0, error: "not found" }))
      );
    });

    async function uploadViaButton(localPath: string) {
      const user = userEvent.setup();
      vi.mocked(SFTPSelectUploadFile).mockResolvedValue(localPath);
      const statusBar = screen.getByTestId("sftp-status-bar");
      await user.click(within(statusBar).getByRole("button", { name: "sftp.uploadTo" }));
      await user.click(await screen.findByRole("menuitem", { name: "sftp.upload" }));
    }

    it("asks before uploading over an existing file and shows the target with both sides", async () => {
      mockTargetStats({ "/srv/app/report.txt": existingFile("/srv/app/report.txt", "/srv/app/report_copy.txt") });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      await uploadViaButton("/home/me/report.txt");

      const dialog = await screen.findByTestId("file-conflict-dialog");
      expect(within(dialog).getByTestId("file-conflict-target")).toHaveTextContent("/srv/app/report.txt");
      expect(within(dialog).getByText("fileConflict.existing")).toBeInTheDocument();
      expect(within(dialog).getByText("2.0 KB")).toBeInTheDocument();
      expect(SFTPStatTargets).toHaveBeenCalledWith("s1", ["/srv/app/report.txt"]);
      expect(SFTPUploadFile).not.toHaveBeenCalled();
    });

    it("shows the local file's size and modified time as the incoming side of an upload conflict", async () => {
      mockTargetStats({ "/srv/app/report.txt": existingFile("/srv/app/report.txt", "/srv/app/report_copy.txt") });
      const localModTime = 1_710_000_000_000;
      vi.mocked(StatLocalPaths).mockResolvedValue([
        { path: "/home/me/report.txt", isDir: false, size: 5120, modTime: localModTime },
      ]);
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      await uploadViaButton("/home/me/report.txt");

      const dialog = await screen.findByTestId("file-conflict-dialog");
      expect(StatLocalPaths).toHaveBeenCalledWith(["/home/me/report.txt"]);
      expect(within(dialog).getByText("5.0 KB")).toBeInTheDocument();
      expect(within(dialog).getByText(new Date(localModTime).toLocaleString())).toBeInTheDocument();
      expect(within(dialog).queryByText("fileConflict.unknown")).toBeNull();
    });

    it("skips the upload when the user chooses skip", async () => {
      mockTargetStats({ "/srv/app/report.txt": existingFile("/srv/app/report.txt", "/srv/app/report_copy.txt") });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
      await uploadViaButton("/home/me/report.txt");

      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.skip" }));

      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPUploadFile).not.toHaveBeenCalled();
    });

    it("uploads under the _copy name when the user keeps both", async () => {
      mockTargetStats({ "/srv/app/report.txt": existingFile("/srv/app/report.txt", "/srv/app/report_copy.txt") });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
      await uploadViaButton("/home/me/report.txt");

      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.keepBoth" }));

      await waitFor(() =>
        expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/report.txt", "/srv/app/report_copy.txt")
      );
    });

    it("uploads onto the existing path when the user overwrites", async () => {
      mockTargetStats({ "/srv/app/report.txt": existingFile("/srv/app/report.txt", "/srv/app/report_copy.txt") });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
      await uploadViaButton("/home/me/report.txt");

      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.overwrite" }));

      await waitFor(() =>
        expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/report.txt", "/srv/app/report.txt")
      );
    });

    it("aborts the item instead of overwriting when the existence check fails", async () => {
      mockTargetStats({ "/srv/app/report.txt": { error: "permission denied" } });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
      await uploadViaButton("/home/me/report.txt");

      await waitFor(() => expect(toastError).toHaveBeenCalled());
      expect(screen.queryByTestId("file-conflict-dialog")).toBeNull();
      expect(SFTPUploadFile).not.toHaveBeenCalled();
    });

    it("aborts the whole upload when the existence check itself is rejected", async () => {
      vi.mocked(SFTPStatTargets).mockRejectedValue(new Error("session closed"));
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));
      await uploadViaButton("/home/me/report.txt");

      await waitFor(() => expect(toastError).toHaveBeenCalledWith("session closed"));
      expect(SFTPUploadFile).not.toHaveBeenCalled();
    });

    it("checks native drops and applies one decision to the remaining conflicts", async () => {
      mockTargetStats({
        "/srv/app/a.txt": existingFile("/srv/app/a.txt", "/srv/app/a_copy.txt"),
        "/srv/app/b.txt": existingFile("/srv/app/b.txt", "/srv/app/b_copy.txt"),
      });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      dropNativeFiles(["/home/me/a.txt", "/home/me/b.txt", "/home/me/c.txt"]);

      const dialog = await screen.findByTestId("file-conflict-dialog");
      expect(SFTPStatTargets).toHaveBeenCalledTimes(1);
      expect(SFTPStatTargets).toHaveBeenCalledWith("s1", ["/srv/app/a.txt", "/srv/app/b.txt", "/srv/app/c.txt"]);
      fireEvent.click(within(dialog).getByLabelText("fileConflict.applyToRest"));
      fireEvent.click(within(dialog).getByRole("button", { name: "fileConflict.keepBoth" }));

      await waitFor(() => expect(SFTPUploadFile).toHaveBeenCalledTimes(3));
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/a.txt", "/srv/app/a_copy.txt");
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/b.txt", "/srv/app/b_copy.txt");
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/c.txt", "/srv/app/c.txt");
      expect(screen.queryByTestId("file-conflict-dialog")).toBeNull();
    });

    it("reports an upload the backend refuses to start", async () => {
      vi.mocked(SFTPUploadFile).mockRejectedValueOnce(new Error("stat /home/me/gone.txt: no such file"));
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      await uploadViaButton("/home/me/gone.txt");

      await waitFor(() => expect(toastError).toHaveBeenCalledWith("stat /home/me/gone.txt: no such file"));
    });

    it("never lets two items of one batch land on the same target", async () => {
      // a.txt 已存在，保留两者落到 a_copy.txt；同一批里另有一个本就叫 a_copy.txt 的项（远端空闲）。
      mockTargetStats({ "/srv/app/a.txt": existingFile("/srv/app/a.txt", "/srv/app/a_copy.txt") });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      dropNativeFiles(["/home/me/a.txt", "/home/me/a_copy.txt"]);
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.keepBoth" }));

      await waitFor(() => expect(toastError).toHaveBeenCalledWith("fileConflict.duplicateTarget"));
      expect(SFTPUploadFile).toHaveBeenCalledTimes(1);
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/a.txt", "/srv/app/a_copy.txt");
    });

    it("skips the second of two drops that share a name instead of overwriting the first", async () => {
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      dropNativeFiles(["/home/me/a/report.txt", "/home/me/b/report.txt"]);

      await waitFor(() => expect(toastError).toHaveBeenCalledWith("fileConflict.duplicateTarget"));
      expect(SFTPUploadFile).toHaveBeenCalledTimes(1);
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/a/report.txt", "/srv/app/report.txt");
    });

    it("keeps decisions already made and skips the rest when the dialog is dismissed", async () => {
      const user = userEvent.setup();
      mockTargetStats({
        "/srv/app/a.txt": existingFile("/srv/app/a.txt", "/srv/app/a_copy.txt"),
        "/srv/app/b.txt": existingFile("/srv/app/b.txt", "/srv/app/b_copy.txt"),
      });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      dropNativeFiles(["/home/me/a.txt", "/home/me/b.txt"]);
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.overwrite" }));
      await waitFor(() => expect(screen.getByTestId("file-conflict-target")).toHaveTextContent("/srv/app/b.txt"));
      await user.keyboard("{Escape}");

      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPUploadFile).toHaveBeenCalledTimes(1);
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/a.txt", "/srv/app/a.txt");
    });

    it("queues a second drop behind the open conflict instead of dropping the first", async () => {
      mockTargetStats({
        "/srv/app/a.txt": existingFile("/srv/app/a.txt", "/srv/app/a_copy.txt"),
        "/srv/app/b.txt": existingFile("/srv/app/b.txt", "/srv/app/b_copy.txt"),
      });
      render(panel());
      await waitFor(() => expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/app"));

      dropNativeFiles(["/home/me/a.txt"]);
      await waitFor(() => expect(screen.getByTestId("file-conflict-target")).toHaveTextContent("/srv/app/a.txt"));
      dropNativeFiles(["/home/me/b.txt"]);
      await waitFor(() => expect(SFTPStatTargets).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId("file-conflict-target")).toHaveTextContent("/srv/app/a.txt");

      fireEvent.click(screen.getByRole("button", { name: "fileConflict.skip" }));
      await waitFor(() => expect(screen.getByTestId("file-conflict-target")).toHaveTextContent("/srv/app/b.txt"));
      fireEvent.click(screen.getByRole("button", { name: "fileConflict.overwrite" }));

      await waitFor(() => expect(SFTPUploadFile).toHaveBeenCalledTimes(1));
      expect(SFTPUploadFile).toHaveBeenCalledWith("s1", "/home/me/b.txt", "/srv/app/b.txt");
    });

    it("offers only cancel and overwrite when renaming onto an existing name", async () => {
      mockDirListings({ "/srv/app": [fileEntry("old.log"), fileEntry("new.log")] });
      mockTargetStats({ "/srv/app/new.log": existingFile("/srv/app/new.log", "/srv/app/new_copy.log") });
      render(panel());
      fireEvent.click(await screen.findByText("old.log"));
      fireEvent.keyDown(window, { key: "F2" });
      const input = await screen.findByDisplayValue("old.log");
      fireEvent.change(input, { target: { value: "new.log" } });
      fireEvent.keyDown(input, { key: "Enter" });

      const dialog = await screen.findByTestId("file-conflict-dialog");
      expect(within(dialog).queryByRole("button", { name: "fileConflict.keepBoth" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "fileConflict.skip" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "action.cancel" }));
      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPRename).not.toHaveBeenCalled();
    });

    it("renames over the existing entry once overwrite is confirmed", async () => {
      mockDirListings({ "/srv/app": [fileEntry("old.log"), fileEntry("new.log")] });
      mockTargetStats({ "/srv/app/new.log": existingFile("/srv/app/new.log", "/srv/app/new_copy.log") });
      render(panel());
      fireEvent.click(await screen.findByText("old.log"));
      fireEvent.keyDown(window, { key: "F2" });
      const input = await screen.findByDisplayValue("old.log");
      fireEvent.change(input, { target: { value: "new.log" } });
      fireEvent.keyDown(input, { key: "Enter" });

      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.overwrite" }));
      await waitFor(() => expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/old.log", "/srv/app/new.log"));
    });

    it("asks before a drag-move lands on an existing name", async () => {
      mockDirListings({ "/srv/app": [dirEntry("logs"), fileEntry("app.log")] });
      mockTargetStats({ "/srv/app/logs/app.log": existingFile("/srv/app/logs/app.log", "/srv/app/logs/app_copy.log") });
      render(panel());
      await screen.findByText("app.log");

      const dataTransfer = createDragDataTransfer();
      fireEvent.dragStart(rowOf("app.log"), { dataTransfer });
      fireEvent.dragOver(rowOf("logs"), { dataTransfer });
      fireEvent.drop(rowOf("logs"), { dataTransfer });

      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.skip" }));
      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPRename).not.toHaveBeenCalled();

      fireEvent.dragStart(rowOf("app.log"), { dataTransfer });
      fireEvent.dragOver(rowOf("logs"), { dataTransfer });
      fireEvent.drop(rowOf("logs"), { dataTransfer });
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.keepBoth" }));
      await waitFor(() =>
        expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/app.log", "/srv/app/logs/app_copy.log")
      );
    });

    async function copyFromTab1(name: string) {
      mockDirListings({ "/srv/app": [fileEntry(name)], "/srv/www": [fileEntry(name)] });
      const view = render(panel());
      fireEvent.click(await screen.findByText(name));
      fireEvent.keyDown(window, { key: "c", ctrlKey: true });
      await waitFor(() =>
        expect(within(screen.getByTestId("sftp-status-bar")).getByText("sftp.clipboardCopy")).toBeInTheDocument()
      );
      return view;
    }

    it("asks before pasting over an existing entry and skips it when told to", async () => {
      const view = await copyFromTab1("app.log");
      view.unmount();
      mockTargetStats({ "/srv/www/app.log": existingFile("/srv/www/app.log", "/srv/www/app_copy.log") });
      render(<FileManagerPanel tabId="tab2" sessionId="s2" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("app.log");

      fireEvent.keyDown(window, { key: "v", ctrlKey: true });
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.skip" }));

      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPStatTargets).toHaveBeenCalledWith("s2", ["/srv/www/app.log"]);
      expect(SFTPPaste).not.toHaveBeenCalled();
    });

    it("pastes under the chosen name when overwriting", async () => {
      const view = await copyFromTab1("app.log");
      view.unmount();
      mockTargetStats({ "/srv/www/app.log": existingFile("/srv/www/app.log", "/srv/www/app_copy.log") });
      render(<FileManagerPanel tabId="tab2" sessionId="s2" isOpen width={280} onWidthChange={vi.fn()} />);
      await screen.findByText("app.log");

      fireEvent.keyDown(window, { key: "v", ctrlKey: true });
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.overwrite" }));

      await waitFor(() => expect(SFTPPaste).toHaveBeenCalledTimes(1));
      const req = vi.mocked(SFTPPaste).mock.calls[0][0];
      expect(req.targetSessionId).toBe("s2");
      expect(req.targetDir).toBe("/srv/www");
      expect(req.items).toEqual([{ sessionId: "s1", path: "/srv/app/app.log", isDir: false, targetName: "app.log" }]);
    });

    it("asks before duplicating in place and offers only skip or keep both", async () => {
      await copyFromTab1("app.log");
      mockTargetStats({ "/srv/app/app.log": existingFile("/srv/app/app.log", "/srv/app/app_copy.log") });

      fireEvent.keyDown(window, { key: "v", ctrlKey: true });

      const dialog = await screen.findByTestId("file-conflict-dialog");
      expect(within(dialog).getByText("fileConflict.keepBothHint")).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "fileConflict.overwrite" })).toBeNull();
      expect(SFTPPaste).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "fileConflict.keepBoth" }));

      await waitFor(() => expect(SFTPPaste).toHaveBeenCalledTimes(1));
      expect(vi.mocked(SFTPPaste).mock.calls[0][0].items).toEqual([
        { sessionId: "s1", path: "/srv/app/app.log", isDir: false, targetName: "app_copy.log" },
      ]);
    });

    it("does not paste anything when an in-place duplicate is skipped", async () => {
      await copyFromTab1("app.log");
      mockTargetStats({ "/srv/app/app.log": existingFile("/srv/app/app.log", "/srv/app/app_copy.log") });

      fireEvent.keyDown(window, { key: "v", ctrlKey: true });
      fireEvent.click(await screen.findByRole("button", { name: "fileConflict.skip" }));

      await waitFor(() => expect(screen.queryByTestId("file-conflict-dialog")).toBeNull());
      expect(SFTPPaste).not.toHaveBeenCalled();
    });
  });

  describe("folder tree", () => {
    const folderTree = () => screen.getByTestId("sftp-folder-tree");
    const treeRow = (path: string) => screen.getByTestId(`sftp-tree-row-${path}`);
    const treeToggle = (path: string) => screen.getByTestId(`sftp-tree-toggle-${path}`);
    const treeNames = () =>
      Array.from(folderTree().querySelectorAll<HTMLElement>("[data-sftp-tree-path]")).map(
        (row) => row.dataset.sftpTreePath
      );
    const renderPanel = () =>
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);

    it("roots the tree at / with only directories, opening every ancestor and highlighting the current one", async () => {
      mockDirListings({
        "/": [dirEntry("etc"), dirEntry("srv"), fileEntry("swap.img")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/app": [dirEntry("logs"), fileEntry("a.txt")],
      });

      renderPanel();

      await waitFor(() => expect(treeNames()).toEqual(["/", "/etc", "/srv", "/srv/app", "/srv/www"]));
      expect(treeRow("/srv/app")).toHaveAttribute("data-sftp-tree-current", "true");
      expect(treeRow("/srv")).not.toHaveAttribute("data-sftp-tree-current", "true");
      expect(within(folderTree()).queryByText("swap.img")).toBeNull();
      // 当前目录这一层由列表载入,树直接复用缓存,不再为它单独请求。
      expect(listDirCalls("/srv/app")).toHaveLength(1);
    });

    it("switches the current directory with a single click on a tree row", async () => {
      mockDirListings({
        "/": [dirEntry("etc"), dirEntry("srv")],
        "/srv": [dirEntry("app")],
        "/etc": [dirEntry("nginx"), fileEntry("hosts")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toContain("/etc"));

      fireEvent.click(treeRow("/etc"));

      await waitFor(() => expect(screen.getByTestId("sftp-path-input")).toHaveValue("/etc"));
      expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/etc");
      expect(await screen.findByText("hosts")).toBeInTheDocument();
      expect(treeRow("/etc")).toHaveAttribute("data-sftp-tree-current", "true");
    });

    it("expands a directory from its arrow without changing the current directory", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/www": [dirEntry("html")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toContain("/srv/www"));

      fireEvent.click(treeToggle("/srv/www"));

      await waitFor(() => expect(treeNames()).toContain("/srv/www/html"));
      expect(SFTPListDir).toHaveBeenCalledWith("s1", "/srv/www");
      expect(screen.getByTestId("sftp-path-input")).toHaveValue("/srv/app");
    });

    it("follows a directory change made in the list by opening and highlighting it in the tree", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app")],
        "/srv/app": [dirEntry("logs")],
        "/srv/app/logs": [fileEntry("access.log")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toContain("/srv/app"));

      fireEvent.doubleClick(rowOf("logs"));

      await waitFor(() => expect(treeNames()).toContain("/srv/app/logs"));
      expect(treeRow("/srv/app/logs")).toHaveAttribute("data-sftp-tree-current", "true");
      expect(treeRow("/srv/app")).not.toHaveAttribute("data-sftp-tree-current", "true");
    });

    it("drops the arrow on a directory whose layer has no subdirectories", async () => {
      mockDirListings({
        "/": [dirEntry("srv"), dirEntry("tmp")],
        "/srv": [dirEntry("app")],
        "/tmp": [fileEntry("x.sock")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toContain("/tmp"));
      expect(treeToggle("/tmp")).toBeInTheDocument();

      fireEvent.click(treeToggle("/tmp"));

      await waitFor(() => expect(screen.queryByTestId("sftp-tree-toggle-/tmp")).toBeNull());
    });

    it("stops at an unreadable ancestor with its reason and a retry, while the list still shows the current directory", async () => {
      let srvCalls = 0;
      vi.mocked(SFTPListDir).mockImplementation((_sessionId: string, path: string) => {
        if (path === "/") return Promise.resolve([dirEntry("srv")]);
        if (path === "/srv") {
          srvCalls += 1;
          return srvCalls === 1 ? Promise.reject(new Error("permission denied")) : Promise.resolve([dirEntry("app")]);
        }
        if (path === "/srv/app") return Promise.resolve([fileEntry("a.txt")]);
        return Promise.resolve([]);
      });
      renderPanel();

      const failure = await within(folderTree()).findByText(/permission denied/);
      expect(failure).toBeInTheDocument();
      expect(screen.getByText("a.txt")).toBeInTheDocument();
      expect(treeNames()).not.toContain("/srv/app");

      fireEvent.click(screen.getByTestId("sftp-tree-retry-/srv"));

      await waitFor(() => expect(treeNames()).toContain("/srv/app"));
      expect(treeRow("/srv/app")).toHaveAttribute("data-sftp-tree-current", "true");
    });

    it("keeps tree expansion independent from expanding the same directory in the list", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app")],
        "/srv/app": [dirEntry("logs")],
        "/srv/app/logs": [dirEntry("old")],
      });
      renderPanel();
      await screen.findByTestId("sftp-expand-/srv/app/logs");

      fireEvent.click(expandToggle("/srv/app/logs"));

      await screen.findByText("old");
      expect(treeNames()).not.toContain("/srv/app/logs");
    });

    it("shows and highlights a current directory created after its parent was cached", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [[dirEntry("app")], [dirEntry("app"), dirEntry("new")]],
        "/srv/app": [fileEntry("a.txt")],
        "/srv/new": [fileEntry("b.txt")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));

      const input = screen.getByTestId("sftp-path-input");
      fireEvent.change(input, { target: { value: "/srv/new" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await screen.findByText("b.txt");
      await waitFor(() => expect(treeRow("/srv/new")).toHaveAttribute("data-sftp-tree-current", "true"));
      expect(listDirCalls("/srv")).toHaveLength(2);
    });

    it("re-reads a stale ancestor only once when the current directory still is not listed there", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app")],
        "/srv/app": [fileEntry("a.txt")],
        "/srv/hidden": [fileEntry("b.txt")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));

      const input = screen.getByTestId("sftp-path-input");
      fireEvent.change(input, { target: { value: "/srv/hidden" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await screen.findByText("b.txt");
      await waitFor(() => expect(listDirCalls("/srv")).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(listDirCalls("/srv")).toHaveLength(2);
    });

    it("re-reads a stale ancestor again when the current directory is revisited after navigating while the tree was hidden", async () => {
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [
          [dirEntry("app")],
          [dirEntry("app"), dirEntry("new")],
          [dirEntry("app")],
          [dirEntry("app"), dirEntry("new")],
        ],
        "/srv/app": [fileEntry("a.txt")],
        "/srv/new": [fileEntry("b.txt")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));
      const input = screen.getByTestId("sftp-path-input");
      const navigate = async (path: string, shows: string) => {
        fireEvent.change(input, { target: { value: path } });
        fireEvent.keyDown(input, { key: "Enter" });
        await screen.findByText(shows);
      };

      await navigate("/srv/new", "b.txt");
      await waitFor(() => expect(treeRow("/srv/new")).toHaveAttribute("data-sftp-tree-current", "true"));

      // 树收起期间:/srv/new 被删、面板换到 /srv(这次列表里没有 new),之后 new 又被建回来并进入。
      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));
      await navigate("/srv", "app");
      await navigate("/srv/new", "b.txt");
      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));

      await waitFor(() => expect(treeRow("/srv/new")).toHaveAttribute("data-sftp-tree-current", "true"));
      expect(listDirCalls("/srv")).toHaveLength(4);
    });

    it("keeps the open branches on screen while a refresh is still loading them", async () => {
      mockDirListings({
        "/": [[dirEntry("srv")], new Promise<sftp_svc.FileEntry[]>(() => {})],
        "/srv": [[dirEntry("app")], new Promise<sftp_svc.FileEntry[]>(() => {})],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));

      fireEvent.click(screen.getByTitle("sftp.refresh"));

      await waitFor(() => expect(listDirCalls("/srv")).toHaveLength(2));
      expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]);
    });

    it("shows a directory created by refresh in the tree without collapsing it", async () => {
      mockDirListings({
        "/": [[dirEntry("srv")], [dirEntry("opt"), dirEntry("srv")]],
        "/srv": [dirEntry("app")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));

      fireEvent.click(screen.getByTitle("sftp.refresh"));

      await waitFor(() => expect(treeNames()).toEqual(["/", "/opt", "/srv", "/srv/app"]));
    });

    it("does not list the current directory's ancestors while the tree is hidden, and loads them once shown", async () => {
      useSFTPStore.setState({ folderTreeVisible: false });
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app")],
        "/srv/app": [fileEntry("a.txt")],
      });
      renderPanel();
      await screen.findByText("a.txt");
      await act(async () => {});

      expect(listDirCalls("/")).toHaveLength(0);
      expect(listDirCalls("/srv")).toHaveLength(0);

      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));

      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));
    });

    it("does not re-list an open directory that a delete just removed", async () => {
      vi.mocked(SFTPDelete).mockResolvedValue(undefined as never);
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [[dirEntry("app"), dirEntry("www")], [dirEntry("app")]],
        "/srv/app": [fileEntry("a.txt")],
        "/srv/www": [dirEntry("html")],
      });
      renderPanel();
      await waitFor(() => expect(treeNames()).toContain("/srv/www"));
      fireEvent.click(treeToggle("/srv/www"));
      await waitFor(() => expect(treeNames()).toContain("/srv/www/html"));
      fireEvent.contextMenu(treeRow("/srv/www"), { clientX: 24, clientY: 24 });
      await screen.findByRole("button", { name: "sftp.menu.delete" });
      await new Promise((resolve) => window.setTimeout(resolve, 175));
      fireEvent.click(screen.getByRole("button", { name: "sftp.menu.delete" }));
      fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

      await waitFor(() => expect(treeNames()).toEqual(["/", "/srv", "/srv/app"]));
      expect(listDirCalls("/srv/www")).toHaveLength(1);
    });
  });

  describe("folder tree layout", () => {
    const panelAt = (width: number) => (
      <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={width} onWidthChange={vi.fn()} />
    );
    const split = () => screen.getByTestId("sftp-split");
    const treeNames = () =>
      Array.from(screen.getByTestId("sftp-folder-tree").querySelectorAll<HTMLElement>("[data-sftp-tree-path]")).map(
        (row) => row.dataset.sftpTreePath
      );

    beforeEach(() => {
      useSFTPStore.setState({
        folderTreeVisible: true,
        folderTreeNarrowVisible: false,
        folderTreeWidth: 180,
        folderTreeHeight: null,
      });
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/www": [dirEntry("html")],
        "/srv/app": [dirEntry("logs"), fileEntry("a.txt"), fileEntry("b.txt")],
      });
    });

    it("hides the folder tree by default below 440px and shows it beside the list from 440px", async () => {
      const { rerender } = render(panelAt(280));
      await screen.findByText("a.txt");
      await act(async () => {});

      expect(split()).toHaveAttribute("data-layout", "stacked");
      expect(screen.queryByTestId("sftp-folder-tree")).toBeNull();
      expect(screen.queryByTestId("sftp-tree-splitter")).toBeNull();
      expect(screen.queryByTestId("sftp-list-caption")).toBeNull();
      expect(screen.getByRole("button", { name: "sftp.folderTree.toggle" })).toHaveAttribute("aria-pressed", "false");
      expect(listDirCalls("/")).toHaveLength(0);
      expect(listDirCalls("/srv")).toHaveLength(0);

      rerender(panelAt(440));

      expect(split()).toHaveAttribute("data-layout", "side");
      await waitFor(() => expect(treeNames()).toContain("/srv/www"));
      expect(screen.getByRole("button", { name: "sftp.folderTree.toggle" })).toHaveAttribute("aria-pressed", "true");
    });

    it("remembers wide and narrow toggle choices independently", async () => {
      const { rerender } = render(panelAt(280));
      await screen.findByText("a.txt");
      expect(screen.queryByTestId("sftp-folder-tree")).toBeNull();

      // 窄面板打开树：上下排列、带分隔条与小标题，宽面板偏好不变
      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));
      await screen.findByTestId("sftp-folder-tree");
      expect(screen.getByTestId("sftp-tree-splitter")).toBeInTheDocument();
      expect(screen.getByTestId("sftp-list-caption")).toBeInTheDocument();
      expect(useSFTPStore.getState().folderTreeNarrowVisible).toBe(true);
      expect(useSFTPStore.getState().folderTreeVisible).toBe(true);

      // 切到宽面板并收起树：宽面板变收起，窄面板仍记住打开
      rerender(panelAt(520));
      expect(screen.getByTestId("sftp-folder-tree")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));
      expect(screen.queryByTestId("sftp-folder-tree")).toBeNull();
      expect(useSFTPStore.getState().folderTreeVisible).toBe(false);
      expect(useSFTPStore.getState().folderTreeNarrowVisible).toBe(true);

      // 回到窄面板：按窄面板偏好恢复显示
      rerender(panelAt(280));
      expect(screen.getByTestId("sftp-folder-tree")).toBeInTheDocument();
      expect(screen.getByTestId("sftp-list-caption")).toBeInTheDocument();
    });

    it("switches to the matching width preference immediately while dragging across 440px without losing tree expansion", async () => {
      const onWidthChange = vi.fn();
      const { container } = render(
        <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={onWidthChange} />
      );
      await waitFor(() => expect(treeNames()).toContain("/srv/www"));
      fireEvent.click(screen.getByTestId("sftp-tree-toggle-/srv/www"));
      await waitFor(() => expect(treeNames()).toContain("/srv/www/html"));

      const panelHandle = container.querySelector(".cursor-col-resize") as HTMLElement;
      fireEvent.mouseDown(panelHandle, { clientX: 200 });
      // 向右拖缩小面板（520 - 150 = 370 < 440）：按窄面板默认收起立即隐藏树
      fireEvent(document, new MouseEvent("mousemove", { clientX: 350 }));
      expect(split()).toHaveAttribute("data-layout", "stacked");
      expect(screen.queryByTestId("sftp-folder-tree")).toBeNull();
      expect(onWidthChange).not.toHaveBeenCalled();

      // 拖回 ≥440（520 - 20 = 500）：按宽面板偏好立即恢复显示，且展开态保留
      fireEvent(document, new MouseEvent("mousemove", { clientX: 220 }));
      expect(split()).toHaveAttribute("data-layout", "side");
      expect(treeNames()).toContain("/srv/www/html");
      fireEvent(document, new MouseEvent("mouseup"));
    });

    it("places the tree beside the list from 440px and above it when narrower, keeping its expansion", async () => {
      useSFTPStore.setState({ folderTreeNarrowVisible: true });
      const { rerender } = render(panelAt(520));
      expect(split()).toHaveAttribute("data-layout", "side");
      await waitFor(() => expect(treeNames()).toContain("/srv/www"));
      fireEvent.click(screen.getByTestId("sftp-tree-toggle-/srv/www"));
      await waitFor(() => expect(treeNames()).toContain("/srv/www/html"));

      rerender(panelAt(439));

      expect(split()).toHaveAttribute("data-layout", "stacked");
      expect(treeNames()).toContain("/srv/www/html");
    });

    it("captions the list with the current directory and its counts only when stacked", async () => {
      useSFTPStore.setState({ folderTreeNarrowVisible: true });
      const { rerender } = render(panelAt(280));
      expect(await screen.findByTestId("sftp-list-caption")).toHaveTextContent("sftp.folderTree.caption");

      rerender(panelAt(520));

      expect(screen.queryByTestId("sftp-list-caption")).toBeNull();
    });

    it("hides the tree from the path bar toggle and gives the list the whole area", async () => {
      useSFTPStore.setState({ folderTreeNarrowVisible: true });
      render(panelAt(280));
      await screen.findByTestId("sftp-folder-tree");

      fireEvent.click(screen.getByRole("button", { name: "sftp.folderTree.toggle" }));

      expect(screen.queryByTestId("sftp-folder-tree")).toBeNull();
      expect(screen.queryByTestId("sftp-tree-splitter")).toBeNull();
      expect(screen.queryByTestId("sftp-list-caption")).toBeNull();
      expect(screen.getByText("a.txt")).toBeInTheDocument();
      expect(useSFTPStore.getState().folderTreeNarrowVisible).toBe(false);
    });

    it("resizes the tree width from the side-by-side splitter and stores the result", async () => {
      render(panelAt(520));
      const splitter = await screen.findByTestId("sftp-tree-splitter");

      fireEvent.mouseDown(splitter, { clientX: 300 });
      fireEvent(document, new MouseEvent("mousemove", { clientX: 340 }));
      fireEvent(document, new MouseEvent("mouseup"));

      expect(useSFTPStore.getState().folderTreeWidth).toBe(220);
    });

    it.each([
      ["side", 520, "width", "180px"],
      ["stacked", 280, "height", "200px"],
    ] as const)(
      "keeps the %s tree size when its splitter is clicked without dragging",
      async (_, width, prop, size) => {
        useSFTPStore.setState({ folderTreeNarrowVisible: true, folderTreeHeight: 200 });
        render(panelAt(width));
        const splitter = await screen.findByTestId("sftp-tree-splitter");
        const tree = splitter.previousElementSibling as HTMLElement;
        expect(tree.style[prop]).toBe(size);

        fireEvent.mouseDown(splitter, { clientX: 300, clientY: 300 });
        fireEvent(document, new MouseEvent("mouseup"));

        expect(tree.style[prop]).toBe(size);
      }
    );

    it("never lets the side-by-side tree squeeze the list below its minimum", async () => {
      render(panelAt(520));
      const splitter = await screen.findByTestId("sftp-tree-splitter");

      fireEvent.mouseDown(splitter, { clientX: 300 });
      fireEvent(document, new MouseEvent("mousemove", { clientX: 900 }));
      fireEvent(document, new MouseEvent("mouseup"));

      expect(useSFTPStore.getState().folderTreeWidth).toBeLessThanOrEqual(520 - 200);
    });

    it("resizes the tree height from the stacked splitter and stores the result", async () => {
      useSFTPStore.setState({ folderTreeNarrowVisible: true, folderTreeHeight: 200 });
      render(panelAt(280));
      const splitter = await screen.findByTestId("sftp-tree-splitter");

      fireEvent.mouseDown(splitter, { clientY: 300 });
      fireEvent(document, new MouseEvent("mousemove", { clientY: 250 }));
      fireEvent(document, new MouseEvent("mouseup"));

      expect(useSFTPStore.getState().folderTreeHeight).toBe(150);
    });

    it("switches the arrangement the moment a panel drag crosses 440px, before the width is committed", async () => {
      useSFTPStore.setState({ folderTreeNarrowVisible: true });
      const onWidthChange = vi.fn();
      const { container } = render(
        <FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={280} onWidthChange={onWidthChange} />
      );
      await screen.findByTestId("sftp-folder-tree");
      expect(split()).toHaveAttribute("data-layout", "stacked");
      const panelHandle = container.querySelector(".cursor-col-resize") as HTMLElement;

      fireEvent.mouseDown(panelHandle, { clientX: 300 });
      fireEvent(document, new MouseEvent("mousemove", { clientX: 100 }));
      expect(split()).toHaveAttribute("data-layout", "side");
      expect(onWidthChange).not.toHaveBeenCalled();

      fireEvent(document, new MouseEvent("mousemove", { clientX: 250 }));
      expect(split()).toHaveAttribute("data-layout", "stacked");
      fireEvent(document, new MouseEvent("mouseup"));
      expect(onWidthChange).toHaveBeenCalledWith(330);
    });
  });

  describe("folder tree keyboard and accessibility", () => {
    beforeEach(() => {
      useSFTPStore.setState({ folderTreeVisible: true, folderTreeWidth: 180, folderTreeHeight: null });
      mockDirListings({
        "/": [dirEntry("etc"), dirEntry("srv")],
        "/etc": [dirEntry("nginx"), fileEntry("hosts")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/app": [fileEntry("a.txt")],
        "/srv/www": [dirEntry("html")],
      });
    });

    const item = (name: string) => within(screen.getByRole("tree")).getByRole("treeitem", { name });

    it("exposes a tree whose items report expansion and the current directory as selected", async () => {
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);

      await waitFor(() => expect(item("app")).toHaveAttribute("aria-selected", "true"));
      expect(item("srv")).toHaveAttribute("aria-expanded", "true");
      expect(item("etc")).toHaveAttribute("aria-expanded", "false");
      expect(item("srv")).toHaveAttribute("aria-selected", "false");
      expect(item("app")).toHaveAttribute("aria-level", "3");
      // 只有一个可 Tab 进入的项:当前目录。
      expect(
        within(screen.getByRole("tree"))
          .getAllByRole("treeitem")
          .filter((el) => el.tabIndex === 0)
      ).toEqual([item("app")]);
    });

    it("moves focus with up/down and expands, enters, collapses and climbs with right/left", async () => {
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);
      await waitFor(() => expect(item("www")).toBeInTheDocument());
      act(() => item("app").focus());

      fireEvent.keyDown(item("app"), { key: "ArrowDown" });
      expect(item("www")).toHaveFocus();

      fireEvent.keyDown(item("www"), { key: "ArrowRight" });
      await waitFor(() => expect(item("www")).toHaveAttribute("aria-expanded", "true"));
      await waitFor(() => expect(item("html")).toBeInTheDocument());
      expect(item("www")).toHaveFocus();

      fireEvent.keyDown(item("www"), { key: "ArrowRight" });
      expect(item("html")).toHaveFocus();

      fireEvent.keyDown(item("html"), { key: "ArrowLeft" });
      expect(item("www")).toHaveFocus();

      fireEvent.keyDown(item("www"), { key: "ArrowLeft" });
      expect(item("www")).toHaveAttribute("aria-expanded", "false");

      fireEvent.keyDown(item("www"), { key: "ArrowUp" });
      fireEvent.keyDown(item("app"), { key: "ArrowUp" });
      expect(item("srv")).toHaveFocus();
      expect(screen.getByTestId("sftp-path-input")).toHaveValue("/srv/app");
    });

    it("switches the current directory with Enter on the focused item", async () => {
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);
      await waitFor(() => expect(item("etc")).toBeInTheDocument());
      act(() => item("etc").focus());

      fireEvent.keyDown(item("etc"), { key: "Enter" });

      await waitFor(() => expect(screen.getByTestId("sftp-path-input")).toHaveValue("/etc"));
      expect(item("etc")).toHaveAttribute("aria-selected", "true");
    });
  });

  describe("dropping list entries onto the folder tree", () => {
    const treeRow = (path: string) => screen.getByTestId(`sftp-tree-row-${path}`);
    const statusBar = () => screen.getByTestId("sftp-status-bar");

    beforeEach(() => {
      useSFTPStore.setState({ folderTreeVisible: true, folderTreeWidth: 180, folderTreeHeight: null });
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/app": [dirEntry("logs"), fileEntry("a.txt"), fileEntry("b.txt")],
      });
      vi.mocked(SFTPRename).mockResolvedValue(undefined as never);
    });

    async function renderReady() {
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);
      await screen.findByText("a.txt");
      await waitFor(() => expect(treeRow("/srv/www")).toBeInTheDocument());
    }

    function pointerDrag(source: HTMLElement, target: HTMLElement) {
      const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(target);
      fireEvent.pointerDown(source, { button: 0, buttons: 1, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerMove(source, { buttons: 1, clientX: 48, clientY: 48, pointerId: 1 });
      return {
        release: () => {
          fireEvent.pointerUp(source, { button: 0, clientX: 48, clientY: 48, pointerId: 1 });
          elementFromPoint.mockRestore();
        },
      };
    }

    it("highlights a tree directory under a pointer drag, names the full target in the status bar, and moves on release", async () => {
      await renderReady();

      const drag = pointerDrag(rowOf("a.txt"), treeRow("/srv/www"));

      expect(treeRow("/srv/www")).toHaveAttribute("data-sftp-tree-drop", "true");
      expect(within(statusBar()).getByText("sftp.tree.dropHint")).toBeInTheDocument();
      // 悬停在收起的目录上不会自动展开它。
      expect(listDirCalls("/srv/www")).toHaveLength(0);

      drag.release();

      await waitFor(() => expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/a.txt", "/srv/www/a.txt"));
      expect(treeRow("/srv/www")).not.toHaveAttribute("data-sftp-tree-drop");
    });

    it("moves every selected entry when a multi-selection is dropped on a tree directory", async () => {
      await renderReady();
      fireEvent.click(rowOf("a.txt"));
      fireEvent.click(rowOf("b.txt"), { ctrlKey: true });

      pointerDrag(rowOf("b.txt"), treeRow("/srv/www")).release();

      await waitFor(() => expect(SFTPRename).toHaveBeenCalledTimes(2));
      expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/a.txt", "/srv/www/a.txt");
      expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/b.txt", "/srv/www/b.txt");
    });

    it("accepts an HTML5 drag from the list onto a tree directory", async () => {
      await renderReady();
      const dataTransfer = createDragDataTransfer();

      fireEvent.dragStart(rowOf("a.txt"), { dataTransfer });
      fireEvent.dragOver(treeRow("/srv/www"), { dataTransfer });
      expect(treeRow("/srv/www")).toHaveAttribute("data-sftp-tree-drop", "true");
      fireEvent.drop(treeRow("/srv/www"), { dataTransfer });

      await waitFor(() => expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/app/a.txt", "/srv/www/a.txt"));
    });

    it("refuses the entry's own directory and a directory onto itself", async () => {
      await renderReady();

      const ownDir = pointerDrag(rowOf("a.txt"), treeRow("/srv/app"));
      expect(treeRow("/srv/app")).not.toHaveAttribute("data-sftp-tree-drop");
      expect(within(statusBar()).queryByText("sftp.tree.dropHint")).toBeNull();
      ownDir.release();

      fireEvent.click(screen.getByTestId("sftp-tree-toggle-/srv/app"));
      await waitFor(() => expect(screen.getByTestId("sftp-tree-row-/srv/app/logs")).toBeInTheDocument());
      const listLogs = document.querySelector<HTMLElement>(
        '[data-sftp-entry-row][data-sftp-entry-path="/srv/app/logs"]'
      ) as HTMLElement;
      const self = pointerDrag(listLogs, treeRow("/srv/app/logs"));
      expect(treeRow("/srv/app/logs")).not.toHaveAttribute("data-sftp-tree-drop");
      self.release();

      expect(SFTPRename).not.toHaveBeenCalled();
    });

    it("asks about a same-name target before moving onto a tree directory", async () => {
      mockTargetStats({ "/srv/www/a.txt": existingFile("/srv/www/a.txt", "/srv/www/a (1).txt") });
      await renderReady();

      pointerDrag(rowOf("a.txt"), treeRow("/srv/www")).release();

      expect(await screen.findByTestId("file-conflict-dialog")).toBeInTheDocument();
      expect(SFTPRename).not.toHaveBeenCalled();
    });
  });

  describe("folder tree context menu", () => {
    const treeRow = (path: string) => screen.getByTestId(`sftp-tree-row-${path}`);
    const menuItem = (name: string) => screen.findByRole("button", { name });
    const pathInput = () => screen.getByTestId("sftp-path-input");

    beforeEach(() => {
      useSFTPStore.setState({ folderTreeVisible: true, folderTreeWidth: 180, folderTreeHeight: null });
      mockDirListings({
        "/": [dirEntry("srv")],
        "/srv": [dirEntry("app"), dirEntry("www")],
        "/srv/app": [fileEntry("a.txt"), fileEntry("b.txt")],
        "/srv/api": [fileEntry("a.txt")],
      });
      vi.mocked(SFTPRename).mockResolvedValue(undefined as never);
      vi.mocked(SFTPDelete).mockResolvedValue(undefined as never);
    });

    async function openTreeMenu(path: string) {
      render(<FileManagerPanel tabId="tab1" sessionId="s1" isOpen width={520} onWidthChange={vi.fn()} />);
      await screen.findByText("a.txt");
      await waitFor(() => expect(treeRow(path)).toBeInTheDocument());
      return () => fireEvent.contextMenu(treeRow(path), { clientX: 24, clientY: 24 });
    }

    async function choose(name: string) {
      await menuItem(name);
      await new Promise((resolve) => window.setTimeout(resolve, 175));
      fireEvent.click(screen.getByRole("button", { name }));
    }

    it("offers the single-directory menu for the clicked tree row regardless of the list selection", async () => {
      const open = await openTreeMenu("/srv/www");
      fireEvent.click(rowOf("a.txt"));
      fireEvent.click(rowOf("b.txt"), { ctrlKey: true });

      open();

      expect(await menuItem("sftp.menu.downloadFolder")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "sftp.menu.deleteSelected" })).toBeNull();
      await choose("sftp.menu.delete");
      fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

      await waitFor(() => expect(SFTPDelete).toHaveBeenCalledWith("s1", "/srv/www", true));
      expect(SFTPDelete).toHaveBeenCalledTimes(1);
    });

    it("renames a directory inline in its tree row", async () => {
      const open = await openTreeMenu("/srv/www");
      open();
      await choose("sftp.menu.rename");

      const input = within(treeRow("/srv/www")).getByRole("textbox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => expect(SFTPRename).toHaveBeenCalledWith("s1", "/srv/www", "/srv/web"));
      expect(pathInput()).toHaveValue("/srv/app");
    });

    it("follows the current directory to its new name after renaming it from the tree", async () => {
      const open = await openTreeMenu("/srv/app");
      open();
      await choose("sftp.menu.rename");

      const input = within(treeRow("/srv/app")).getByRole("textbox");
      fireEvent.change(input, { target: { value: "api" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => expect(pathInput()).toHaveValue("/srv/api"));
      expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv/api");
    });

    it("moves to the nearest surviving ancestor after deleting an ancestor of the current directory", async () => {
      const open = await openTreeMenu("/srv");
      open();
      await choose("sftp.menu.delete");
      fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

      await waitFor(() => expect(SFTPDelete).toHaveBeenCalledWith("s1", "/srv", true));
      await waitFor(() => expect(pathInput()).toHaveValue("/"));
    });

    it("pastes into the directory of the tree row the menu was opened on", async () => {
      const open = await openTreeMenu("/srv/www");
      fireEvent.contextMenu(rowOf("a.txt"), { clientX: 24, clientY: 24 });
      await choose("sftp.menu.cut");

      open();
      await choose("sftp.menu.paste");

      await waitFor(() => expect(SFTPPaste).toHaveBeenCalledTimes(1));
      const req = vi.mocked(SFTPPaste).mock.calls[0][0];
      expect(req.targetDir).toBe("/srv/www");
      expect(req.items).toEqual([{ sessionId: "s1", path: "/srv/app/a.txt", isDir: false, targetName: "a.txt" }]);
      expect(pathInput()).toHaveValue("/srv/app");
    });

    it("moves to the nearest surviving ancestor after moving the current directory away from the tree", async () => {
      const open = await openTreeMenu("/srv/app");
      open();
      await choose("sftp.menu.cut");

      fireEvent.contextMenu(treeRow("/srv/www"), { clientX: 24, clientY: 24 });
      await choose("sftp.menu.paste");

      await waitFor(() => expect(SFTPPaste).toHaveBeenCalledTimes(1));
      expect(vi.mocked(SFTPPaste).mock.calls[0][0].targetDir).toBe("/srv/www");
      await waitFor(() => expect(pathInput()).toHaveValue("/srv"));
      expect(useSFTPStore.getState().fileManagerPaths.tab1).toBe("/srv");
    });

    describe("with terminal follow enabled", () => {
      beforeEach(() => {
        useTerminalStore.getState().setDirectoryFollowMode("tab1", "always");
        // 真实后端在终端 cd 完成后才回报新的 cwd:ChangeSSHDirectory 这里同步更新 sessionSync。
        vi.mocked(ChangeSSHDirectory).mockImplementation(async (_sessionId: string, path: string) => {
          useTerminalStore.getState().setSessionSyncState("s1", makeSyncState({ cwd: path }));
        });
      });

      function goneAfterChange(path: string) {
        let gone = false;
        const listing = vi.mocked(SFTPListDir).getMockImplementation()!;
        vi.mocked(SFTPListDir).mockImplementation((sessionId: string, dir: string) =>
          gone && dir === path ? Promise.reject(new Error("file does not exist")) : listing(sessionId, dir)
        );
        return () => {
          gone = true;
        };
      }

      it("moves the terminal and the panel to the parent without a failed reload after deleting the current directory", async () => {
        const open = await openTreeMenu("/srv/app");
        const markGone = goneAfterChange("/srv/app");
        vi.mocked(SFTPDelete).mockImplementation(async () => markGone());
        open();
        await choose("sftp.menu.delete");
        fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

        await waitFor(() => expect(pathInput()).toHaveValue("/srv"));
        expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv");
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText("sftp.loadError")).toBeNull();
        expect(pathInput()).toHaveValue("/srv");
      });

      it("moves the terminal and the panel to the new name without a failed reload after renaming the current directory", async () => {
        const open = await openTreeMenu("/srv/app");
        const markGone = goneAfterChange("/srv/app");
        vi.mocked(SFTPRename).mockImplementation(async () => markGone());
        open();
        await choose("sftp.menu.rename");
        const input = within(treeRow("/srv/app")).getByRole("textbox");
        fireEvent.change(input, { target: { value: "api" } });
        fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => expect(pathInput()).toHaveValue("/srv/api"));
        expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv/api");
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText("sftp.loadError")).toBeNull();
        expect(pathInput()).toHaveValue("/srv/api");
      });

      it("turns follow off and still moves the panel when the terminal cannot cd out of the deleted directory", async () => {
        vi.mocked(ChangeSSHDirectory).mockRejectedValue(new Error("terminal busy"));
        const open = await openTreeMenu("/srv/app");
        const markGone = goneAfterChange("/srv/app");
        vi.mocked(SFTPDelete).mockImplementation(async () => markGone());
        open();
        await choose("sftp.menu.delete");
        fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

        await waitFor(() => expect(pathInput()).toHaveValue("/srv"));
        expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv");
        expect(useTerminalStore.getState().tabData.tab1.directoryFollowMode).toBe("off");
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText("sftp.loadError")).toBeNull();
        expect(pathInput()).toHaveValue("/srv");
      });

      it("moves the terminal too when follow is turned on while deleting the current directory is still running", async () => {
        useTerminalStore.getState().setDirectoryFollowMode("tab1", "off");
        const open = await openTreeMenu("/srv/app");
        const markGone = goneAfterChange("/srv/app");
        let finishDelete!: () => void;
        vi.mocked(SFTPDelete).mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finishDelete = () => {
                markGone();
                resolve();
              };
            })
        );
        open();
        await choose("sftp.menu.delete");
        fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));
        await waitFor(() => expect(SFTPDelete).toHaveBeenCalledWith("s1", "/srv/app", true));

        act(() => useTerminalStore.getState().setDirectoryFollowMode("tab1", "always"));
        await act(async () => finishDelete());

        await waitFor(() => expect(ChangeSSHDirectory).toHaveBeenCalledWith("s1", "/srv"));
        await waitFor(() => expect(pathInput()).toHaveValue("/srv"));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText("sftp.loadError")).toBeNull();
        expect(pathInput()).toHaveValue("/srv");
      });
    });

    it("stays put and reports the error when deleting the current directory fails", async () => {
      vi.mocked(SFTPDelete).mockRejectedValue(new Error("directory not empty"));
      const open = await openTreeMenu("/srv/app");
      open();
      await choose("sftp.menu.delete");
      fireEvent.click(await screen.findByRole("button", { name: "action.delete" }));

      expect(await screen.findByText(/directory not empty/)).toBeInTheDocument();
      expect(pathInput()).toHaveValue("/srv/app");
    });
  });
});
