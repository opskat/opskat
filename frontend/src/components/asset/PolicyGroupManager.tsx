import { useState, useEffect, useCallback, useRef } from "react";
import { requestAutoBackupCheck } from "@/lib/autoBackupSync";
import { onBackupRestored } from "@/lib/backupEvents";
import { useTranslation } from "react-i18next";
import { Lock, Copy, Trash2, Plus, Save, ChevronDown, ChevronRight, Puzzle } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, Button, Input, Separator, ConfirmDialog } from "@opskat/ui";
import { PolicyTagEditor } from "@/components/asset/PolicyTagEditor";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { ListPolicyGroups } from "../../../wailsjs/go/system/System";
import {
  CreatePolicyGroup,
  UpdatePolicyGroup,
  DeletePolicyGroup,
  CopyPolicyGroup,
} from "../../../wailsjs/go/system/System";
import { loadExtensionLocales } from "@/extension/i18n";
import { policy_group_entity } from "../../../wailsjs/go/models";
import { AsyncState, type AsyncStatus } from "@/components/common/AsyncState";
import { errorMessage } from "@/lib/errorMessage";

interface PolicyGroupManagerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onGroupsChanged?: () => void;
  initialTab?: string;
}

const builtinTabs: { key: string; label: string; labelKey?: string }[] = [
  { key: "command", label: "SSH" },
  { key: "query", label: "Database", labelKey: "asset.typeDatabase" },
  { key: "redis", label: "Redis" },
  { key: "mongo", label: "MongoDB" },
  { key: "kafka", label: "Kafka" },
  { key: "etcd", label: "etcd" },
  { key: "oss", label: "Object Storage", labelKey: "asset.typeOSS" },
];

const builtinTabKeys = new Set(builtinTabs.map((t) => t.key));
const tabAliasMap: Record<string, string> = {
  k8s: "command",
};

function resolveInitialTab(initialTab?: string) {
  return tabAliasMap[initialTab || ""] || initialTab || "command";
}

/** allow_list/deny_list 型策略（非 query）的标签与占位符 i18n key，按 policyType 取；
 *  未在表中列出的类型（ssh/redis/mongo/etcd 都走同一套 command 语义）落回通用 cmdPolicy* key。
 *  三种取值已经无法再用三元表达式表达，改成数据表——加新策略类型只需加一行，不用碰 JSX。 */
const LIST_POLICY_I18N: Record<string, { allowLabel: string; denyLabel: string; placeholder: string }> = {
  kafka: {
    allowLabel: "asset.kafkaPolicyAllowList",
    denyLabel: "asset.kafkaPolicyDenyList",
    placeholder: "asset.kafkaPolicyPlaceholder",
  },
  oss: {
    allowLabel: "asset.ossPolicyAllowList",
    denyLabel: "asset.ossPolicyDenyList",
    placeholder: "asset.ossPolicyPlaceholder",
  },
};
const DEFAULT_LIST_POLICY_I18N = {
  allowLabel: "asset.cmdPolicyAllowList",
  denyLabel: "asset.cmdPolicyDenyList",
  placeholder: "asset.cmdPolicyPlaceholder",
};

function listPolicyI18n(policyType: string) {
  return LIST_POLICY_I18N[policyType] || DEFAULT_LIST_POLICY_I18N;
}

interface EditState {
  id: string;
  name: string;
  description: string;
  policyType: string;
  policy: Record<string, string[]>;
  readonly?: boolean;
}

/** 获取内置权限组的 i18n 短 ID（去掉 builtin: 前缀） */
function builtinShortId(id: string): string {
  return id.replace("builtin:", "");
}

function parsePolicyJSON(json: string, policyType: string): Record<string, string[]> {
  try {
    const p = JSON.parse(json);
    if (policyType === "query") {
      return {
        allow_types: p.allow_types || [],
        deny_types: p.deny_types || [],
        deny_flags: p.deny_flags || [],
      };
    }
    return {
      allow_list: p.allow_list || [],
      deny_list: p.deny_list || [],
    };
  } catch {
    return policyType === "query"
      ? { allow_types: [], deny_types: [], deny_flags: [] }
      : { allow_list: [], deny_list: [] };
  }
}

function serializePolicy(policy: Record<string, string[]>): string {
  const cleaned: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(policy)) {
    if (v.length > 0) cleaned[k] = v;
  }
  return JSON.stringify(cleaned);
}

export function PolicyGroupManager({ open, onOpenChange, onGroupsChanged, initialTab }: PolicyGroupManagerProps) {
  const { t } = useTranslation();
  const initialActiveTab = resolveInitialTab(initialTab);
  const [activeTabState, setActiveTabState] = useState({ initialTab: initialActiveTab, activeTab: initialActiveTab });
  const activeTab =
    open && activeTabState.initialTab === initialActiveTab ? activeTabState.activeTab : initialActiveTab;
  const [groups, setGroups] = useState<policy_group_entity.PolicyGroupItem[]>([]);
  // Result of the latest list request, keyed by tab: a tab without a result yet is loading.
  const [groupsResult, setGroupsResult] = useState<{ tab: string; error: string | null } | null>(null);
  const groupsStatus: AsyncStatus =
    groupsResult?.tab !== activeTab ? "loading" : groupsResult.error ? "error" : "ready";
  const [tabs, setTabs] = useState(builtinTabs);
  const [editState, setEditState] = useState<EditState | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
  const changedRef = useRef(false);

  const displayName = useCallback(
    (g: policy_group_entity.PolicyGroupItem) => {
      if (g.extensionName) return t(g.name, { ns: `ext-${g.extensionName}` });
      return g.builtin ? t(`asset.policyGroup.builtin.${builtinShortId(g.id)}.name`) : g.name;
    },
    [t]
  );

  const displayDesc = useCallback(
    (g: policy_group_entity.PolicyGroupItem) => {
      if (g.extensionName) return t(g.description, { ns: `ext-${g.extensionName}` });
      return g.builtin ? t(`asset.policyGroup.builtin.${builtinShortId(g.id)}.desc`) : g.description;
    },
    [t]
  );

  // 发现扩展策略类型并动态添加 tab
  const discoverTabs = useCallback(async () => {
    try {
      const allGroups = await ListPolicyGroups("");
      const extTypes = new Map<string, string>();
      for (const g of allGroups || []) {
        if (g.extensionName && !builtinTabKeys.has(g.policyType) && !extTypes.has(g.policyType)) {
          extTypes.set(g.policyType, g.policyType.toUpperCase());
          await loadExtensionLocales(g.extensionName);
        }
      }
      if (extTypes.size > 0) {
        setTabs([...builtinTabs, ...Array.from(extTypes, ([key, label]) => ({ key, label }))]);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void discoverTabs();
    });
    return () => {
      cancelled = true;
    };
  }, [open, discoverTabs]);

  // 只采用最新一次请求的结果：切页签后上一个页签的回包晚到时丢弃，不盖掉当前页签的列表。
  const latestFetchRef = useRef(0);
  const fetchGroups = useCallback(async () => {
    const request = ++latestFetchRef.current;
    try {
      const items = await ListPolicyGroups(activeTab);
      // 先加载扩展 i18n，再 setGroups 触发渲染
      const extNames = new Set((items || []).filter((g) => g.extensionName).map((g) => g.extensionName!));
      for (const name of extNames) {
        await loadExtensionLocales(name);
      }
      if (request !== latestFetchRef.current) return;
      setGroups(items || []);
      setGroupsResult({ tab: activeTab, error: null });
    } catch (e) {
      if (request !== latestFetchRef.current) return;
      setGroups([]);
      setGroupsResult({ tab: activeTab, error: errorMessage(e) });
    }
  }, [activeTab]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchGroups();
    });
    return () => {
      cancelled = true;
    };
  }, [open, fetchGroups]);

  useEffect(() => {
    if (!open) return;
    return onBackupRestored(() => {
      void discoverTabs();
      void fetchGroups();
    });
  }, [open, discoverTabs, fetchGroups]);

  const notifyChanged = () => {
    changedRef.current = true;
    requestAutoBackupCheck();
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen && changedRef.current) {
      changedRef.current = false;
      onGroupsChanged?.();
    }
    onOpenChange(newOpen);
  };

  const handleCopy = async (id: string) => {
    try {
      await CopyPolicyGroup(id, "");
      notifySuccess(t("asset.policyGroup.copySuccess"));
      notifyChanged();
      await fetchGroups();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await DeletePolicyGroup(id);
      notifySuccess(t("asset.policyGroup.deleteSuccess"));
      if (editState?.id === id) setEditState(null);
      notifyChanged();
      await fetchGroups();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const handleCreate = () => {
    setEditState({
      id: "",
      name: "",
      description: "",
      policyType: activeTab,
      policy:
        activeTab === "query" ? { allow_types: [], deny_types: [], deny_flags: [] } : { allow_list: [], deny_list: [] },
    });
  };

  const handleEdit = (g: policy_group_entity.PolicyGroupItem) => {
    setEditState({
      id: g.id,
      name: g.name,
      description: g.description,
      policyType: g.policyType,
      policy: parsePolicyJSON(g.policy, g.policyType),
    });
  };

  const handleViewBuiltin = (g: policy_group_entity.PolicyGroupItem) => {
    if (editState?.id === g.id && editState?.readonly) {
      setEditState(null);
      return;
    }
    setEditState({
      id: g.id,
      name: displayName(g),
      description: displayDesc(g),
      policyType: g.policyType,
      policy: parsePolicyJSON(g.policy, g.policyType),
      readonly: true,
    });
  };

  const handleSave = async () => {
    if (!editState || !editState.name.trim()) {
      toast.error(t("asset.policyGroup.nameRequired"));
      return;
    }

    try {
      const policyJSON = serializePolicy(editState.policy);
      if (editState.id === "") {
        await CreatePolicyGroup(
          new policy_group_entity.PolicyGroup({
            name: editState.name,
            description: editState.description,
            policyType: editState.policyType,
            policy: policyJSON,
          })
        );
        notifySuccess(t("asset.policyGroup.saveSuccess"));
      } else {
        await UpdatePolicyGroup(
          new policy_group_entity.PolicyGroup({
            id: parseInt(editState.id),
            name: editState.name,
            description: editState.description,
            policyType: editState.policyType,
            policy: policyJSON,
          })
        );
        notifySuccess(t("asset.policyGroup.saveSuccess"));
      }
      setEditState(null);
      notifyChanged();
      await fetchGroups();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const updatePolicyField = (field: string, value: string[]) => {
    if (!editState) return;
    setEditState({
      ...editState,
      policy: { ...editState.policy, [field]: value },
    });
  };

  const builtinGroups = groups.filter((g) => g.builtin && !g.extensionName);
  const extensionGroups = groups.filter((g) => !!g.extensionName);
  const customGroups = groups.filter((g) => !g.builtin && !g.extensionName);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[80vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle>{t("asset.policyGroup.manage")}</DialogTitle>
        </DialogHeader>

        {/* Tabs */}
        <div className="flex gap-1 border-b">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              className={`px-3 py-1.5 text-xs font-medium border-b-2 transition-colors ${
                activeTab === tab.key
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => {
                setActiveTabState({ initialTab: initialActiveTab, activeTab: tab.key });
                setEditState(null);
              }}
            >
              {tab.labelKey ? t(tab.labelKey) : tab.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto space-y-4 py-2">
          {groupsStatus !== "ready" && (
            <AsyncState
              status={groupsStatus}
              error={groupsResult?.error}
              onRetry={() => {
                setGroupsResult(null);
                void fetchGroups();
              }}
            />
          )}

          {/* Built-in groups */}
          {builtinGroups.length > 0 && (
            <div>
              <div className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider mb-2">
                {t("asset.policyGroup.builtinSection")}
              </div>
              <div className="space-y-1">
                {builtinGroups.map((g) => (
                  <div
                    key={g.id}
                    className={`flex items-center gap-2 rounded-md border px-3 py-2 cursor-pointer hover:bg-accent/50 ${
                      editState?.id === g.id && editState?.readonly ? "border-primary bg-accent/50" : ""
                    }`}
                    onClick={() => handleViewBuiltin(g)}
                  >
                    {editState?.id === g.id && editState?.readonly ? (
                      <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                    )}
                    <Lock className="h-3 w-3 text-muted-foreground shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium truncate">{displayName(g)}</div>
                      {displayDesc(g) && (
                        <div className="text-[11px] text-muted-foreground truncate">{displayDesc(g)}</div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-[11px] gap-1"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopy(g.id);
                      }}
                    >
                      <Copy className="h-3 w-3" />
                      {t("asset.policyGroup.copy")}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Extension groups */}
          {extensionGroups.length > 0 && (
            <div>
              <div className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider mb-2">
                {t("asset.policyGroup.extensionSection")}
              </div>
              <div className="space-y-1">
                {extensionGroups.map((g) => (
                  <div
                    key={g.id}
                    className={`flex items-center gap-2 rounded-md border px-3 py-2 cursor-pointer hover:bg-accent/50 ${
                      editState?.id === g.id && editState?.readonly ? "border-primary bg-accent/50" : ""
                    }`}
                    onClick={() => handleViewBuiltin(g)}
                  >
                    {editState?.id === g.id && editState?.readonly ? (
                      <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                    )}
                    <Puzzle className="h-3 w-3 text-muted-foreground shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium truncate">{displayName(g)}</div>
                      {displayDesc(g) && (
                        <div className="text-[11px] text-muted-foreground truncate">{displayDesc(g)}</div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-[11px] gap-1"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopy(g.id);
                      }}
                    >
                      <Copy className="h-3 w-3" />
                      {t("asset.policyGroup.copy")}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Custom groups */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <div className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
                {t("asset.policyGroup.customSection")}
              </div>
              <Button variant="outline" size="sm" className="h-6 px-2 text-[11px] gap-1" onClick={handleCreate}>
                <Plus className="h-3 w-3" />
                {t("asset.policyGroup.create")}
              </Button>
            </div>
            {groupsStatus === "ready" && customGroups.length === 0 && !editState && (
              <div className="text-center text-xs text-muted-foreground py-4">{t("asset.policyGroup.empty")}</div>
            )}
            <div className="space-y-1">
              {customGroups.map((g) => (
                <div
                  key={g.id}
                  className={`flex items-center gap-2 rounded-md border px-3 py-2 cursor-pointer hover:bg-accent/50 ${
                    editState?.id === g.id ? "border-primary bg-accent/50" : ""
                  }`}
                  onClick={() => handleEdit(g)}
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium truncate">{g.name}</div>
                    {g.description && <div className="text-[11px] text-muted-foreground truncate">{g.description}</div>}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 w-6 p-0 text-muted-foreground hover:text-destructive"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteConfirm({ id: g.id, name: g.name });
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              ))}
            </div>
          </div>

          {/* Edit/View panel */}
          {editState && (
            <>
              <Separator />
              <div className="space-y-3">
                {!editState.readonly && (
                  <div className="flex items-center gap-2">
                    <Input
                      className="h-7 text-xs flex-1"
                      placeholder={t("asset.policyGroup.namePlaceholder")}
                      value={editState.name}
                      onChange={(e) => setEditState({ ...editState, name: e.target.value })}
                    />
                    <Button size="sm" className="h-7 px-3 text-xs gap-1" onClick={handleSave}>
                      <Save className="h-3 w-3" />
                      {t("asset.policyGroup.save")}
                    </Button>
                  </div>
                )}

                {!editState.readonly && (
                  <Input
                    className="h-7 text-xs"
                    placeholder={t("asset.policyGroup.descPlaceholder")}
                    value={editState.description}
                    onChange={(e) => setEditState({ ...editState, description: e.target.value })}
                  />
                )}

                {editState.policyType === "query" ? (
                  <div className="grid grid-cols-2 gap-3">
                    <PolicyTagEditor
                      label={t("asset.queryPolicyAllowTypes")}
                      items={editState.policy.allow_types || []}
                      onAdd={
                        editState.readonly
                          ? undefined
                          : (vals: string[]) =>
                              updatePolicyField("allow_types", [...(editState.policy.allow_types || []), ...vals])
                      }
                      onRemove={
                        editState.readonly
                          ? undefined
                          : (i) =>
                              updatePolicyField(
                                "allow_types",
                                (editState.policy.allow_types || []).filter((_, idx) => idx !== i)
                              )
                      }
                      placeholder={t("asset.queryPolicyPlaceholder")}
                      variant="allow"
                    />
                    <div className="space-y-3">
                      <PolicyTagEditor
                        label={t("asset.queryPolicyDenyTypes")}
                        items={editState.policy.deny_types || []}
                        onAdd={
                          editState.readonly
                            ? undefined
                            : (vals: string[]) =>
                                updatePolicyField("deny_types", [...(editState.policy.deny_types || []), ...vals])
                        }
                        onRemove={
                          editState.readonly
                            ? undefined
                            : (i) =>
                                updatePolicyField(
                                  "deny_types",
                                  (editState.policy.deny_types || []).filter((_, idx) => idx !== i)
                                )
                        }
                        placeholder={t("asset.queryPolicyPlaceholder")}
                        variant="deny"
                      />
                      <PolicyTagEditor
                        label={t("asset.queryPolicyDenyFlags")}
                        items={editState.policy.deny_flags || []}
                        onAdd={
                          editState.readonly
                            ? undefined
                            : (vals: string[]) =>
                                updatePolicyField("deny_flags", [...(editState.policy.deny_flags || []), ...vals])
                        }
                        onRemove={
                          editState.readonly
                            ? undefined
                            : (i) =>
                                updatePolicyField(
                                  "deny_flags",
                                  (editState.policy.deny_flags || []).filter((_, idx) => idx !== i)
                                )
                        }
                        placeholder={t("asset.queryPolicyFlagPlaceholder")}
                        variant="warn"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    <PolicyTagEditor
                      label={t(listPolicyI18n(editState.policyType).allowLabel)}
                      items={editState.policy.allow_list || []}
                      onAdd={
                        editState.readonly
                          ? undefined
                          : (vals: string[]) =>
                              updatePolicyField("allow_list", [...(editState.policy.allow_list || []), ...vals])
                      }
                      onRemove={
                        editState.readonly
                          ? undefined
                          : (i) =>
                              updatePolicyField(
                                "allow_list",
                                (editState.policy.allow_list || []).filter((_, idx) => idx !== i)
                              )
                      }
                      placeholder={t(listPolicyI18n(editState.policyType).placeholder)}
                      variant="allow"
                    />
                    <PolicyTagEditor
                      label={t(listPolicyI18n(editState.policyType).denyLabel)}
                      items={editState.policy.deny_list || []}
                      onAdd={
                        editState.readonly
                          ? undefined
                          : (vals: string[]) =>
                              updatePolicyField("deny_list", [...(editState.policy.deny_list || []), ...vals])
                      }
                      onRemove={
                        editState.readonly
                          ? undefined
                          : (i) =>
                              updatePolicyField(
                                "deny_list",
                                (editState.policy.deny_list || []).filter((_, idx) => idx !== i)
                              )
                      }
                      placeholder={t(listPolicyI18n(editState.policyType).placeholder)}
                      variant="deny"
                    />
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Delete confirmation dialog */}
        <ConfirmDialog
          open={!!deleteConfirm}
          onOpenChange={(open) => {
            if (!open) setDeleteConfirm(null);
          }}
          title={t("asset.policyGroup.deleteConfirmTitle")}
          description={t("asset.policyGroup.deleteConfirm", { name: deleteConfirm?.name })}
          cancelText={t("action.cancel")}
          confirmText={t("action.delete")}
          onConfirm={() => {
            if (deleteConfirm) {
              handleDelete(deleteConfirm.id);
              setDeleteConfirm(null);
            }
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
