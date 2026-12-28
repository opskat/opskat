import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@opskat/ui";
import { Info } from "lucide-react";
import { GetSSHConnectionSettings, SetSSHConnectionSettings } from "../../../wailsjs/go/system/System";
import type { system } from "../../../wailsjs/go/models";
import { toast } from "sonner";
import { notifySuccess } from "@/lib/notify";
import { errorMessage } from "@/lib/errorMessage";
import { AsyncState } from "@/components/common/AsyncState";
import { useAsyncValue } from "@/hooks/useAsyncList";

// Keep in sync with internal/app/system/ssh_settings.go validation.
const KEEPALIVE_MIN = 5;
const KEEPALIVE_MAX = 3600;

// ConnectionSection is the global default for SSH idle keep-alive. It is the
// only network knob we expose (TCP_NODELAY / SO_KEEPALIVE / connect timeout stay
// at their built-in defaults). Individual assets override this in their form's
// Advanced tab. Rendered inside the Terminal settings tab.
export function ConnectionSection() {
  const { t } = useTranslation();
  const {
    value: settings,
    setValue: setSettings,
    load,
  } = useAsyncValue<system.SSHConnectionSettings | null>(() => GetSSHConnectionSettings(), null);
  const seconds = settings?.keepAliveIntervalSeconds ?? null;
  // Edited-but-not-yet-committed text, so the user can clear the input while
  // typing without it snapping back.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? (seconds !== null ? String(seconds) : "");

  const commit = async () => {
    if (seconds === null) return;
    const n = Number(text);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < KEEPALIVE_MIN || n > KEEPALIVE_MAX) {
      toast.error(t("connection.rangeError", { min: KEEPALIVE_MIN, max: KEEPALIVE_MAX }));
      setDraft(null);
      return;
    }
    if (n === seconds) {
      setDraft(null);
      return;
    }
    const next = { keepAliveIntervalSeconds: n };
    setSettings(next);
    setDraft(null);
    try {
      await SetSSHConnectionSettings(next);
      notifySuccess(t("connection.saved"));
    } catch (e: unknown) {
      setSettings(settings);
      toast.error(errorMessage(e));
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("connection.title")}</CardTitle>
        <CardDescription>{t("connection.desc")}</CardDescription>
      </CardHeader>
      <CardContent>
        <AsyncState status={load.status} error={load.error} onRetry={load.reload}>
          <div className="grid gap-2">
            <div className="flex items-center gap-1.5">
              <Label>{t("connection.keepAliveInterval")}</Label>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Info className="h-3.5 w-3.5 cursor-help text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent className="max-w-xs">{t("connection.keepAliveIntervalTooltip")}</TooltipContent>
              </Tooltip>
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={KEEPALIVE_MIN}
                max={KEEPALIVE_MAX}
                value={text}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                className="w-32"
              />
              <span className="text-sm text-muted-foreground">{t("connection.secondsUnit")}</span>
            </div>
          </div>
        </AsyncState>
      </CardContent>
    </Card>
  );
}
