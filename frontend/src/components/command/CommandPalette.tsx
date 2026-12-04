import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Server, MessageSquare, FileCode, PanelLeft, Import, Archive } from "lucide-react";
import { toast } from "sonner";
import { Input, ScrollArea, cn } from "@opskat/ui";
import { getIconComponent, getIconColor } from "@/components/asset/IconPicker";
import { filterAssets } from "@/lib/assetSearch";
import { highlightMatch, type HighlightSegment } from "@/lib/highlightMatch";
import { pinyinMatch } from "@/lib/pinyin";
import { openAssetDefault } from "@/lib/openAssetDefault";
import { resolveSnippetTarget } from "@/lib/snippetTarget";
import { isRunnableCategoryId, runSnippetOnAsset } from "@/components/snippet/snippetRun";
import { useAssetStore } from "@/stores/assetStore";
import { useRecentAssetStore } from "@/stores/recentAssetStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useLayoutStore } from "@/stores/layoutStore";
import {
  openPageTab,
  openSettingsTab,
  useTabStore,
  type Tab,
  type InfoTabMeta,
  type PageTabMeta,
} from "@/stores/tabStore";
import { resolveTabLabel, getBuiltinPageMeta, builtinPageTabMeta } from "@/components/layout/pageTabMeta";
import type { asset_entity, snippet_entity } from "../../../wailsjs/go/models";
import { errorMessage } from "@/lib/errorMessage";

// Max snippets shown in the palette: a small recency list when idle, a wider
// set while searching.
const SNIPPETS_EMPTY_LIMIT = 5;
const SNIPPETS_QUERY_LIMIT = 20;

// ──────────────────────────────────────────────
// Props
// ──────────────────────────────────────────────

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onConnectAsset: (asset: asset_entity.Asset) => void;
}

// ──────────────────────────────────────────────
// Row types
// ──────────────────────────────────────────────

interface TabRow {
  kind: "tab";
  id: string;
  tab: Tab;
}

interface AssetRow {
  kind: "asset";
  id: string;
  asset: asset_entity.Asset;
  groupPath: string;
}

interface SnippetRow {
  kind: "snippet";
  id: string;
  snippet: snippet_entity.Snippet;
}

/** 页面跳转与界面动作：只在搜索时出现，不挤占空查询的最近/已打开列表。 */
interface ActionRow {
  kind: "action";
  id: string;
  label: string;
  icon: IconMeta["component"];
  run: () => void;
}

type Row = TabRow | AssetRow | SnippetRow | ActionRow;

interface Section {
  label: string;
  rows: Row[];
}

// ──────────────────────────────────────────────
// Helper: resolve asset id from a tab
// ──────────────────────────────────────────────

function tabAssetId(tab: Tab): number | null {
  if (tab.meta.type === "terminal" || tab.meta.type === "query") return tab.meta.assetId;
  if (tab.meta.type === "info" && (tab.meta as InfoTabMeta).targetType === "asset")
    return (tab.meta as InfoTabMeta).targetId;
  if (tab.meta.type === "page" && (tab.meta as PageTabMeta).assetId) return (tab.meta as PageTabMeta).assetId!;
  return null;
}

// ──────────────────────────────────────────────
// Helper: resolve icon meta for a tab
// ──────────────────────────────────────────────

interface IconMeta {
  component: React.ComponentType<{ className?: string; style?: React.CSSProperties }>;
  style?: React.CSSProperties;
  muted?: boolean;
}

function resolveTabIcon(tab: Tab): IconMeta {
  if (tab.type === "ai") return { component: MessageSquare, muted: true };
  const pageMeta = getBuiltinPageMeta(tab);
  if (pageMeta) return { component: pageMeta.icon };
  if (tab.icon) {
    const component = getIconComponent(tab.icon);
    const color = getIconColor(tab.icon);
    return { component, style: color ? { color } : undefined };
  }
  return { component: Server, muted: true };
}

function resolveAssetIcon(asset: asset_entity.Asset): IconMeta {
  if (asset.Icon) {
    const component = getIconComponent(asset.Icon);
    const color = getIconColor(asset.Icon);
    return { component, style: color ? { color } : undefined };
  }
  return { component: Server, muted: true };
}

function renderIcon(meta: IconMeta): React.ReactNode {
  const className = cn("h-4 w-4 shrink-0", meta.muted && "text-muted-foreground");
  return React.createElement(meta.component, { className, style: meta.style });
}

// ──────────────────────────────────────────────
// Helper: highlight segments renderer
// ──────────────────────────────────────────────

function HighlightedText({ segments }: { segments: HighlightSegment[] }) {
  return (
    <>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark key={i} className="bg-primary/20 text-foreground rounded-sm px-0">
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        )
      )}
    </>
  );
}

// ──────────────────────────────────────────────
// Main component — popover body (no wrapper)
// ──────────────────────────────────────────────

export function CommandPalette({ open, onClose, onConnectAsset }: CommandPaletteProps) {
  const { t } = useTranslation();

  // Store subscriptions
  const tabs = useTabStore((s) => s.tabs);
  const activeTabId = useTabStore((s) => s.activeTabId);
  const assets = useAssetStore((s) => s.assets);
  const groups = useAssetStore((s) => s.groups);
  const recentIds = useRecentAssetStore((s) => s.recentIds);
  const snippets = useSnippetStore((s) => s.all);
  const snippetCategories = useSnippetStore((s) => s.categories);
  const toolbarHidden = useLayoutStore((s) => s.toolbarHidden);

  // Local state
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // Reset state on open transition (closed -> open)
  const prevOpen = useRef(false);
  useEffect(() => {
    if (open && !prevOpen.current) {
      setQuery("");
      setActiveIndex(0);
      // Focus on next tick to win against Radix focus management
      requestAnimationFrame(() => inputRef.current?.focus());
      // Refresh snippets each open (they change on the Snippets page); load
      // categories only if we have none yet — they're needed to tell which
      // snippets are runnable.
      void useSnippetStore
        .getState()
        .loadAll()
        .catch((e) => console.error(e));
      if (useSnippetStore.getState().categories.length === 0) {
        void useSnippetStore
          .getState()
          .loadCategories()
          .catch((e) => console.error(e));
      }
    }
    prevOpen.current = open;
  }, [open]);

  // Reset activeIndex when query changes — compare against the previous
  // render's query instead of a setState-in-effect cascade.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActiveIndex(0);
  }

  // ────────────────────────────────────────────
  // Sections computation
  // ────────────────────────────────────────────

  const sections = useMemo((): Section[] => {
    const assetById = new Map(assets.map((a) => [a.ID, a]));

    const runnableSnippets = snippets.filter((s) => isRunnableCategoryId(s.Category, snippetCategories));
    const toSnippetRow = (s: snippet_entity.Snippet): SnippetRow => ({
      kind: "snippet",
      id: `snippet-${s.ID}`,
      snippet: s,
    });

    if (!query.trim()) {
      const openedRows: TabRow[] = tabs.map((tab) => ({ kind: "tab", id: `tab-${tab.id}`, tab }));
      const openedAssetIds = new Set(tabs.map(tabAssetId).filter((id): id is number => id !== null));
      const recentRows: AssetRow[] = recentIds
        .filter((id) => !openedAssetIds.has(id) && assetById.has(id))
        .slice(0, 5)
        .map((id) => {
          const asset = assetById.get(id)!;
          return { kind: "asset", id: `asset-recent-${id}`, asset, groupPath: "" };
        });

      const snippetRows = runnableSnippets.slice(0, SNIPPETS_EMPTY_LIMIT).map(toSnippetRow);

      const result: Section[] = [];
      if (openedRows.length > 0) {
        result.push({ label: t("commandPalette.section.opened"), rows: openedRows });
      }
      if (recentRows.length > 0) {
        result.push({ label: t("commandPalette.section.recent"), rows: recentRows });
      }
      if (snippetRows.length > 0) {
        result.push({ label: t("commandPalette.section.snippets"), rows: snippetRows });
      }
      return result;
    }

    const lowerQuery = query.toLowerCase();

    const matchedTabs = tabs.filter((tab) => {
      if (resolveTabLabel(tab, t).toLowerCase().includes(lowerQuery)) return true;
      const assetId = tabAssetId(tab);
      if (assetId !== null) {
        const asset = assetById.get(assetId);
        if (asset && asset.Name.toLowerCase().includes(lowerQuery)) return true;
      }
      return false;
    });

    const openedRows: TabRow[] = matchedTabs.map((tab) => ({ kind: "tab", id: `tab-${tab.id}`, tab }));
    const openedAssetIds = new Set(matchedTabs.map(tabAssetId).filter((id): id is number => id !== null));

    const filtered = filterAssets(assets, groups, { query, limit: 50 });
    const assetRows: AssetRow[] = filtered
      .filter(({ asset }) => !openedAssetIds.has(asset.ID))
      .map(({ asset, groupPath }) => ({ kind: "asset", id: `asset-${asset.ID}`, asset, groupPath }));

    const snippetRows = runnableSnippets
      .filter((s) => pinyinMatch(s.Name, query) || (!!s.Description && pinyinMatch(s.Description, query)))
      .slice(0, SNIPPETS_QUERY_LIMIT)
      .map(toSnippetRow);

    const actionRows: ActionRow[] = [
      ...Object.entries(builtinPageTabMeta).map(([pageId, meta]) => ({
        kind: "action" as const,
        id: `page-${pageId}`,
        label: t(meta.labelKey),
        icon: meta.icon,
        run: () => openPageTab(pageId),
      })),
      {
        kind: "action" as const,
        id: "settings-import",
        label: t("commandPalette.action.importFromTools"),
        icon: Import,
        run: () => openSettingsTab(t("nav.settings"), "import"),
      },
      {
        kind: "action" as const,
        id: "settings-backup",
        label: t("commandPalette.action.backupRestore"),
        icon: Archive,
        run: () => openSettingsTab(t("nav.settings"), "backup"),
      },
      {
        kind: "action" as const,
        id: "toggle-toolbar",
        label: toolbarHidden ? t("panel.showSidebar") : t("panel.hideSidebar"),
        icon: PanelLeft,
        run: () => useLayoutStore.getState().toggleToolbar(),
      },
    ].filter((row) => pinyinMatch(row.label, query));

    const result: Section[] = [];
    if (openedRows.length > 0) {
      result.push({ label: t("commandPalette.section.opened"), rows: openedRows });
    }
    if (actionRows.length > 0) {
      result.push({ label: t("commandPalette.section.actions"), rows: actionRows });
    }
    if (assetRows.length > 0) {
      result.push({ label: t("commandPalette.section.assets"), rows: assetRows });
    }
    if (snippetRows.length > 0) {
      result.push({ label: t("commandPalette.section.snippets"), rows: snippetRows });
    }
    return result;
  }, [query, tabs, assets, groups, recentIds, snippets, snippetCategories, toolbarHidden, t]);

  const flatRows = useMemo(() => sections.flatMap((s) => s.rows), [sections]);

  // ────────────────────────────────────────────
  // Keyboard handler
  // ────────────────────────────────────────────

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatRows.length === 0) return;
      setActiveIndex((i) => Math.min(i + 1, flatRows.length - 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatRows.length === 0) return;
      setActiveIndex((i) => Math.max(i - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      const row = flatRows[activeIndex];
      if (!row) return;
      activateRow(row);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
  };

  const activateSnippet = (snippet: snippet_entity.Snippet) => {
    const assetsById = new Map(assets.map((a) => [a.ID, a]));
    const activeTab = tabs.find((tb) => tb.id === activeTabId);
    const target = resolveSnippetTarget({ snippet, activeTab, assetsById, categories: snippetCategories });
    if (target.kind === "active") {
      // Land the snippet in the active tool tab (insert only, never executes).
      void runSnippetOnAsset(target.asset, snippet.Content ?? "").catch((e) => {
        toast.error(errorMessage(e));
      });
      useSnippetStore.getState().recordUse(snippet.ID);
      void useSnippetStore
        .getState()
        .setLastAssets(snippet.ID, [target.asset.ID])
        .catch((e) => console.error(e));
    } else {
      // No matching active tab — hand off to the asset-picker drawer (App-level).
      useSnippetStore.getState().requestHostPick(snippet);
    }
  };

  const activateRow = (row: Row) => {
    if (row.kind === "tab") {
      useTabStore.getState().activateTab(row.tab.id);
    } else if (row.kind === "asset") {
      openAssetDefault(row.asset, onConnectAsset);
    } else if (row.kind === "action") {
      row.run();
    } else {
      activateSnippet(row.snippet);
    }
    onClose();
  };

  // ────────────────────────────────────────────
  // Badge helper
  // ────────────────────────────────────────────

  const badgeKey = (tab: Tab): string => {
    switch (tab.type) {
      case "terminal":
        return "commandPalette.badge.terminal";
      case "query":
        return "commandPalette.badge.query";
      case "info":
        return "commandPalette.badge.info";
      case "page":
        return "commandPalette.badge.page";
      case "ai":
        return "commandPalette.badge.ai";
      default:
        return "";
    }
  };

  // ────────────────────────────────────────────
  // Scroll active row into view
  // ────────────────────────────────────────────

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!listRef.current) return;
    const el = listRef.current.querySelector(`[data-active-index="${activeIndex}"]`);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  // ────────────────────────────────────────────
  // Empty state text
  // ────────────────────────────────────────────

  const emptyKey =
    flatRows.length === 0 ? (query.trim() ? "commandPalette.empty.noMatch" : "commandPalette.empty.noContent") : null;

  // ────────────────────────────────────────────
  // Render — flat body, meant to live inside a popover
  // ────────────────────────────────────────────

  if (!open) return null;

  let rowIndex = 0;

  return (
    <div className="flex flex-col" role="dialog" aria-label={t("commandPalette.placeholder")}>
      {/* Search input */}
      <div className="flex items-center border-b px-3">
        <Input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("commandPalette.placeholder")}
          className="border-0 shadow-none focus-visible:ring-0 rounded-none h-11 text-sm px-0"
        />
      </div>

      {/* Results list */}
      <ScrollArea className="[&>[data-slot=scroll-area-viewport]]:max-h-96">
        <div ref={listRef} className="py-1">
          {emptyKey ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t(emptyKey)}</p>
          ) : (
            <div role="listbox" aria-label={t("commandPalette.placeholder")}>
              {sections.map((section) => (
                <div key={section.label}>
                  <p className="px-3 py-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {section.label}
                  </p>
                  {section.rows.map((row) => {
                    const idx = rowIndex++;
                    const isActive = idx === activeIndex;

                    if (row.kind === "tab") {
                      const { tab } = row;
                      const key = badgeKey(tab);
                      const resolvedLabel = resolveTabLabel(tab, t);
                      const segments = highlightMatch(resolvedLabel, query);
                      return (
                        <button
                          key={row.id}
                          type="button"
                          role="option"
                          data-active-index={idx}
                          aria-selected={isActive}
                          className={cn(
                            "flex w-full items-center gap-2.5 px-3 py-2 cursor-pointer select-none rounded-sm mx-1 text-left",
                            isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                          )}
                          onClick={() => activateRow(row)}
                          onMouseEnter={() => setActiveIndex(idx)}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-success shrink-0" />
                          {renderIcon(resolveTabIcon(tab))}
                          <span className="flex-1 truncate text-sm">
                            <HighlightedText segments={segments} />
                          </span>
                          {key && (
                            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                              {t(key)}
                            </span>
                          )}
                        </button>
                      );
                    }

                    if (row.kind === "action") {
                      return (
                        <button
                          key={row.id}
                          type="button"
                          role="option"
                          data-active-index={idx}
                          aria-selected={isActive}
                          className={cn(
                            "flex w-full items-center gap-2.5 px-3 py-2 cursor-pointer select-none rounded-sm mx-1 text-left",
                            isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                          )}
                          onClick={() => activateRow(row)}
                          onMouseEnter={() => setActiveIndex(idx)}
                        >
                          {React.createElement(row.icon, { className: "h-4 w-4 shrink-0 text-muted-foreground" })}
                          <span className="flex-1 min-w-0 truncate text-sm">
                            <HighlightedText segments={highlightMatch(row.label, query)} />
                          </span>
                        </button>
                      );
                    }

                    if (row.kind === "snippet") {
                      const { snippet } = row;
                      const category = snippetCategories.find((c) => c.id === snippet.Category);
                      const segments = highlightMatch(snippet.Name, query);
                      return (
                        <button
                          key={row.id}
                          type="button"
                          role="option"
                          data-active-index={idx}
                          aria-selected={isActive}
                          className={cn(
                            "flex w-full items-center gap-2.5 px-3 py-2 cursor-pointer select-none rounded-sm mx-1 text-left",
                            isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                          )}
                          onClick={() => activateRow(row)}
                          onMouseEnter={() => setActiveIndex(idx)}
                        >
                          <FileCode className="h-4 w-4 shrink-0 text-muted-foreground" />
                          <span className="flex-1 min-w-0 truncate text-sm">
                            <HighlightedText segments={segments} />
                            {snippet.Description && (
                              <span className="ml-2 text-xs text-muted-foreground">{snippet.Description}</span>
                            )}
                          </span>
                          {category && (
                            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                              {category.label}
                            </span>
                          )}
                        </button>
                      );
                    }

                    const { asset, groupPath } = row;
                    const assetIconMeta = resolveAssetIcon(asset);
                    const segments = highlightMatch(asset.Name, query);

                    return (
                      <button
                        key={row.id}
                        type="button"
                        role="option"
                        data-active-index={idx}
                        aria-selected={isActive}
                        className={cn(
                          "flex w-full items-center gap-2.5 px-3 py-2 cursor-pointer select-none rounded-sm mx-1 text-left",
                          isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                        )}
                        onClick={() => activateRow(row)}
                        onMouseEnter={() => setActiveIndex(idx)}
                      >
                        {renderIcon(assetIconMeta)}
                        <span className="flex-1 min-w-0 truncate text-sm">
                          <HighlightedText segments={segments} />
                          {groupPath && <span className="ml-2 text-xs text-muted-foreground">{groupPath}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </ScrollArea>

      {/* Footer */}
      <div className="flex items-center gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
        <span>↑↓ {t("commandPalette.footer.navigate")}</span>
        <span>↵ {t("commandPalette.footer.open")}</span>
        <span>Esc {t("commandPalette.footer.close")}</span>
      </div>
    </div>
  );
}
