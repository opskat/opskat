import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@opskat/ui";
import { ImportSection } from "@/components/settings/ImportSection";
import {
  DetectImportSource,
  DownloadImportTemplate,
  ListImportSources,
  PreviewImport,
  PreviewImportPaths,
} from "../../../../wailsjs/go/system/System";
import { OnFileDrop } from "../../../../wailsjs/runtime/runtime";
import { import_svc } from "../../../../wailsjs/go/models";

const { notifySuccessMock } = vi.hoisted(() => ({ notifySuccessMock: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifySuccess: notifySuccessMock, notifyCopied: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const descriptors: import_svc.ImporterDescriptor[] = [
  import_svc.ImporterDescriptor.createFrom({
    id: "ssh_config",
    assetType: "ssh",
    fileFilters: [],
    extensions: [],
    multiFile: false,
    canDetect: true,
    needsSecret: false,
    hasTemplate: false,
    order: 10,
  }),
  import_svc.ImporterDescriptor.createFrom({
    id: "tabby",
    assetType: "ssh",
    fileFilters: [],
    extensions: [".yaml", ".yml"],
    multiFile: false,
    canDetect: true,
    needsSecret: true,
    hasTemplate: false,
    order: 20,
  }),
  import_svc.ImporterDescriptor.createFrom({
    id: "windterm",
    assetType: "ssh",
    fileFilters: [],
    extensions: [".sessions"],
    multiFile: false,
    canDetect: false,
    needsSecret: false,
    hasTemplate: false,
    order: 30,
  }),
  import_svc.ImporterDescriptor.createFrom({
    id: "rdp_excel",
    assetType: "rdp",
    fileFilters: [],
    extensions: [".xlsx"],
    multiFile: false,
    canDetect: false,
    needsSecret: false,
    hasTemplate: true,
    order: 50,
  }),
];

function sampleEnvelope(sourceId: string) {
  return import_svc.PreviewEnvelope.createFrom({
    sessionId: `sess-${sourceId}`,
    sourceId,
    preview: import_svc.PreviewResult.createFrom({
      groups: [],
      hasVault: sourceId === "tabby",
      items: [
        import_svc.PreviewItem.createFrom({
          index: 0,
          assetType: sourceId === "rdp_excel" ? "rdp" : "ssh",
          name: "demo-host",
          host: "10.0.0.1",
          port: 22,
          username: "root",
        }),
      ],
    }),
  });
}

function renderSection() {
  return render(
    <TooltipProvider>
      <ImportSection />
    </TooltipProvider>
  );
}

describe("ImportSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ListImportSources).mockResolvedValue(descriptors);
    vi.mocked(DetectImportSource).mockImplementation(async (id: string) =>
      id === "ssh_config" ? ["/home/user/.ssh/config"] : []
    );
  });

  it("renders a single unified panel driven by ListImportSources with detected local config actions", async () => {
    const user = userEvent.setup();
    vi.mocked(PreviewImport).mockResolvedValue(sampleEnvelope("ssh_config"));

    renderSection();

    const sshCard = await screen.findByTestId("import-source-ssh_config");
    expect(await within(sshCard).findByTestId("import-detected-ssh_config")).toBeInTheDocument();

    // Undetected canDetect source (tabby) shows single Choose file button
    const tabbyCard = screen.getByTestId("import-source-tabby");
    expect(within(tabbyCard).queryByTestId("import-detected-tabby")).toBeNull();
    expect(within(tabbyCard).getByTestId("import-manual-btn-tabby")).toBeInTheDocument();

    // WindTerm provides a keyboard-focusable help button
    const windCard = screen.getByTestId("import-source-windterm");
    expect(within(windCard).getByRole("button", { name: "import.sourceHelp" })).toBeInTheDocument();

    // Detected source provides direct local import and opens the wizard
    await user.click(within(sshCard).getByTestId("import-detected-btn-ssh_config"));
    await waitFor(() => expect(PreviewImport).toHaveBeenCalledWith("ssh_config", true));
    expect(await screen.findByTestId("import-wizard-dialog")).toBeInTheDocument();
  });

  it("downloads Excel template with its own loading state and notifies only when saved", async () => {
    const user = userEvent.setup();
    let resolveDownload!: (v: string) => void;
    vi.mocked(DownloadImportTemplate).mockImplementationOnce(
      () => new Promise<string>((resolve) => (resolveDownload = resolve))
    );

    renderSection();
    const templateBtn = await screen.findByTestId("import-template-btn-rdp_excel");
    const otherManualBtn = screen.getByTestId("import-manual-btn-windterm");

    await user.click(templateBtn);

    // Independent loading copy (not import.importing) and global mutually exclusive disablement
    expect(templateBtn).toHaveTextContent("import.savingTemplate");
    expect(otherManualBtn).toBeDisabled();

    await act(async () => {
      resolveDownload("");
    });
    // Canceled save dialog returns "" -> silent, no toast
    expect(notifySuccessMock).not.toHaveBeenCalled();

    vi.mocked(DownloadImportTemplate).mockResolvedValueOnce("/tmp/rdp-template.xlsx");
    await user.click(templateBtn);
    await waitFor(() => expect(notifySuccessMock).toHaveBeenCalledWith("import.rdpExcelTemplateSaved"));
  });

  it("opens the unified wizard when files are dropped via Wails OnFileDrop", async () => {
    vi.mocked(PreviewImportPaths).mockResolvedValue(sampleEnvelope("rdp_excel"));

    renderSection();
    await screen.findByTestId("import-source-rdp_excel");

    const dropCalls = vi.mocked(OnFileDrop).mock.calls;
    expect(dropCalls.length).toBeGreaterThan(0);
    const dropHandler = dropCalls[dropCalls.length - 1][0] as (x: number, y: number, paths: string[]) => void;

    await act(async () => {
      dropHandler(10, 10, ["/tmp/hosts.xlsx"]);
    });

    await waitFor(() => expect(PreviewImportPaths).toHaveBeenCalledWith("", ["/tmp/hosts.xlsx"]));
    expect(await screen.findByTestId("import-wizard-dialog")).toBeInTheDocument();
  });
});
