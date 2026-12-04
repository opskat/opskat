import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AlertTriangle, Cloud, Loader2, RefreshCw, Save } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  cn,
} from "@opskat/ui";
import { SecretInput } from "@/components/SecretInput";
import { Segmented, type SegmentedOption } from "@/components/asset/fields";
import { SaveWebDAVConfig, TestWebDAVConfig } from "../../../wailsjs/go/system/System";
import { system } from "../../../wailsjs/go/models";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

export type WebDAVAuthType = "none" | "basic" | "bearer";

export interface WebDAVFormValues {
  url: string;
  authType: WebDAVAuthType;
  username: string;
  password: string;
  token: string;
}

interface WebDAVConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: WebDAVFormValues;
  onSaved: () => Promise<void> | void;
}

export function WebDAVConfigDialog({ open, onOpenChange, initial, onSaved }: WebDAVConfigDialogProps) {
  const { t } = useTranslation();

  const [url, setUrl] = useState(initial.url);
  const [authType, setAuthType] = useState<WebDAVAuthType>(initial.authType);
  const [username, setUsername] = useState(initial.username);
  const [password, setPassword] = useState(initial.password);
  const [token, setToken] = useState(initial.token);
  const [urlError, setUrlError] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  // 连接测试通过但服务器不支持 MOVE：手动备份 / 恢复可用，自动备份不可用。地址一改就不再适用。
  const [moveUnsupported, setMoveUnsupported] = useState(false);

  const [prevSync, setPrevSync] = useState<{ open: boolean; initial: WebDAVFormValues }>({ open, initial });
  if (open !== prevSync.open || initial !== prevSync.initial) {
    setPrevSync({ open, initial });
    if (open) {
      setUrl(initial.url);
      setAuthType(initial.authType);
      setUsername(initial.username);
      setPassword(initial.password);
      setToken(initial.token);
      setUrlError(false);
      setMoveUnsupported(false);
    }
  }

  const authOptions: SegmentedOption<WebDAVAuthType>[] = useMemo(
    () => [
      { value: "none", label: t("backup.webdavAuthNone"), testid: "webdav-auth-none" },
      { value: "basic", label: t("backup.webdavAuthBasic"), testid: "webdav-auth-basic" },
      { value: "bearer", label: t("backup.webdavAuthBearer"), testid: "webdav-auth-bearer" },
    ],
    [t]
  );

  const busy = testing || saving;

  const buildInput = () =>
    new system.WebDAVSaveInput({
      url: url.trim(),
      authType,
      username: username.trim(),
      password,
      token: token.trim(),
    });

  const validateUrl = () => {
    if (!url.trim()) {
      setUrlError(true);
      return false;
    }
    setUrlError(false);
    return true;
  };

  const handleTest = async () => {
    if (!validateUrl() || busy) return;
    setTesting(true);
    try {
      const result = await TestWebDAVConfig(buildInput());
      setMoveUnsupported(!result.moveSupported);
      if (result.moveSupported) notifySuccess(t("backup.webdavTestSuccess"));
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!validateUrl() || busy) return;
    setSaving(true);
    try {
      await SaveWebDAVConfig(buildInput());
      notifySuccess(t("backup.webdavSaved"));
      await onSaved();
      onOpenChange(false);
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="sm"
        showCloseButton={!busy}
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (busy) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (busy) e.preventDefault();
        }}
        data-testid="webdav-config-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Cloud className="h-4 w-4" aria-hidden />
            {t("backup.dest.webdavConfigTitle")}
          </DialogTitle>
          <DialogDescription>{t("backup.dest.webdavConfigDesc")}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-3.5 py-1">
          <div className="grid gap-1.5">
            <Label htmlFor="webdav-url-input">{t("backup.webdavURL")}</Label>
            <Input
              id="webdav-url-input"
              value={url}
              disabled={busy}
              onChange={(e) => {
                setUrl(e.target.value);
                setUrlError(false);
                setMoveUnsupported(false);
              }}
              placeholder={t("backup.webdavURLPlaceholder")}
              aria-invalid={urlError || undefined}
              className={cn(urlError && "border-destructive")}
            />
            {urlError ? (
              <p className="text-xs text-destructive">{t("backup.webdavURLRequired")}</p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {t("backup.webdavDefaultDirectory", { dir: "opskat" })}
              </p>
            )}
          </div>

          <div className="grid gap-1.5">
            <Label>{t("backup.webdavAuthType")}</Label>
            <Segmented
              value={authType}
              onChange={(v) => {
                if (!busy) setAuthType(v);
              }}
              options={authOptions}
              aria-label={t("backup.webdavAuthType")}
            />
          </div>

          {authType === "basic" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="webdav-username-input">{t("backup.webdavUsername")}</Label>
                <Input
                  id="webdav-username-input"
                  value={username}
                  disabled={busy}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t("backup.webdavUsernamePlaceholder")}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="webdav-password-input">{t("backup.webdavPassword")}</Label>
                <SecretInput
                  id="webdav-password-input"
                  value={password}
                  disabled={busy}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
            </div>
          )}

          {authType === "bearer" && (
            <div className="grid gap-1.5">
              <Label htmlFor="webdav-token-input">{t("backup.webdavToken")}</Label>
              <SecretInput
                id="webdav-token-input"
                value={token}
                disabled={busy}
                onChange={(e) => setToken(e.target.value)}
              />
            </div>
          )}

          {moveUnsupported && (
            <div
              role="status"
              data-testid="webdav-move-unsupported"
              className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t("backup.webdavMoveUnsupported")}</span>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleTest()}
            disabled={busy}
            className="gap-1.5"
            data-testid="webdav-config-test"
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            )}
            {t("backup.webdavTest")}
          </Button>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => handleOpenChange(false)}>
              {t("action.cancel")}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => void handleSave()}
              className="gap-1.5"
              data-testid="webdav-config-save"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                <Save className="h-3.5 w-3.5" aria-hidden />
              )}
              {t("backup.webdavSave")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
