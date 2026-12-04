import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ClipboardSetText } from "../../wailsjs/runtime/runtime";
import { notifyCopied } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";

/**
 * 复制文本到系统剪贴板，并按实际结果提示：写入成功才 notifyCopied，失败 toast.error。
 * 走 Wails 原生剪贴板（与终端复制同源）；系统剪贴板写入出错时它 reject，resolve false 同样视为没写进去。
 * 返回是否写入成功。
 */
export function useCopyText(): (text: string) => Promise<boolean> {
  const { t } = useTranslation();
  return useCallback(
    async (text: string) => {
      try {
        if (await ClipboardSetText(text)) {
          notifyCopied(t("action.copied"));
          return true;
        }
        toast.error(t("action.copyFailed"));
      } catch (e: unknown) {
        toast.error(`${t("action.copyFailed")}: ${errorMessage(e)}`);
      }
      return false;
    },
    [t]
  );
}
