import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import {
  AppWindow,
  ArrowLeftRight,
  ChevronRight,
  Clipboard,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FilePlus,
  FolderDown,
  FolderOpen,
  FolderPlus,
  Info,
  KeyRound,
  PencilLine,
  RefreshCw,
  Scissors,
  Terminal,
  Trash2,
} from "lucide-react";
import { cn, computeContextMenuPosition } from "@opskat/ui";
import { type ExternalEditEditor } from "@/lib/externalEditApi";
import { type CtxMenuState } from "./types";

interface FloatingMenuProps {
  canPaste: boolean;
  canOpenTransfer?: boolean;
  ctx: CtxMenuState;
  externalEditors?: ExternalEditEditor[];
  defaultEditorId?: string;
  onAction: (action: string) => void;
  onOpenWithEditor?: (editorId: string) => void;
  onClose: () => void;
}

export function FloatingMenu({
  canPaste,
  canOpenTransfer = false,
  ctx,
  externalEditors = [],
  defaultEditorId,
  onAction,
  onOpenWithEditor,
  onClose,
}: FloatingMenuProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const openWithTriggerRef = useRef<HTMLButtonElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const closeSubmenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [visible, setVisible] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [openWithOpen, setOpenWithOpen] = useState(false);
  const [submenuPos, setSubmenuPos] = useState({ top: 0, left: 0 });
  const [submenuVisible, setSubmenuVisible] = useState(false);

  const clearSubmenuCloseTimer = useCallback(() => {
    if (closeSubmenuTimerRef.current !== null) {
      clearTimeout(closeSubmenuTimerRef.current);
      closeSubmenuTimerRef.current = null;
    }
  }, []);

  const openSubmenu = useCallback(() => {
    clearSubmenuCloseTimer();
    setOpenWithOpen(true);
  }, [clearSubmenuCloseTimer]);

  const closeSubmenu = useCallback(() => {
    clearSubmenuCloseTimer();
    setOpenWithOpen(false);
    setSubmenuVisible(false);
  }, [clearSubmenuCloseTimer]);

  const scheduleCloseSubmenu = useCallback(() => {
    clearSubmenuCloseTimer();
    closeSubmenuTimerRef.current = setTimeout(() => {
      closeSubmenuTimerRef.current = null;
      setOpenWithOpen(false);
      setSubmenuVisible(false);
    }, 120);
  }, [clearSubmenuCloseTimer]);

  useEffect(() => () => clearSubmenuCloseTimer(), [clearSubmenuCloseTimer]);

  useLayoutEffect(() => {
    if (!ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const next = computeContextMenuPosition({
      anchorX: ctx.x,
      anchorY: ctx.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPos({ top: next.top, left: next.left });
    setVisible(true);
  }, [ctx.x, ctx.y]);

  const multiCount = ctx.selectedEntries.length;
  const multi = multiCount > 1;
  const showOpenWithSubmenu = openWithOpen && !multi && !!ctx.entry && !ctx.entry.isDir && !!ctx.canExternalEdit;

  useLayoutEffect(() => {
    if (!showOpenWithSubmenu || !openWithTriggerRef.current || !submenuRef.current) return;
    const triggerRect = openWithTriggerRef.current.getBoundingClientRect();
    const submenuRect = submenuRef.current.getBoundingClientRect();
    const gap = 4;
    const padding = 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let left = triggerRect.right + gap;
    if (left + submenuRect.width > viewportWidth - padding) {
      left = Math.max(padding, triggerRect.left - submenuRect.width - gap);
    }

    const maxTop = Math.max(padding, viewportHeight - submenuRect.height - padding);
    const top = Math.min(Math.max(padding, triggerRect.top - 4), maxTop);

    setSubmenuPos({ top, left });
    setSubmenuVisible(true);
  }, [showOpenWithSubmenu, pos.left, pos.top, externalEditors.length]);

  useEffect(() => {
    const timer = setTimeout(() => setInteractive(true), 150);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handlePointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || submenuRef.current?.contains(target)) return;
      onClose();
    };
    const timer = setTimeout(() => {
      document.addEventListener("pointerdown", handlePointer, true);
    }, 50);
    document.addEventListener("keydown", handleKey);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", handlePointer, true);
      document.removeEventListener("keydown", handleKey);
    };
  }, [onClose]);

  const item = (
    action: string,
    icon: ReactNode,
    label: string,
    opts: { destructive?: boolean; disabled?: boolean } = {}
  ) => (
    <button
      key={action}
      type="button"
      disabled={opts.disabled}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm cursor-default select-none disabled:pointer-events-none disabled:opacity-40 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        opts.disabled && "pointer-events-none opacity-40",
        opts.destructive
          ? "text-destructive hover:bg-destructive/10 [&_svg]:text-destructive"
          : "hover:bg-accent hover:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground"
      )}
      onMouseEnter={closeSubmenu}
      onClick={() => !opts.disabled && onAction(action)}
    >
      {icon}
      {label}
    </button>
  );

  const separator = <div className="-mx-1 my-1 h-px bg-border" />;

  return createPortal(
    <>
      <div
        ref={ref}
        className={cn(
          "z-50 min-w-[13rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md",
          visible && "animate-in fade-in-0 zoom-in-95"
        )}
        style={{
          position: "fixed",
          top: pos.top,
          left: pos.left,
          visibility: visible ? "visible" : "hidden",
          pointerEvents: interactive ? "auto" : "none",
        }}
      >
        {multi ? (
          <>
            {item("downloadSelected", <Download />, t("sftp.menu.downloadSelected", { count: multiCount }))}
            {separator}
            {item("cutSelected", <Scissors />, t("sftp.menu.cutSelected", { count: multiCount }))}
            {item("copySelected", <Copy />, t("sftp.menu.copySelected", { count: multiCount }))}
            {item("copySelectedFilePaths", <Copy />, t("sftp.menu.copySelectedFilePaths", { count: multiCount }))}
            {item("paste", <Clipboard />, t("sftp.menu.paste"), { disabled: !canPaste })}
            {separator}
            {item("deleteSelected", <Trash2 />, t("sftp.menu.deleteSelected", { count: multiCount }), {
              destructive: true,
            })}
          </>
        ) : ctx.entry ? (
          ctx.entry.isDir ? (
            <>
              {item("open", <FolderOpen />, t("action.open"))}
              {item("openTerminal", <Terminal />, t("sftp.menu.openTerminal"))}
              {item("downloadDir", <FolderDown />, t("sftp.menu.downloadFolder"))}
              {separator}
              {item("cut", <Scissors />, t("sftp.menu.cut"))}
              {item("copy", <Copy />, t("sftp.menu.copy"))}
              {item("copyFilePath", <Copy />, t("sftp.menu.copyFilePath"))}
              {item("paste", <Clipboard />, t("sftp.menu.paste"), { disabled: !canPaste })}
              {separator}
              {item("rename", <Edit3 />, t("sftp.menu.rename"))}
              {item("permission", <KeyRound />, t("sftp.menu.permission"))}
              {item("properties", <Info />, t("sftp.menu.properties"))}
              {separator}
              {item("delete", <Trash2 />, t("sftp.menu.delete"), { destructive: true })}
            </>
          ) : (
            <>
              {ctx.canExternalEdit && (
                <>
                  {item("edit", <PencilLine />, t("action.edit"))}
                  {item("externalEdit", <ExternalLink />, t("externalEdit.actions.open"))}
                  <button
                    ref={openWithTriggerRef}
                    type="button"
                    data-testid="sftp-menu-open-with"
                    aria-haspopup="menu"
                    aria-expanded={showOpenWithSubmenu}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm cursor-default select-none hover:bg-accent hover:text-accent-foreground [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
                      showOpenWithSubmenu && "bg-accent text-accent-foreground"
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
                    <ChevronRight className="size-4 text-muted-foreground" />
                  </button>
                  {separator}
                </>
              )}
              {item("download", <Download />, t("sftp.menu.downloadFile"))}
              {separator}
              {item("cut", <Scissors />, t("sftp.menu.cut"))}
              {item("copy", <Copy />, t("sftp.menu.copy"))}
              {item("copyFilePath", <Copy />, t("sftp.menu.copyFilePath"))}
              {item("paste", <Clipboard />, t("sftp.menu.paste"), { disabled: !canPaste })}
              {separator}
              {item("rename", <Edit3 />, t("sftp.menu.rename"))}
              {item("permission", <KeyRound />, t("sftp.menu.permission"))}
              {item("properties", <Info />, t("sftp.menu.properties"))}
              {separator}
              {item("delete", <Trash2 />, t("sftp.menu.delete"), { destructive: true })}
            </>
          )
        ) : (
          <>
            {item("refresh", <RefreshCw />, t("action.refresh"))}
            {separator}
            {item("newFolder", <FolderPlus />, t("sftp.newFolder"))}
            {item("newFile", <FilePlus />, t("sftp.menu.newFile"))}
            {item("paste", <Clipboard />, t("sftp.menu.paste"), { disabled: !canPaste })}
            {canOpenTransfer && (
              <>
                {separator}
                {item("openTransfer", <ArrowLeftRight />, t("transfer.entry.openCurrentDir"))}
              </>
            )}
            {item("copyCurrentPath", <Copy />, t("sftp.menu.copyCurrentPath"))}
          </>
        )}
      </div>

      {showOpenWithSubmenu && (
        <div
          ref={submenuRef}
          role="menu"
          data-testid="sftp-menu-open-with-submenu"
          className={cn(
            "z-50 min-w-[12rem] max-w-[18rem] max-h-[min(20rem,calc(100vh-16px))] overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md",
            submenuVisible && "animate-in fade-in-0 zoom-in-95"
          )}
          style={{
            position: "fixed",
            top: submenuPos.top,
            left: submenuPos.left,
            visibility: submenuVisible ? "visible" : "hidden",
            pointerEvents: interactive ? "auto" : "none",
          }}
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
              data-testid="sftp-menu-open-with-empty"
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground cursor-default select-none disabled:pointer-events-none disabled:opacity-50"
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
                  data-testid={`sftp-menu-open-with-editor-${editor.id}`}
                  className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm cursor-default select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
                  onClick={() => onOpenWithEditor?.(editor.id)}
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
