import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";
import { ExtensionInstallConfirmDialog } from "@/extension/InstallConfirmDialog";
import { EventsOn } from "../../wailsjs/runtime/runtime";
import { RespondExtensionInstallConfirm } from "../../wailsjs/go/extension/Extension";

// 插值参数必须可观察：本文件的 t 把参数一并渲染出来（同 OpsctlApprovalDialogExtension.test.tsx）。
vi.mock("react-i18next", () => {
  const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}(${JSON.stringify(params)})` : key);
  const i18n = { language: "en", changeLanguage: vi.fn() };
  return {
    useTranslation: () => ({ t, i18n }),
    initReactI18next: { type: "3rdParty", init: vi.fn() },
  };
});

function captureHandlers() {
  const handlers = new Map<string, (data: unknown) => void>();
  vi.mocked(EventsOn).mockImplementation(((event: string, handler: (data: unknown) => void) => {
    handlers.set(event, handler);
    return vi.fn();
  }) as never);
  return handlers;
}

// internal/app/extension confirmInstall 发出的 ext:install-confirm 事件形状。
function fire(handlers: Map<string, (data: unknown) => void>, event: string, payload: Record<string, unknown>) {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`${event} handler not registered`);
  act(() => handler(payload));
}

const upgrade = {
  id: "ext_install_1",
  name: "acme",
  displayName: "Acme Store",
  icon: "database",
  from: "1.0.0",
  to: "2.0.0",
  downgrade: false,
  source: "file",
  size: 2048,
  capabilities: [
    { kind: "network.http", value: "https://api.acme.dev/" },
    { kind: "credentials", value: "read", highRisk: true },
  ],
  added: [{ kind: "credentials", value: "read", highRisk: true }],
};

describe("ExtensionInstallConfirmDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows what is being installed and marks the added grants and the credentials warning", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", upgrade);

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Acme Store")).toBeInTheDocument();
    expect(within(dialog).getByTestId("ext-install-version")).toHaveTextContent("1.0.0 → 2.0.0");
    expect(within(dialog).queryByText("extension.installConfirm.downgrade")).toBeNull();
    expect(within(dialog).getByText("extension.installConfirm.sourceFile")).toBeInTheDocument();
    expect(within(dialog).getByText("2.0 KB")).toBeInTheDocument();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("extension.credentialsReadWarning");

    const http = within(dialog).getByTestId("ext-install-cap-network.http");
    expect(http).toHaveTextContent("https://api.acme.dev/");
    expect(within(http).queryByText("extension.installConfirm.added")).toBeNull();
    const creds = within(dialog).getByTestId("ext-install-cap-credentials");
    expect(within(creds).getByText("extension.installConfirm.added")).toBeInTheDocument();
  });

  it("flags a downgrade, names a fresh install's version alone and labels each source", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", { ...upgrade, from: "2.0.0", to: "1.5.0", downgrade: true, source: "dir" });
    let dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("ext-install-version")).toHaveTextContent("2.0.0 → 1.5.0");
    expect(within(dialog).getByText("extension.installConfirm.downgrade")).toBeInTheDocument();
    expect(within(dialog).getByText("extension.installConfirm.sourceDir")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId("ext-install-cancel"));

    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      id: "ext_install_2",
      from: "",
      source: "store",
      capabilities: [],
      added: [],
    });
    dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("ext-install-version")).toHaveTextContent("2.0.0");
    expect(within(dialog).getByTestId("ext-install-version")).not.toHaveTextContent("→");
    expect(within(dialog).getByText("extension.installConfirm.sourceStore")).toBeInTheDocument();
    expect(within(dialog).getByText("extension.installConfirm.noCapabilities")).toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("answers the confirm it shows: install accepts, cancel declines", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", upgrade);
    fire(handlers, "ext:install-confirm", { ...upgrade, id: "ext_install_2", displayName: "Second" });

    fireEvent.click(screen.getByTestId("ext-install-confirm"));
    expect(RespondExtensionInstallConfirm).toHaveBeenCalledWith("ext_install_1", true);

    // The queued confirm is next.
    expect(within(screen.getByRole("dialog")).getByText("Second")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ext-install-cancel"));
    expect(RespondExtensionInstallConfirm).toHaveBeenCalledWith("ext_install_2", false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a double-click answers only the confirm it was aimed at, not the queued one that replaces it", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", upgrade);
    fire(handlers, "ext:install-confirm", { ...upgrade, id: "ext_install_2", displayName: "Second" });

    // The two clicks of a double-click: detail counts the clicks in the series.
    fireEvent.click(screen.getByTestId("ext-install-confirm"), { detail: 1 });
    fireEvent.click(screen.getByTestId("ext-install-confirm"), { detail: 2 });
    fireEvent.click(screen.getByTestId("ext-install-cancel"), { detail: 3 });

    expect(RespondExtensionInstallConfirm).toHaveBeenCalledTimes(1);
    expect(RespondExtensionInstallConfirm).toHaveBeenCalledWith("ext_install_1", true);
    expect(within(screen.getByRole("dialog")).getByText("Second")).toBeInTheDocument();
  });

  it("closes a confirm the backend stopped waiting for without answering it", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", upgrade);
    fire(handlers, "ext:install-confirm-closed", { id: "ext_install_1" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(RespondExtensionInstallConfirm).not.toHaveBeenCalled();
  });

  it.each([
    ["install", { from: "" }, "extension.installConfirm.title"],
    ["update", {}, "extension.installConfirm.titleUpdate"],
    ["downgrade", { from: "2.0.0", to: "1.0.0", downgrade: true }, "extension.installConfirm.titleDowngrade"],
  ])("titles the dialog for %s", (_mode, patch, title) => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", { ...upgrade, ...patch });
    expect(screen.getByRole("dialog").querySelector("[data-slot=dialog-title]")?.textContent).toBe(title);
  });

  it("marks every high-risk grant with a chip and explains assetRoute and kerberos in an alert", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [
        { kind: "network.http", value: "https://api.acme.dev/", highRisk: false },
        { kind: "network.assetRoute", value: "", highRisk: true },
        { kind: "kerberos", value: "", highRisk: true },
      ],
      added: [{ kind: "kerberos", value: "", highRisk: true }],
    });

    const dialog = screen.getByRole("dialog");
    const alerts = within(dialog).getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("extension.assetRouteWarning");
    expect(alerts[1]).toHaveTextContent("extension.kerberosWarning");
    for (const kind of ["network.assetRoute", "kerberos"]) {
      expect(
        within(within(dialog).getByTestId(`ext-install-cap-${kind}`)).getByText("extension.installConfirm.highRisk")
      ).toBeInTheDocument();
    }
    expect(
      within(within(dialog).getByTestId("ext-install-cap-network.http")).queryByText(
        "extension.installConfirm.highRisk"
      )
    ).toBeNull();
    const kerberos = within(dialog).getByTestId("ext-install-cap-kerberos");
    expect(within(kerberos).getByText("extension.installConfirm.added")).toBeInTheDocument();
  });

  it("warns at the top of the dialog that an ai grant spends the user's AI providers", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [{ kind: "ai", value: "", highRisk: true }],
      added: [],
    });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("extension.aiWarning");
    expect(
      within(within(dialog).getByTestId("ext-install-cap-ai")).getByText("extension.installConfirm.highRisk")
    ).toBeInTheDocument();
  });

  it("warns that commandReviewer can let commands run without a human confirmation", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [
        { kind: "network.settingsEndpoint", value: "", highRisk: false },
        { kind: "commandReviewer", value: "", highRisk: true },
      ],
      added: [{ kind: "commandReviewer", value: "", highRisk: true }],
    });
    const dialog = screen.getByRole("dialog");
    const alerts = within(dialog).getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("extension.commandReviewerWarning");
  });

  it("tells the user commands reach the commandReviewer as-is, secrets included", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [{ kind: "commandReviewer", value: "", highRisk: true }],
      added: [{ kind: "commandReviewer", value: "", highRisk: true }],
    });
    const alerts = within(screen.getByRole("dialog")).getAllByRole("alert");
    expect(alerts.some((a) => a.textContent === "extension.commandReviewerDisclosure")).toBe(true);
  });

  it("lists each database driver, flags the plaintext-password risk and marks newly added drivers", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [
        { kind: "databaseDriver", value: "oracle" },
        { kind: "databaseDriver", value: "dm" },
      ],
      added: [{ kind: "databaseDriver", value: "dm" }],
    });

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("extension.databaseDriversWarning");
    const rows = within(dialog).getAllByTestId("ext-install-cap-databaseDriver");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("extension.installConfirm.databaseDriver");
    expect(rows[0]).toHaveTextContent("oracle");
    expect(within(rows[0]).queryByText("extension.installConfirm.added")).toBeNull();
    expect(rows[1]).toHaveTextContent("dm");
    expect(within(rows[1]).getByText("extension.installConfirm.added")).toBeInTheDocument();
  });

  it.each([
    ["network.assetRoute", "network.assetRoute", "", "extension.installConfirm.assetRoute"],
    ["kerberos", "kerberos", "", "extension.installConfirm.kerberos"],
    ["databaseDriver", "databaseDrivers", "oracle", "extension.installConfirm.databaseDriver"],
    ["network.settingsEndpoint", "network.settingsEndpoint", "", "extension.installConfirm.settingsEndpoint"],
    ["commandReviewer", "commandReviewer", "", "extension.installConfirm.commandReviewer"],
    ["ai", "ai", "", "extension.installConfirm.ai"],
  ])(
    "labels %s by its manifest name, explains it on its own line and marks it new on upgrade",
    (kind, label, value, note) => {
      const handlers = captureHandlers();
      render(<ExtensionInstallConfirmDialog />);
      fire(handlers, "ext:install-confirm", {
        ...upgrade,
        capabilities: [{ kind, value, highRisk: !["databaseDriver", "network.settingsEndpoint"].includes(kind) }],
        added: [{ kind, value }],
      });

      const row = within(screen.getByRole("dialog")).getByTestId(`ext-install-cap-${kind}`);
      expect(within(row).getByTestId("ext-install-cap-label").textContent).toBe(label);
      expect(within(row).getByTestId("ext-install-cap-explanation")).toHaveTextContent(note);
      if (value) expect(within(row).getByText(value)).toBeInTheDocument();
      expect(within(row).getByText("extension.installConfirm.added")).toBeInTheDocument();
    }
  );

  it("keeps the tags beside a shrinkable text block so long text wraps instead of pushing them out", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", {
      ...upgrade,
      capabilities: [{ kind: "kerberos", value: "", highRisk: true }],
      added: [{ kind: "kerberos", value: "", highRisk: true }],
    });

    const row = within(screen.getByRole("dialog")).getByTestId("ext-install-cap-kerberos");
    const text = within(row).getByTestId("ext-install-cap-label").parentElement!;
    expect(text).toHaveClass("min-w-0", "flex-1");
    const tags = within(row).getByText("extension.installConfirm.highRisk").closest("span.shrink-0")!;
    expect(tags.parentElement).toBe(row);
    expect(tags).toContainElement(within(row).getByText("extension.installConfirm.added"));
  });

  it("labels other kinds by their manifest name without an explanation", () => {
    const handlers = captureHandlers();
    render(<ExtensionInstallConfirmDialog />);
    fire(handlers, "ext:install-confirm", upgrade);
    const row = within(screen.getByRole("dialog")).getByTestId("ext-install-cap-network.http");
    expect(within(row).getByTestId("ext-install-cap-label")).toHaveTextContent("network.http");
    expect(within(row).queryByTestId("ext-install-cap-explanation")).toBeNull();
  });
});
