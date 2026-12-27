import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, FolderOpen, Loader2, Lock, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@opskat/ui";
import { Field, Segmented } from "@/components/asset/fields";
import { SecretInput } from "@/components/SecretInput";
import { ConfigTabs } from "@/components/asset/ConfigTabs";
import { useConfigSection } from "@/components/asset/useConfigSection";
import { buildConfigGroups, type ConfigGroupSchema } from "@/components/asset/configFields";
import {
  GetSSHConnectionSettings,
  InspectAgentSource,
  ListAgentSources,
  ListCredentialsByType,
} from "../../../wailsjs/go/system/System";
import { ListLocalSSHKeys, SelectSSHKeyFile } from "../../../wailsjs/go/ssh/SSH";
import {
  credential_entity,
  ssh as ssh_models,
  ssh_agent_svc,
  system as system_models,
} from "../../../wailsjs/go/models";
import { useAssetCredential } from "./useAssetCredential";
import { resolveSaveCredential, resolveTestCredential } from "./credentialConfig";
import {
  buildSSHConfig,
  parseSSHConfig,
  parseSSHPasswordCredentialConfig,
  SSH_DEFAULTS,
  type SSHFormState,
} from "./SSHConfigSection.config";
import { proxyChainValidationKey, resolveSaveProxyChainSecrets } from "./proxyConfig";
import type { ConfigSectionProps } from "@/lib/assetTypes/formContract";
import { errorMessage } from "@/lib/errorMessage";
import { AsyncState } from "@/components/common/AsyncState";
import { useAsyncList, useAsyncValue, type ListLoad } from "@/hooks/useAsyncList";

interface AgentSourceSelectProps {
  sources: system_models.AgentSourceSummary[];
  load: ListLoad;
  sourceId: number;
  onSourceChange: (id: number) => void;
  testid: string;
}

/** 认证和转发共用同一份 SSH Agent 来源列表及选择控件。 */
function AgentSourceSelect({ sources, load, sourceId, onSourceChange, testid }: AgentSourceSelectProps) {
  const { t } = useTranslation();
  if (load.status !== "ready" || sources.length === 0) {
    return (
      <AsyncState
        status={load.status}
        error={load.error}
        onRetry={load.reload}
        className="items-start p-0 text-left"
        empty={<p className="text-xs">{t("asset.agentNoSources")}</p>}
      />
    );
  }

  return (
    <Select value={sourceId > 0 ? String(sourceId) : ""} onValueChange={(v) => onSourceChange(Number(v) || 0)}>
      <SelectTrigger className="w-full" data-testid={testid}>
        <SelectValue placeholder={t("asset.agentSourcePlaceholder")} />
      </SelectTrigger>
      <SelectContent>
        {sources.map((src) => (
          <SelectItem key={src.id} value={String(src.id)}>
            {src.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** agent-auth:未选来源 / 未选指纹 / 已存指纹当前缺失 → 禁止保存;绝不推断替代项。validate 与 agent 字段共用。 */
function sshAgentError(s: SSHFormState): string {
  if (s.authType !== "agent") return "";
  if (s.agentMissingFingerprint) return "asset.agentKeyUnavailable";
  if (s.agentSourceId <= 0) return "asset.agentSourceRequired";
  return s.agentKeyFingerprint ? "" : "asset.agentKeyRequired";
}

/** 开了 agent 转发就得选转发来源:validate 与转发来源字段共用。 */
function sshAgentForwardError(s: SSHFormState): string {
  return s.agentForwarding && s.agentForwardSourceId <= 0 ? "asset.agentForwardSourceRequired" : "";
}

export function SSHConfigSection({ editAsset, onValidityChange, ref }: ConfigSectionProps) {
  const { t } = useTranslation();
  // password-auth 凭据复用 db 族抽象;key-auth ssh_key 凭据 + 本地密钥由本 section 自持。
  const passwordCredentialConfig = useMemo(
    () => (editAsset ? parseSSHPasswordCredentialConfig(editAsset.Config) : undefined),
    [editAsset]
  );
  const cred = useAssetCredential(editAsset, passwordCredentialConfig);

  const { state, patch, settle } = useConfigSection<SSHFormState>({
    ref,
    editAsset,
    onValidityChange,
    init: (a) => (a ? parseSSHConfig(a.Config, a.sshTunnelId || 0) : { ...SSH_DEFAULTS }),
    validate: (s) => {
      const ok = !!s.host.trim();
      const proxyChainError = proxyChainValidationKey(s.proxyChainLayers);
      const agentError = sshAgentError(s);
      const agentForwardError = sshAgentForwardError(s);
      const canUse = ok && !proxyChainError && !agentError && !agentForwardError;
      return {
        canTest: canUse,
        canSave: canUse,
        saveDisabledReason: !ok
          ? "asset.formMissingHost"
          : proxyChainError
            ? proxyChainError
            : agentError || agentForwardError,
      };
    },
    build: async (s, ctx) => {
      // password-auth 凭据加密;passphrase / proxy 密码:明文优先加密,否则沿用既有密文。
      const passwordCred = await resolveSaveCredential(cred.value, ctx.encryptPassword);
      const passphrase = s.privateKeyPassphrase
        ? await ctx.encryptPassword(s.privateKeyPassphrase)
        : s.encryptedPrivateKeyPassphrase;
      const proxyPassword = s.proxyPassword ? await ctx.encryptPassword(s.proxyPassword) : s.encryptedProxyPassword;
      const proxyChainSecrets = await resolveSaveProxyChainSecrets(s.proxyChainLayers, ctx.encryptPassword);
      return {
        configJSON: buildSSHConfig(s, {
          passwordCred,
          keyCredentialId: s.credentialId,
          passphrase,
          proxyPassword,
          proxyChainSecrets,
          includeJumpHost: false, // save:隧道写 asset 顶层 sshTunnelId,不入 config.jump_host_id
        }),
        sshTunnelId: s.connectionType === "jumphost" && s.sshTunnelId > 0 ? s.sshTunnelId : 0,
      };
    },
    buildTest: async (s) => ({
      assetType: "ssh",
      // 测试:passphrase / proxy 用明文(passphrase 缺明文时沿用既有密文;proxy 仅明文),后端从 config.jump_host_id 读隧道。
      configJSON: buildSSHConfig(s, {
        passwordCred: resolveTestCredential(cred.value),
        keyCredentialId: s.credentialId,
        passphrase: s.privateKeyPassphrase || s.encryptedPrivateKeyPassphrase,
        proxyPassword: s.proxyPassword,
        proxyChainSecrets: Object.fromEntries(
          s.proxyChainLayers.map((layer) => [layer.id, { password: layer.password, token: layer.token }])
        ),
        includeJumpHost: true,
      }),
      password: cred.value.password,
    }),
    deps: [cred.value],
    dirtyExtra: [cred.value],
  });

  const { items: managedKeys, load: managedKeysLoad } = useAsyncList<credential_entity.Credential>(() =>
    ListCredentialsByType("ssh_key")
  );
  const {
    items: localKeys,
    setItems: setLocalKeys,
    load: localKeysLoad,
  } = useAsyncList<ssh_models.LocalSSHKeyInfo>(() => ListLocalSSHKeys());
  // SSH Agent 表单:来源列表 / 选中来源的身份摘要(有界,随来源变更重载并清除)。
  const { items: agentSources, load: agentSourcesLoad } = useAsyncList<system_models.AgentSourceSummary>(() =>
    ListAgentSources()
  );
  const [agentIdentities, setAgentIdentities] = useState<ssh_agent_svc.IdentitySummary[]>([]);
  // 当前 agentIdentities 所属来源 id;与选中来源不一致即视为加载中(来源变更时旧身份不展示)。
  const [agentIdentitySource, setAgentIdentitySource] = useState(0);
  const [agentInspectError, setAgentInspectError] = useState(false);
  // state 最新快照:身份加载 effect 读"本次加载开始时的已选指纹",避免把 agentKeyFingerprint 加进 deps。
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  // 新建时仅在读取成功后预填全局值。读取失败时留空，跟随全局设置。
  const { value: keepAliveSettings, load: keepAliveLoad } = useAsyncValue<system_models.SSHConnectionSettings | null>(
    () => GetSSHConnectionSettings(),
    null
  );
  const globalKeepAlive =
    keepAliveLoad.status === "ready" && keepAliveSettings && keepAliveSettings.keepAliveIntervalSeconds > 0
      ? keepAliveSettings.keepAliveIntervalSeconds
      : null;
  // 手动清空也算修改，避免迟到的响应重新填入全局值。
  const keepAliveTouchedRef = useRef(false);

  useEffect(() => {
    if (editAsset || globalKeepAlive === null || keepAliveTouchedRef.current) return;
    // 同步更新表单初始值，避免把自动回填算作用户修改。
    settle((prev) =>
      prev.keepAliveIntervalSeconds === 0 ? { ...prev, keepAliveIntervalSeconds: globalKeepAlive } : prev
    );
  }, [editAsset, globalKeepAlive, settle]);

  // 排除自身,不能把自己选作跳板机 / SSH 隧道。
  const jumpHostExcludeIds = editAsset?.ID ? [editAsset.ID] : undefined;

  // Agent 来源列表由 agentSourcesLoad 加载;新建表单绝不自动选择来源。

  // 选择来源后加载其身份;编辑态对已存指纹做可用性核对(缺失 → 单独只读展示 + 禁止保存)。
  // 加载中 = agentIdentitySource 与选中来源不一致(来源变更即隐藏旧身份),不在 effect 内同步 setState。
  useEffect(() => {
    if (state.authType !== "agent" || state.agentSourceId <= 0) return;
    const sourceId = state.agentSourceId;
    const fpToVerify = stateRef.current.agentKeyFingerprint;
    let cancelled = false;
    InspectAgentSource(sourceId)
      .then((res) => {
        if (cancelled) return;
        const identities = res?.identities || [];
        setAgentIdentities(identities);
        setAgentIdentitySource(sourceId);
        setAgentInspectError(false);
        if (fpToVerify && !identities.some((i) => i.fingerprint === fpToVerify)) {
          // 已存指纹当前不存在:单独只读展示、不入可选列表、不推断替代,保持禁止保存。
          patch({ agentKeyFingerprint: "", agentMissingFingerprint: fpToVerify });
        } else if (fpToVerify) {
          patch({ agentMissingFingerprint: "" });
        }
      })
      .catch(() => {
        if (cancelled) return;
        // 来源不可达:标记已尝试(结束加载态),保持已选值不变(不算"缺失")。
        setAgentIdentitySource(sourceId);
        setAgentInspectError(true);
      });
    return () => {
      cancelled = true;
    };
    // 身份加载仅依赖来源选择;已选指纹经 stateRef 读最新态(选择密钥不触发重载)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.authType, state.agentSourceId]);

  const groups: ConfigGroupSchema<SSHFormState>[] = [
    {
      key: "connection",
      label: "asset.tabConnection",
      fields: [
        {
          kind: "row",
          fields: [
            {
              kind: "text",
              key: "host",
              label: "asset.host",
              required: true,
              placeholder: "example.com",
              width: "flex-1",
              testid: "ssh-host-input",
            },
            {
              kind: "number",
              key: "port",
              label: "asset.port",
              width: "w-[110px] shrink-0",
              blankWhenZero: true,
              placeholder: "22",
              testid: "ssh-port-input",
            },
          ],
        },
        {
          kind: "row",
          fields: [
            { kind: "text", key: "username", label: "asset.username", width: "flex-1", testid: "ssh-username-input" },
            {
              kind: "segmented",
              key: "authType",
              label: "asset.authType",
              width: "w-[190px] shrink-0",
              options: [
                { value: "password", label: "asset.authPassword", testid: "ssh-auth-type-option-password" },
                { value: "key", label: "asset.authKey", testid: "ssh-auth-type-option-key" },
                { value: "agent", label: "asset.authAgentOption", testid: "ssh-auth-type-option-agent" },
              ],
            },
          ],
        },
        { kind: "password", placeholder: "asset.passwordPlaceholder", visibleWhen: (s) => s.authType === "password" },
        {
          kind: "custom",
          visibleWhen: (s) => s.authType === "key",
          render: () => (
            /* ↓↓↓ 逐字搬入:当前 SSHConfigSection.tsx 中 {state.authType === "key" && ( ... )} 内的整个
                   <div className="flex flex-col gap-4"> ... </div>,原样不改 ↓↓↓ */
            <div className="flex flex-col gap-4">
              <Field label={t("asset.keySource")}>
                <Segmented
                  value={state.keySource}
                  onChange={(v) => patch({ keySource: v as "managed" | "file" })}
                  aria-label={t("asset.keySource")}
                  options={[
                    { value: "managed", label: t("asset.keySourceManaged"), testid: "ssh-key-source-option-managed" },
                    { value: "file", label: t("asset.keySourceFile"), testid: "ssh-key-source-option-file" },
                  ]}
                />
              </Field>

              {state.keySource === "managed" && (
                <Field label={t("asset.selectKey")}>
                  {managedKeysLoad.status !== "ready" ? (
                    <AsyncState
                      status={managedKeysLoad.status}
                      error={managedKeysLoad.error}
                      onRetry={managedKeysLoad.reload}
                      className="items-start p-0 text-left"
                    />
                  ) : managedKeys.length > 0 ? (
                    <Select
                      value={String(state.credentialId)}
                      onValueChange={(v) => {
                        const id = Number(v);
                        if (id !== 0) {
                          const credKey = managedKeys.find((k) => k.id === id);
                          if (credKey && credKey.username) {
                            patch({ credentialId: id, username: credKey.username });
                            return;
                          }
                        }
                        patch({ credentialId: id });
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder={t("asset.selectKeyPlaceholder")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="0">{t("asset.selectKeyPlaceholder")}</SelectItem>
                        {managedKeys.map((k) => (
                          <SelectItem key={k.id} value={String(k.id)}>
                            {k.name}
                            {k.username ? ` (${k.username})` : ""} ({(k.keyType || "").toUpperCase()})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("asset.noManagedKeys")}</p>
                  )}
                </Field>
              )}

              {state.keySource === "file" && (
                <Field label={t("asset.discoveredKeys")}>
                  {localKeysLoad.status === "loading" ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t("asset.scanningKeys")}
                    </div>
                  ) : localKeysLoad.status === "error" ? (
                    <AsyncState
                      status="error"
                      error={localKeysLoad.error}
                      onRetry={localKeysLoad.reload}
                      className="items-start p-0 text-left"
                    />
                  ) : localKeys.length > 0 ? (
                    <div className="grid gap-1.5">
                      {localKeys.map((k) => {
                        const selected = state.selectedKeyPaths.includes(k.path);
                        return (
                          <label
                            key={k.path}
                            data-testid={`ssh-local-key-${k.path.split("/").pop() || "key"}`}
                            className="flex items-center gap-2 text-xs cursor-pointer hover:bg-accent rounded px-2 py-1.5"
                          >
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() => {
                                if (selected) {
                                  patch({ selectedKeyPaths: state.selectedKeyPaths.filter((p) => p !== k.path) });
                                } else {
                                  patch({ selectedKeyPaths: [...state.selectedKeyPaths, k.path] });
                                }
                              }}
                              className="rounded"
                            />
                            {k.isEncrypted && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Lock className="h-3 w-3 text-warning" />
                                </TooltipTrigger>
                                <TooltipContent>{t("asset.keyEncrypted")}</TooltipContent>
                              </Tooltip>
                            )}
                            <span className="font-medium truncate">{k.path.split("/").pop()}</span>
                            <span className="text-muted-foreground">({k.keyType})</span>
                            {k.fingerprint && (
                              <span className="text-muted-foreground truncate ml-auto" title={k.fingerprint}>
                                {k.fingerprint.substring(0, 20)}...
                              </span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("asset.noLocalKeys")}</p>
                  )}

                  {state.selectedKeyPaths
                    .filter((p) => !localKeys.some((k) => k.path === p))
                    .map((path) => (
                      <div key={path} className="flex items-center gap-2 text-xs px-2 py-1.5 bg-accent rounded">
                        <span className="truncate flex-1">{path}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-5 w-5 shrink-0"
                          onClick={() =>
                            patch({ selectedKeyPaths: state.selectedKeyPaths.filter((p2) => p2 !== path) })
                          }
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                    ))}

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full mt-1"
                    onClick={async () => {
                      try {
                        const info = await SelectSSHKeyFile();
                        if (info && !state.selectedKeyPaths.includes(info.path)) {
                          patch({ selectedKeyPaths: [...state.selectedKeyPaths, info.path] });
                          if (!localKeys.some((k) => k.path === info.path)) {
                            setLocalKeys([...localKeys, info]);
                          }
                        }
                      } catch (e) {
                        toast.error(errorMessage(e));
                      }
                    }}
                  >
                    <FolderOpen className="h-3.5 w-3.5 mr-1.5" />
                    {t("asset.browseKeyFile")}
                  </Button>

                  {/* Passphrase for local key file */}
                  {state.selectedKeyPaths.length > 0 && (
                    <Field label={t("sshKey.passphrase")} className="mt-1">
                      <SecretInput
                        value={state.privateKeyPassphrase}
                        onChange={(e) => patch({ privateKeyPassphrase: e.target.value })}
                        placeholder={t("sshKey.passphrasePlaceholder")}
                      />
                    </Field>
                  )}
                </Field>
              )}
            </div>
          ),
        },
        {
          kind: "custom",
          visibleWhen: (s) => s.authType === "agent",
          error: sshAgentError,
          // 缺来源画在来源下、缺密钥画在密钥下;已存密钥缺失由下方的醒目提示承担。
          render: (_s, _p, error) => (
            <div className="flex flex-col gap-4">
              <Field label={t("asset.agentSource")} error={state.agentSourceId <= 0 ? error : undefined}>
                <AgentSourceSelect
                  sources={agentSources}
                  load={agentSourcesLoad}
                  sourceId={state.agentSourceId}
                  onSourceChange={(id) => {
                    // 修改来源清除尚未保存的密钥选择;身份随新来源重新加载。
                    patch({ agentSourceId: id, agentKeyFingerprint: "", agentMissingFingerprint: "" });
                  }}
                  testid="ssh-agent-source-trigger"
                />
              </Field>

              {state.agentMissingFingerprint && (
                <div
                  data-testid="ssh-agent-key-unavailable"
                  className="rounded-md border border-destructive/40 bg-destructive/10 p-3 space-y-1"
                >
                  <div className="flex items-center gap-2 text-xs text-destructive">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("asset.agentKeyUnavailable")}</span>
                  </div>
                  <div className="font-mono text-xs break-all select-text text-foreground">
                    {state.agentMissingFingerprint}
                  </div>
                  <p className="text-[11px] leading-snug text-muted-foreground">{t("asset.agentKeyUnavailableHint")}</p>
                </div>
              )}

              <Field
                label={t("asset.agentSelectKey")}
                error={state.agentSourceId > 0 && !state.agentMissingFingerprint ? error : undefined}
              >
                {state.agentSourceId <= 0 ? (
                  <p className="text-xs text-muted-foreground">{t("asset.agentSelectSourceFirst")}</p>
                ) : state.agentSourceId > 0 && agentIdentitySource !== state.agentSourceId ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {t("asset.agentIdentityLoading")}
                  </div>
                ) : agentInspectError ? (
                  <p className="text-xs text-muted-foreground">{t("asset.agentIdentityLoadError")}</p>
                ) : agentIdentities.length > 0 ? (
                  <Select
                    value={state.agentKeyFingerprint}
                    onValueChange={(fp) => patch({ agentKeyFingerprint: fp, agentMissingFingerprint: "" })}
                  >
                    <SelectTrigger className="w-full" data-testid="ssh-agent-key-trigger">
                      <SelectValue placeholder={t("asset.agentSelectKeyPlaceholder")} />
                    </SelectTrigger>
                    <SelectContent>
                      {agentIdentities.map((idn) => (
                        <SelectItem key={idn.fingerprint} value={idn.fingerprint}>
                          <span className="flex w-full items-center gap-1.5 min-w-0">
                            <span className="font-mono text-xs truncate">{idn.fingerprint}</span>
                            <span className="text-muted-foreground shrink-0 text-xs">{idn.type}</span>
                            <span className="text-muted-foreground truncate text-xs">
                              {idn.comment || t("agentSource.noComment")}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <p className="text-xs text-muted-foreground">{t("asset.agentNoIdentity")}</p>
                )}
              </Field>
            </div>
          ),
        },
      ],
    },
    {
      key: "tunnel",
      label: "asset.tabTunnel",
      fields: [
        {
          kind: "tunnel",
          excludeIds: jumpHostExcludeIds,
        },
      ],
    },
    {
      key: "advanced",
      label: "asset.tabAdvanced",
      fields: [
        {
          kind: "textarea",
          key: "startupCommand",
          label: "asset.sshStartupCommand",
          rows: 4,
          mono: true,
          testid: "ssh-startup-command-input",
          placeholder: "asset.sshStartupCommandPlaceholder",
          hint: "asset.sshStartupCommandHint",
        },
        {
          kind: "custom",
          render: (s, patchState) => {
            const shownValue = s.keepAliveIntervalSeconds > 0 ? s.keepAliveIntervalSeconds : "";
            const placeholder =
              globalKeepAlive !== null
                ? t("asset.sshKeepAliveIntervalPlaceholder", { seconds: globalKeepAlive })
                : t("asset.sshKeepAliveIntervalFollowGlobal");
            return (
              <Field label={t("asset.sshKeepAliveInterval")}>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={5}
                    max={3600}
                    className="w-32 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    data-testid="ssh-keepalive-input"
                    value={shownValue}
                    placeholder={placeholder}
                    onChange={(e) => {
                      const v = e.target.value;
                      keepAliveTouchedRef.current = true;
                      patchState({ keepAliveIntervalSeconds: v === "" ? 0 : Math.trunc(Number(v)) || 0 });
                    }}
                    onBlur={() => {
                      // 离焦时把非零值钳到合法区间，保证存进 config 的值有效（0 除外）。
                      const n = s.keepAliveIntervalSeconds;
                      if (n > 0 && n < 5) patchState({ keepAliveIntervalSeconds: 5 });
                      else if (n > 3600) patchState({ keepAliveIntervalSeconds: 3600 });
                    }}
                  />
                  <span className="text-sm text-muted-foreground">{t("connection.secondsUnit")}</span>
                  {keepAliveLoad.status === "loading" && (
                    <span role="status" aria-label={t("asyncState.loading")} className="inline-flex items-center">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                    </span>
                  )}
                </div>
                {shownValue === "" && <p className="text-xs text-muted-foreground">{placeholder}</p>}
                {keepAliveLoad.status === "error" && (
                  <AsyncState
                    status="error"
                    error={keepAliveLoad.error}
                    onRetry={keepAliveLoad.reload}
                    className="items-start p-0 pt-1 text-left"
                  />
                )}
              </Field>
            );
          },
        },
        {
          kind: "custom",
          render: (s, patchState) => (
            <Field label={t("asset.sshShell")}>
              <Select
                value={s.shell}
                onValueChange={(v) => patchState({ shell: v === "powershell" ? "powershell" : "posix" })}
              >
                <SelectTrigger className="w-56" data-testid="ssh-shell-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="posix">{t("asset.sshShellPosix")}</SelectItem>
                  <SelectItem value="powershell">{t("asset.sshShellPowerShell")}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">{t("asset.sshShellHint")}</p>
            </Field>
          ),
        },
        {
          kind: "custom",
          render: (s, patchState) => (
            <Field label={t("asset.sshRestoreCwdOnReconnect")}>
              <Switch
                checked={s.restoreCwdOnReconnect}
                onCheckedChange={(v) => patchState({ restoreCwdOnReconnect: v })}
                data-testid="ssh-restore-cwd-switch"
              />
            </Field>
          ),
        },
        {
          kind: "custom",
          error: sshAgentForwardError,
          render: (s, patchState, error) => (
            <div className="flex flex-col gap-4">
              <Field label={t("asset.sshAgentForwarding")}>
                <Switch
                  checked={s.agentForwarding}
                  onCheckedChange={(v) =>
                    patchState({ agentForwarding: v, agentForwardSourceId: v ? s.agentForwardSourceId : 0 })
                  }
                  data-testid="ssh-agent-forward-switch"
                />
              </Field>
              {s.agentForwarding && (
                <Field label={t("asset.sshAgentForwardSource")} error={error}>
                  <AgentSourceSelect
                    sources={agentSources}
                    load={agentSourcesLoad}
                    sourceId={s.agentForwardSourceId}
                    onSourceChange={(id) => patchState({ agentForwardSourceId: id })}
                    testid="ssh-agent-forward-source-trigger"
                  />
                </Field>
              )}
            </div>
          ),
        },
      ],
    },
  ];

  return <ConfigTabs groups={buildConfigGroups(groups, { state, patch, ctx: { cred, editAsset } })} />;
}
