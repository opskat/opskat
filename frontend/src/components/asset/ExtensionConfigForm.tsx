import { Fragment, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from "@opskat/ui";
import { SecretInput } from "@/components/SecretInput";
import { FieldLabel } from "@/components/asset/fields";
import { getModelDisplayName, resolveProviderModels } from "@/components/ai/protocols";
import {
  modelRef,
  parseModelRef,
  visibleFields,
  type ModelProvider,
  type ExtensionConfigProperty,
  type ExtensionConfigSchema,
} from "@/extension/configSchema";
import type { ExtAuth } from "@/extension/types";
import { useSettingsUiStore } from "@/stores/settingsUiStore";
import { openSettingsTab } from "@/stores/tabStore";

interface ExtensionConfigFormProps {
  configSchema: ExtensionConfigSchema;
  /** 类型声明的认证方式：只呈现当前选中方式用到的字段。 */
  auth?: ExtAuth;
  value: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
  /**
   * 有已存值、但宿主没把明文交给表单的密码字段（按字段名取，值为真即已设置——资产表单给的是
   * 已存密文，扩展设置给的是"已设置"标记）：呈现为"已设置，留空则不修改"。
   */
  withheldSecrets?: Record<string, unknown>;
  /** 保存校验返回的逐字段错误（按字段名）：显示在对应字段下方。 */
  fieldErrors?: Record<string, string>;
  /**
   * format:"model" 字段可选的 AI 供应商（来自 AI store）。由调用方传入而不在这里读 store：
   * 只有声明了模型字段的设置表单需要它，资产配置表单不该因此依赖 AI store。
   */
  modelProviders?: ModelProvider[];
}

/**
 * format:"model" 字段：单个按供应商分组的下拉，列出已配置的全部模型（无"跟随默认"项）。
 * 已存值指向的供应商/模型被删除后，原值标红加"（已删除）"并提示重新选择；
 * 一个供应商都没配置时改为引导去 设置 › AI 添加。
 */
function ModelField({
  providers,
  value,
  onChange,
  placeholder,
  invalid,
}: {
  providers: ModelProvider[];
  value: string;
  onChange: (ref: string) => void;
  placeholder: string;
  invalid: boolean;
}) {
  const { t } = useTranslation();

  if (providers.length === 0) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-dashed px-3 py-2">
        <span className="text-xs text-muted-foreground">{t("extension.settings.noProvider")}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            openSettingsTab(t("nav.settings"), "ai");
            useSettingsUiStore.getState().openSettingsSection("ai", "ai-providers");
          }}
        >
          {t("extension.settings.addProvider")}
        </Button>
      </div>
    );
  }

  const groups = providers.map((p) => ({ provider: p, models: resolveProviderModels(p) }));
  const selected = groups
    .flatMap(({ provider, models }) => models.map((m) => ({ provider, model: m })))
    .find(({ provider, model }) => modelRef(provider.id, model.id) === value);
  const deleted = value !== "" && !selected;
  return (
    <>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-full" aria-invalid={invalid || deleted ? true : undefined}>
          <SelectValue placeholder={placeholder || t("extension.settings.modelPlaceholder")}>
            {deleted ? (
              <span className="truncate text-destructive">
                {t("extension.settings.modelDeleted", { model: parseModelRef(value)?.model ?? value })}
              </span>
            ) : selected ? (
              // 不同供应商可以有同名模型：收起时连同供应商一起显示。
              <span className="truncate">
                {getModelDisplayName(selected.model)}
                <span className="ml-1.5 text-muted-foreground">· {selected.provider.name}</span>
              </span>
            ) : undefined}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {groups.map(({ provider, models }, i) => (
            <Fragment key={provider.id}>
              {i > 0 && <SelectSeparator />}
              <SelectGroup>
                <SelectLabel>{provider.name}</SelectLabel>
                {models.map((m) => (
                  <SelectItem key={m.id} value={modelRef(provider.id, m.id)}>
                    {getModelDisplayName(m)}
                    {getModelDisplayName(m) !== m.id && (
                      <span className="ml-2 font-mono text-[11px] text-muted-foreground">{m.id}</span>
                    )}
                  </SelectItem>
                ))}
              </SelectGroup>
            </Fragment>
          ))}
        </SelectContent>
      </Select>
      {/* 保存被宿主拒绝时由字段错误说明，这里不再重复。 */}
      {deleted && !invalid && <p className="text-xs text-destructive">{t("extension.settings.modelReselect")}</p>}
    </>
  );
}

export function ExtensionConfigForm({
  configSchema,
  auth,
  value,
  onChange,
  withheldSecrets,
  fieldErrors,
  modelProviders = [],
}: ExtensionConfigFormProps) {
  const { t } = useTranslation();
  const required = useMemo(() => new Set(configSchema.required ?? []), [configSchema.required]);
  const fields = visibleFields(configSchema, auth, value);

  const updateField = useCallback(
    (key: string, fieldValue: unknown) => {
      onChange({ ...value, [key]: fieldValue });
    },
    [value, onChange]
  );

  // 字段的错误提示与 aria 标记；无错误时两者都为空。
  const errorProps = useCallback(
    (key: string) => ({
      "aria-invalid": fieldErrors?.[key] ? (true as const) : undefined,
    }),
    [fieldErrors]
  );
  const errorText = useCallback(
    (key: string) => (fieldErrors?.[key] ? <p className="text-xs text-destructive">{fieldErrors[key]}</p> : null),
    [fieldErrors]
  );

  const renderField = useCallback(
    (key: string, prop: ExtensionConfigProperty) => {
      // Config schema values are already translated by the backend
      const label = prop.title || key;
      const description = prop.description || "";
      const placeholder = prop.placeholder || "";
      const isRequired = required.has(key);

      // Enum → Select
      if (prop.enum && prop.enum.length > 0) {
        return (
          <div key={key} className="flex flex-col gap-[7px]">
            <FieldLabel required={isRequired}>{label}</FieldLabel>
            <Select value={String(value[key] ?? "")} onValueChange={(v) => updateField(key, v)}>
              <SelectTrigger className="w-full" {...errorProps(key)}>
                <SelectValue placeholder={placeholder} />
              </SelectTrigger>
              <SelectContent>
                {prop.enum.map((opt, i) => (
                  <SelectItem key={opt} value={opt}>
                    {prop.enumLabels?.[i] ?? opt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errorText(key)}
            {description && <p className="text-[11px] leading-snug text-muted-foreground/70">{description}</p>}
          </div>
        );
      }

      // Model → grouped dropdown of the configured AI models
      if (prop.format === "model") {
        return (
          <div key={key} className="flex flex-col gap-[7px]">
            <FieldLabel required={isRequired}>{label}</FieldLabel>
            <ModelField
              providers={modelProviders}
              value={String(value[key] ?? "")}
              onChange={(ref) => updateField(key, ref)}
              placeholder={placeholder}
              invalid={!!fieldErrors?.[key]}
            />
            {errorText(key)}
            {description && <p className="text-[11px] leading-snug text-muted-foreground/70">{description}</p>}
          </div>
        );
      }

      // Boolean → Switch
      if (prop.type === "boolean") {
        return (
          <div key={key} className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <FieldLabel>{label}</FieldLabel>
              {description && <span className="text-[11px] leading-snug text-muted-foreground/70">{description}</span>}
            </div>
            <Switch checked={!!value[key]} onCheckedChange={(v) => updateField(key, v)} />
          </div>
        );
      }

      // Numeric → number input that stores a number. The configSchema is the same
      // declaration the guest unmarshals into its Go struct, so storing "5" for an
      // `integer` property saves an asset every later tool call rejects with
      // `cannot unmarshal string into Go struct field ... of type int`.
      if (prop.type === "integer" || prop.type === "number") {
        return (
          <div key={key} className="flex flex-col gap-[7px]">
            <FieldLabel htmlFor={key} required={isRequired}>
              {label}
            </FieldLabel>
            <Input
              id={key}
              type="number"
              value={value[key] === undefined || value[key] === null ? "" : String(value[key])}
              // Empty means "not set", not 0: the property is dropped from the config
              // rather than saved as a value the user never chose.
              onChange={(e) => updateField(key, e.target.value === "" ? undefined : Number(e.target.value))}
              placeholder={placeholder}
              {...errorProps(key)}
            />
            {errorText(key)}
            {description && <p className="text-[11px] leading-snug text-muted-foreground/70">{description}</p>}
          </div>
        );
      }

      // Textarea (multi-line text; PEM, JSON blobs, etc.)
      if (prop.format === "textarea") {
        return (
          <div key={key} className="flex flex-col gap-[7px]">
            <FieldLabel htmlFor={key} required={isRequired}>
              {label}
            </FieldLabel>
            <Textarea
              id={key}
              value={String(value[key] ?? "")}
              onChange={(e) => updateField(key, e.target.value)}
              placeholder={placeholder}
              rows={6}
              className="font-mono text-xs"
              {...errorProps(key)}
            />
            {errorText(key)}
            {description && <p className="text-[11px] leading-snug text-muted-foreground/70">{description}</p>}
          </div>
        );
      }

      // String (password or normal)
      return (
        <div key={key} className="flex flex-col gap-[7px]">
          <FieldLabel htmlFor={key} required={isRequired}>
            {label}
          </FieldLabel>
          {prop.format === "password" ? (
            <SecretInput
              id={key}
              value={String(value[key] ?? "")}
              onChange={(e) => updateField(key, e.target.value)}
              placeholder={withheldSecrets?.[key] ? t("asset.passwordUnchanged") : placeholder || "••••••••"}
              {...errorProps(key)}
            />
          ) : (
            <Input
              id={key}
              value={String(value[key] ?? "")}
              onChange={(e) => updateField(key, e.target.value)}
              placeholder={placeholder}
              {...errorProps(key)}
            />
          )}
          {errorText(key)}
          {description && <p className="text-[11px] leading-snug text-muted-foreground/70">{description}</p>}
        </div>
      );
    },
    [value, required, updateField, withheldSecrets, t, errorProps, errorText, fieldErrors, modelProviders]
  );

  return <>{fields.map(([key, prop]) => renderField(key, prop))}</>;
}
