import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@opskat/ui";
import i18n from "@/i18n";
import { notifySuccess } from "@/lib/notify";
import { useAIStore } from "@/stores/aiStore";
import type { ReviewInfo } from "@/lib/commandReview";
import { ReviewNotice } from "@/components/approval/ReviewNotice";
import { ExtensionConfigForm } from "@/components/asset/ExtensionConfigForm";
import { defaultValues, visibleFields, type ExtensionConfigSchema } from "@/extension/configSchema";
import type { ExtAuth } from "@/extension/types";
import {
  GetExtensionSettings,
  SaveExtensionSettings,
  TestCommandReviewer,
} from "../../../wailsjs/go/extension/Extension";

/** 宿主读回的设置表单：声明（已按扩展语言翻译）、非密钥的已存值、各密钥是否已设置。 */
interface SettingsFormData {
  configSchema: ExtensionConfigSchema;
  auth?: ExtAuth;
  values: Record<string, unknown>;
  secrets: Record<string, boolean>;
}

/**
 * 扩展设置表单（设置 › 扩展 › 详情）。字段渲染复用扩展资产类型的配置表单
 * （ExtensionConfigForm），校验由宿主按 configSchema 负责——表单侧不复制一份会漂移的规则：
 * 保存返回的逐字段错误显示在对应字段下，落不到字段上的另行提示，都不保存。
 * 密钥字段不回显：已设置的呈现为"已设置，留空则不修改"，留空保存即保留原值。
 * 扩展没有声明设置时什么也不渲染。
 *
 * reviewer：扩展提供命令审核器（manifest 的 contributes.commandReviewer）。多一个"保存并测试"：
 * 保存成功后用刚保存的设置让它审一条无害的命令，显示审核结果。
 */
export function ExtensionSettingsForm({ extName, reviewer = false }: { extName: string; reviewer?: boolean }) {
  const { t } = useTranslation();
  const [form, setForm] = useState<SettingsFormData | null>(null);
  const [value, setValue] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // 保存失败但落不到当前所见字段上的错误（如属于没选中的认证方式），列在表单顶部
  const [hiddenErrors, setHiddenErrors] = useState<{ field: string; title: string; message: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ReviewInfo | null>(null);
  const providers = useAIStore((s) => s.providers);

  const load = useCallback(async () => {
    try {
      const data = (await GetExtensionSettings(extName, i18n.language)) as SettingsFormData | null;
      setForm(data);
      // 与资产配置表单一致：没存过的字段以声明的默认值起步。
      setValue(data ? { ...defaultValues(data.configSchema), ...data.values } : {});
    } catch (e) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }, [extName]);

  useEffect(() => {
    // 加载体的 setState 都在 await 之后，经 async 边界调用避免 effect 内同步 setState
    void (async () => {
      await load();
    })();
  }, [load]);

  if (!form) return null;

  /** 保存设置；保存成功返回 true。 */
  const save = async (): Promise<boolean> => {
    const errors = (await SaveExtensionSettings(extName, JSON.stringify(value))) ?? [];
    if (errors.length > 0) {
      const shown = new Set(visibleFields(form.configSchema, form.auth, value).map(([key]) => key));
      const placed: Record<string, string> = {};
      const unplaced: { field: string; title: string; message: string }[] = [];
      for (const e of errors) {
        const message = t(`extension.settings.error.${e.code}`);
        if (shown.has(e.field)) placed[e.field] = message;
        else
          unplaced.push({ field: e.field, title: form.configSchema.properties?.[e.field]?.title ?? e.field, message });
      }
      setFieldErrors(placed);
      setHiddenErrors(unplaced);
      toast.error(t("extension.settings.invalid"));
      return false;
    }
    setFieldErrors({});
    setHiddenErrors([]);
    notifySuccess(t("extension.settings.saved"));
    await load();
    return true;
  };

  const run = async (test: boolean) => {
    setSaving(true);
    setTestResult(null);
    try {
      if ((await save()) && test) {
        setTestResult((await TestCommandReviewer(extName)) as ReviewInfo);
      }
    } catch (e) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="extension-settings" className="space-y-3">
      <h4 className="text-sm font-medium">{t("extension.settings.title")}</h4>
      {hiddenErrors.length > 0 && (
        <div
          role="alert"
          data-testid="extension-settings-hidden-errors"
          className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive"
        >
          <p className="font-medium">{t("extension.settings.hiddenErrors")}</p>
          <ul className="mt-1 list-disc pl-4">
            {hiddenErrors.map((e) => (
              <li key={e.field}>
                {e.title}: {e.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-col gap-3">
        <ExtensionConfigForm
          configSchema={form.configSchema}
          auth={form.auth}
          value={value}
          onChange={(next) => {
            // 改动过的字段清掉它的错误提示
            setFieldErrors((errs) =>
              Object.fromEntries(Object.entries(errs).filter(([key]) => next[key] === value[key]))
            );
            setValue(next);
          }}
          withheldSecrets={form.secrets}
          fieldErrors={fieldErrors}
          modelProviders={providers}
        />
      </div>
      {testResult && (
        <div data-testid="extension-settings-test-result">
          <ReviewNotice review={testResult} />
        </div>
      )}
      <div className="flex justify-end gap-2">
        {reviewer && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => run(true)}
            disabled={saving}
            data-testid="extension-settings-save-and-test"
          >
            {t("extension.settings.saveAndTest")}
          </Button>
        )}
        <Button size="sm" onClick={() => run(false)} disabled={saving} data-testid="extension-settings-save">
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t("action.save")}
        </Button>
      </div>
    </div>
  );
}
