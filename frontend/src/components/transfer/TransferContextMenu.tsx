import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import {
  AppWindow,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChevronRight,
  Clipboard,
  Copy,
  Edit3,
  ExternalLink,
  FilePlus,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Info,
  KeyRound,
  Link2,
  PencilLine,
  RefreshCw,
  Scissors,
  Trash2,
} from "lucide-react";
import { cn, computeContextMenuPosition } from "@opskat/ui";
import type { ExternalEditEditor } from "@/lib/externalEditApi";
import type { TransferCapabilities, TransferEntry } from "./providers";

export type TransferMenuAction =
  | "transferToOther"
  | "open"
  | "openDefault"
  | "edit"
  | "externalEdit"
  | "copy"
  | "cut"
  | "paste"
  | "rename"
  | "newFolder"
  | "newFile"
  | "reveal"
  | "copyPath"
  | "copyLink"
  | "permission"
  | "properties"
  | "delete"
  | "refresh";

export interface TransferContextMenuState {
  x: number;
  y: number;
  /** 右键点在某一行上时为该条目；点在空白处时为 null。 */
  entry: TransferEntry | null;
  selectedEntries: TransferEntry[];
}

export interface TransferContextMenuProps {
  ctx: TransferContextMenuState;
  capabilities: TransferCapabilities;
  canWriteInDir: boolean;
  canPasteHere: boolean;
  isEntryMutable: (entry: TransferEntry) => boolean;
  canShowProperties: (entry: TransferEntry) => boolean;
  /** 第一项「上传/下载/复制到 〈对侧来源〉:〈对侧目录〉」的文案；对侧未选来源时为空。 */
  transferToOtherLabel?: string;
  transferDirection?: "upload" | "download" | "relay";
  externalEditors?: ExternalEditEditor[];
  defaultEditorId?: string;
  onOpenWithEditor?: (editorId: string) => void;
  onAction: (action: TransferMenuAction) => void;
  onClose: () => void;
}

export function TransferContextMenu({
  ctx,
  capabilities,
  canWriteInDir,
  canPasteHere,
  isEntryMutable,
  canShowProperties,
  transferToOtherLabel,
  transferDirection = "relay",
  externalEditors = [],
  defaultEditorId,
  onOpenWithEditor,
  onAction,
  onClose,
}: TransferContextMenuProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const openWithTriggerRef = useRef<HTMLButtonElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const closeSubmenuTimerRef = useRef<number | null>(null);
  const [pos, setPos] = useState({ top: ctx.y, left: ctx.x });
  const [visible, setVisible] = useState(false);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuPos, setSubmenuPos] = useState({ top: ctx.y, left: ctx.x });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = computeContextMenuPosition({
      anchorX: ctx.x,
      anchorY: ctx.y,
      width: rect.width || 180,
      height: rect.height || 240,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPos({ top: next.top, left: next.left });
    setVisible(true);
  }, [ctx.x, ctx.y]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handleOutside = (e: Event) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || submenuRef.current?.contains(target)) return;
      onClose();
    };
    const timer = setTimeout(() => {
      document.addEventListener("pointerdown", handleOutside, true);
      document.addEventListener("contextmenu", handleOutside, true);
    }, 0);
    document.addEventListener("keydown", handleKey);
    return () => {
      clearTimeout(timer);
      if (closeSubmenuTimerRef.current !== null) {
        window.clearTimeout(closeSubmenuTimerRef.current);
      }
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("contextmenu", handleOutside, true);
      document.removeEventListener("keydown", handleKey);
    };
  }, [onClose]);

  const clearSubmenuTimer = () => {
    if (closeSubmenuTimerRef.current !== null) {
      window.clearTimeout(closeSubmenuTimerRef.current);
      closeSubmenuTimerRef.current = null;
    }
  };

  const openSubmenu = () => {
    clearSubmenuTimer();
    const triggerRect = openWithTriggerRef.current?.getBoundingClientRect();
    if (triggerRect) {
      const next = computeContextMenuPosition({
        anchorX: triggerRect.right + 2,
        anchorY: triggerRect.top,
        width: 192,
        height: 180,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      setSubmenuPos({ top: next.top, left: next.left });
    }
    setSubmenuOpen(true);
  };

  const scheduleCloseSubmenu = () => {
    clearSubmenuTimer();
    closeSubmenuTimerRef.current = window.setTimeout(() => {
      setSubmenuOpen(false);
    }, 120);
  };

  const closeSubmenu = () => {
    clearSubmenuTimer();
    setSubmenuOpen(false);
  };

  const item = (
    action: TransferMenuAction,
    icon: ReactNode,
    label: string,
    opts: { destructive?: boolean; disabled?: boolean } = {}
  ) => (
    <button
      key={action}
      type="button"
      data-testid={`transfer-ctx-${action}`}
      disabled={opts.disabled}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs cursor-default select-none disabled:pointer-events-none disabled:opacity-40 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        opts.destructive
          ? "text-destructive hover:bg-destructive/10 [&_svg]:text-destructive"
          : "hover:bg-accent hover:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground"
      )}
      onMouseEnter={closeSubmenu}
      onClick={() => {
        if (!opts.disabled) {
          onAction(action);
        }
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );

  const sep = (key: string) => <div key={key} className="-mx-1 my-1 h-px bg-border" />;

  const renderGroups = (groups: ReactNode[][]) => {
    const nonEmpty = groups.filter((g) => g.length > 0);
    const out: ReactNode[] = [];
    nonEmpty.forEach((group, idx) => {
      if (idx > 0) out.push(sep(`sep-${idx}`));
      out.push(...group);
    });
    return out;
  };

  let content: ReactNode[];

  if (!ctx.entry) {
    // 空白处右键菜单
    const writeGroup: ReactNode[] = [];
    if (capabilities.canCopyPaste && canWriteInDir) {
      writeGroup.push(item("paste", <Clipboard />, t("transfer.menu.paste"), { disabled: !canPasteHere }));
    }
    if (capabilities.canCreateFolder && canWriteInDir) {
      writeGroup.push(item("newFolder", <FolderPlus />, t("transfer.menu.newFolder")));
    }
    if (capabilities.canCreateFile && canWriteInDir) {
      writeGroup.push(item("newFile", <FilePlus />, t("transfer.menu.newFile")));
    }
    const utilGroup: ReactNode[] = [
      item("copyPath", <Copy />, t("transfer.menu.copyPath")),
      item("refresh", <RefreshCw />, t("transfer.menu.refresh")),
    ];
    content = renderGroups([writeGroup, utilGroup]);
  } else if (!isEntryMutable(ctx.entry)) {
    // 只读层（如对象存储 bucket 列表层、Windows 盘符根层）：只能进入
    const openGroup: ReactNode[] = [];
    if (ctx.entry.isDir) {
      openGroup.push(item("open", <FolderOpen />, t("transfer.menu.open")));
    }
    content = openGroup;
  } else {
    const entry = ctx.entry;
    const isMulti = ctx.selectedEntries.length > 1;

    const transferGroup: ReactNode[] = [];
    if (transferToOtherLabel) {
      const dirIcon =
        transferDirection === "upload" ? (
          <ArrowUp />
        ) : transferDirection === "download" ? (
          <ArrowDown />
        ) : (
          <ArrowLeftRight />
        );
      transferGroup.push(item("transferToOther", dirIcon, transferToOtherLabel));
    }

    const openGroup: ReactNode[] = [];
    if (!isMulti && entry.isDir) {
      openGroup.push(item("open", <FolderOpen />, t("transfer.menu.open")));
    }
    if (!isMulti && !entry.isDir && capabilities.canOpenDefault) {
      openGroup.push(item("openDefault", <ExternalLink />, t("transfer.menu.openDefault")));
    }
    if (!isMulti && !entry.isDir && capabilities.canEditRemote) {
      openGroup.push(item("edit", <PencilLine />, t("transfer.menu.edit")));
      openGroup.push(item("externalEdit", <ExternalLink />, t("externalEdit.actions.open")));
      openGroup.push(
        <button
          key="openWith"
          ref={openWithTriggerRef}
          type="button"
          data-testid="transfer-ctx-openWith"
          aria-haspopup="menu"
          aria-expanded={submenuOpen}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs cursor-default select-none hover:bg-accent hover:text-accent-foreground [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-muted-foreground",
            submenuOpen && "bg-accent text-accent-foreground"
          )}
          onMouseEnter={openSubmenu}
          onMouseLeave={scheduleCloseSubmenu}
          onClick={openSubmenu}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openSubmenu();
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              closeSubmenu();
            }
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            <AppWindow />
            <span className="truncate">{t("externalEdit.actions.openWith")}</span>
          </span>
          <ChevronRight className="size-3.5 text-muted-foreground" />
        </button>
      );
    }

    const clipGroup: ReactNode[] = [];
    if (capabilities.canCopyPaste) {
      clipGroup.push(item("copy", <Copy />, t("transfer.menu.copy")));
      clipGroup.push(item("cut", <Scissors />, t("transfer.menu.cut")));
      if (canWriteInDir) {
        clipGroup.push(item("paste", <Clipboard />, t("transfer.menu.paste"), { disabled: !canPasteHere }));
      }
    }

    const editGroup: ReactNode[] = [];
    if (!isMulti && capabilities.canRename) {
      editGroup.push(item("rename", <Edit3 />, t("transfer.menu.rename")));
    }
    if (capabilities.canCreateFolder && canWriteInDir) {
      editGroup.push(item("newFolder", <FolderPlus />, t("transfer.menu.newFolder")));
    }
    if (capabilities.canCreateFile && canWriteInDir) {
      editGroup.push(item("newFile", <FilePlus />, t("transfer.menu.newFile")));
    }

    const metaGroup: ReactNode[] = [];
    if (!isMulti && capabilities.canReveal) {
      metaGroup.push(item("reveal", <FolderSearch />, t("transfer.menu.reveal")));
    }
    metaGroup.push(item("copyPath", <Copy />, t("transfer.menu.copyPath")));
    if (!isMulti && !entry.isDir && capabilities.canCopyLink) {
      metaGroup.push(item("copyLink", <Link2 />, t("transfer.menu.copyLink")));
    }
    if (!isMulti && capabilities.canPermissions) {
      metaGroup.push(item("permission", <KeyRound />, t("transfer.menu.permission")));
    }
    if (!isMulti && capabilities.canProperties && canShowProperties(entry)) {
      metaGroup.push(item("properties", <Info />, t("transfer.menu.properties")));
    }

    const deleteGroup: ReactNode[] = [];
    if (capabilities.canDelete) {
      const deleteLabel = capabilities.deleteIsTrash ? t("transfer.menu.moveToTrash") : t("transfer.menu.delete");
      deleteGroup.push(item("delete", <Trash2 />, deleteLabel, { destructive: true }));
    }

    content = renderGroups([transferGroup, openGroup, clipGroup, editGroup, metaGroup, deleteGroup]);
  }

  if (content.length === 0) return null;

  const showOpenWithSubmenu = Boolean(
    submenuOpen && ctx.entry && !ctx.entry.isDir && ctx.selectedEntries.length <= 1 && capabilities.canEditRemote
  );

  return createPortal(
    <>
      <div
        ref={ref}
        role="menu"
        data-testid="transfer-context-menu"
        style={{ top: pos.top, left: pos.left, visibility: visible ? "visible" : "hidden" }}
        className="fixed z-50 min-w-[11rem] rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
      >
        {content}
      </div>

      {showOpenWithSubmenu && (
        <div
          ref={submenuRef}
          role="menu"
          data-testid="transfer-ctx-openWith-submenu"
          style={{ top: submenuPos.top, left: submenuPos.left }}
          className="fixed z-50 min-w-[11rem] max-w-[16rem] max-h-[min(18rem,calc(100vh-16px))] overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
          onMouseEnter={openSubmenu}
          onMouseLeave={scheduleCloseSubmenu}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              closeSubmenu();
              openWithTriggerRef.current?.focus();
            }
          }}
        >
          {externalEditors.length === 0 ? (
            <button
              type="button"
              role="menuitem"
              disabled
              data-testid="transfer-ctx-openWith-empty"
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground cursor-default select-none disabled:pointer-events-none disabled:opacity-50"
            >
              {t("externalEdit.actions.noExternalEditors")}
            </button>
          ) : (
            externalEditors.map((editor) => {
              const isDefault = defaultEditorId ? editor.id === defaultEditorId : editor.default;
              return (
                <button
                  key={editor.id}
                  type="button"
                  role="menuitem"
                  data-testid={`transfer-ctx-openWith-editor-${editor.id}`}
                  className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs cursor-default select-none hover:bg-accent hover:text-accent-foreground"
                  onClick={() => {
                    onOpenWithEditor?.(editor.id);
                  }}
                >
                  <span className="truncate">{editor.name}</span>
                  {isDefault && (
                    <span className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {t("externalEdit.settings.defaultBadge")}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}
    </>,
    document.body
  );
}
