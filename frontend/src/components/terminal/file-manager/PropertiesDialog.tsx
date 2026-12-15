import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { File, Folder, Info } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@opskat/ui";
import { SFTPProperties } from "../../../../wailsjs/go/ssh/SSH";
import { formatBytes, formatDate } from "./utils";
import { type FilePropertiesData, type PermissionFileTarget } from "./PermissionDialog";
import { errorMessage } from "@/lib/errorMessage";

interface PropertiesDialogProps {
  sessionId?: string;
  target: PermissionFileTarget | null;
  onClose: () => void;
  /** 可选自定义数据源：缺省时走 SFTP 绑定以兼容侧栏面板。 */
  loadProperties?: (path: string) => Promise<FilePropertiesData>;
}

function PropertiesBody({
  sessionId = "",
  target,
  loadProperties,
}: {
  sessionId?: string;
  target: PermissionFileTarget;
  loadProperties?: (path: string) => Promise<FilePropertiesData>;
}) {
  const { t } = useTranslation();
  const [props, setProps] = useState<FilePropertiesData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loader = loadProperties ? loadProperties(target.path) : SFTPProperties(sessionId, target.path);
    loader
      .then((next) => {
        if (!cancelled) setProps(next);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, target.path, loadProperties]);

  const row = (label: string, value?: string | number | null) => (
    <div className="grid grid-cols-[7rem_1fr] gap-2 py-1 text-sm">
      <div className="text-muted-foreground">{label}</div>
      <div className="select-text break-all font-mono text-xs">{value ?? "-"}</div>
    </div>
  );

  const approx = (truncated: boolean | undefined) => (truncated ? ` ${t("sftp.properties.approximate")}` : "");

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 rounded-md bg-muted/40 p-2">
        {target.entry.isDir ? <Folder className="h-4 w-4 text-primary" /> : <File className="h-4 w-4" />}
        <div className="min-w-0 select-text truncate font-medium">{target.entry.name}</div>
      </div>
      {error && <div className="select-text rounded bg-destructive/10 p-2 text-xs text-destructive">{error}</div>}
      {!error && !props && (
        <div className="py-4 text-center text-sm text-muted-foreground">{t("sftp.properties.loading")}</div>
      )}
      {props && (
        <div className="rounded-md border p-3">
          {row(t("sftp.properties.path"), props.path)}
          {row(
            t("sftp.properties.type"),
            props.isDir ? t("sftp.properties.typeFolder") : t("sftp.properties.typeFile")
          )}
          {row(
            t("sftp.properties.size"),
            `${t("sftp.properties.sizeBytes", { display: formatBytes(props.size), bytes: props.size })}${approx(props.truncated)}`
          )}
          {props.isDir && row(t("sftp.properties.children"), `${props.childCount ?? 0}${approx(props.truncated)}`)}
          {props.mode !== undefined && row(t("sftp.properties.mode"), props.mode)}
          {props.uid !== undefined && row(t("sftp.properties.owner"), props.uid)}
          {props.gid !== undefined && row(t("sftp.properties.group"), props.gid)}
          {props.storageClass !== undefined && row(t("oss.detail.storageClass"), props.storageClass || "—")}
          {props.contentType !== undefined && row(t("oss.detail.type"), props.contentType || "—")}
          {props.etag !== undefined && row(t("oss.detail.etag"), props.etag || "—")}
          {row(t("sftp.properties.modified"), props.modTime > 0 ? formatDate(props.modTime) : "—")}
        </div>
      )}
    </div>
  );
}

export function PropertiesDialog({ sessionId, target, onClose, loadProperties }: PropertiesDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Info className="h-4 w-4" /> {t("sftp.properties.title")}
          </DialogTitle>
        </DialogHeader>
        {target && (
          <PropertiesBody key={target.path} sessionId={sessionId} target={target} loadProperties={loadProperties} />
        )}
      </DialogContent>
    </Dialog>
  );
}
