import type { TransferSource } from "@/stores/tabStore";
import { formatTransferSourceLabel, type TransferSideRuntime } from "@/stores/transferStore";
import { xfer_svc } from "../../../wailsjs/go/models";
import { parseOssTransferPath } from "./providers/ossProvider";
import type { PasteResolvedItem, TransferEntry } from "./providers";

export type CrossTransferDirection = "upload" | "download" | "relay";

export function getCrossTransferDirection(src: TransferSource, dst: TransferSource): CrossTransferDirection {
  if (src.kind === "local") return "upload";
  if (dst.kind === "local") return "download";
  return "relay";
}

export function formatSourceLocation(source: TransferSource, dir: string): string {
  const label = formatTransferSourceLabel(source);
  return `${label}:${dir || "/"}`;
}

/** 校验某一侧是否已就绪（非空、SSH 已连接且持有会话 ID）。 */
export function isSideConnectedForTransfer(source: TransferSource, runtime: TransferSideRuntime): boolean {
  if (source.kind === "empty") return false;
  if (source.kind === "ssh") {
    return runtime.connectionStatus === "connected" && Boolean(runtime.sessionId);
  }
  return true;
}

/** 从前端 OSS 路径 "/<bucket>/<key>" 拆出 bucket 与不含前导 "/" 的 key。 */
function splitOssPath(frontendPath: string): { bucket: string; key: string } {
  const trimmed = frontendPath.replace(/^\/+/, "");
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) return { bucket: trimmed, key: "" };
  return {
    bucket: trimmed.slice(0, slashIdx),
    key: trimmed.slice(slashIdx + 1),
  };
}

function buildBackendSource(source: TransferSource, sessionId: string | null, dirOrPath: string): xfer_svc.Source {
  if (source.kind === "local") {
    return xfer_svc.Source.createFrom({ kind: "local", sessionId: "", assetId: 0, bucket: "" });
  }
  if (source.kind === "ssh") {
    return xfer_svc.Source.createFrom({ kind: "ssh", sessionId: sessionId ?? "", assetId: 0, bucket: "" });
  }
  if (source.kind === "oss") {
    const { bucket } = parseOssTransferPath(dirOrPath);
    return xfer_svc.Source.createFrom({ kind: "oss", sessionId: "", assetId: source.assetId, bucket });
  }
  throw new Error("Transfer source is not selected");
}

function toBackendSrcPath(source: TransferSource, entry: TransferEntry): string {
  if (source.kind !== "oss") return entry.path;
  const { key } = splitOssPath(entry.path);
  const clean = key.replace(/^\/+/, "").replace(/\/+$/, "");
  // 后端 endpoint_oss.Expand 依据尾斜杠区分前缀（文件夹）与单个对象。
  return entry.isDir ? `${clean}/` : clean;
}

function toBackendDstPath(source: TransferSource, resolvedTargetPath: string): string {
  if (source.kind !== "oss") return resolvedTargetPath;
  const { key } = splitOssPath(resolvedTargetPath);
  return key.replace(/^\/+/, "").replace(/\/+$/, "");
}

export function buildStartTransferRequest(params: {
  srcSource: TransferSource;
  srcSessionId: string | null;
  srcDir: string;
  dstSource: TransferSource;
  dstSessionId: string | null;
  dstDir: string;
  accepted: PasteResolvedItem[];
  moveSource: boolean;
}): xfer_svc.StartTransferRequest {
  const { srcSource, srcSessionId, srcDir, dstSource, dstSessionId, dstDir, accepted, moveSource } = params;
  const srcBucketHint = accepted[0]?.source.path ?? srcDir;
  const dstBucketHint = accepted[0]?.targetPath ?? dstDir;

  return xfer_svc.StartTransferRequest.createFrom({
    src: buildBackendSource(srcSource, srcSessionId, srcBucketHint),
    dst: buildBackendSource(dstSource, dstSessionId, dstBucketHint),
    items: accepted.map(({ source, targetPath }) =>
      xfer_svc.TransferItem.createFrom({
        srcPath: toBackendSrcPath(srcSource, source),
        dstPath: toBackendDstPath(dstSource, targetPath),
      })
    ),
    moveSource,
  });
}

export function formatTransferDisplayName(entries: TransferEntry[]): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) return entries[0].name;
  return `${entries[0].name} (+${entries.length - 1})`;
}
