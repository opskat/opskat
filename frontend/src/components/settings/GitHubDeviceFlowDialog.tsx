import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@opskat/ui";
import { useBackupDestinationsStore } from "@/stores/backupDestinationsStore";
import { useCopyText } from "@/hooks/useCopyText";
import { errorMessage } from "@/lib/errorMessage";
import { BrowserOpenURL } from "../../../wailsjs/runtime/runtime";

/** GitHub 设备码授权对话框：登录进行中显示验证码，关闭即取消授权。 */
export function GitHubDeviceFlowDialog() {
  const { t } = useTranslation();
  const deviceFlow = useBackupDestinationsStore((s) => s.deviceFlow);
  const cancelSignIn = useBackupDestinationsStore((s) => s.cancelGitHubSignIn);
  const copyText = useCopyText();

  const cancel = () => {
    cancelSignIn().catch((e: unknown) => toast.error(errorMessage(e)));
  };

  return (
    <Dialog
      open={deviceFlow !== null}
      onOpenChange={(next) => {
        if (!next) cancel();
      }}
    >
      <DialogContent className="sm:max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t("backup.deviceFlow")}</DialogTitle>
          <DialogDescription>{t("backup.deviceFlowDesc")}</DialogDescription>
        </DialogHeader>
        {deviceFlow && (
          <div className="space-y-4">
            <div className="flex items-center justify-center gap-2">
              <code className="rounded bg-muted px-3 py-2 font-mono text-2xl font-bold tracking-widest">
                {deviceFlow.userCode}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("backup.deviceFlowCopyCode")}
                title={t("backup.deviceFlowCopyCode")}
                onClick={() => void copyText(deviceFlow.userCode)}
              >
                <Copy className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            <Button type="button" className="w-full gap-1" onClick={() => BrowserOpenURL(deviceFlow.verificationUri)}>
              <ExternalLink className="h-4 w-4" aria-hidden />
              {t("backup.deviceFlowOpen")}
            </Button>
            <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              {t("backup.deviceFlowWaiting")}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={cancel}>
            {t("action.cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
