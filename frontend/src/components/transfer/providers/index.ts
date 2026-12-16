import { localProvider } from "./localProvider";
import { sshProvider } from "./sshProvider";
import { ossProvider } from "./ossProvider";
import type { TransferSourceProvider } from "./types";

const PROVIDERS: Record<"local" | "ssh" | "oss", TransferSourceProvider> = {
  local: localProvider,
  ssh: sshProvider,
  oss: ossProvider,
};

export function getTransferProvider(kind: "local" | "ssh" | "oss"): TransferSourceProvider {
  return PROVIDERS[kind];
}

export type {
  DeleteItemResult,
  ListDirResult,
  PasteResolvedItem,
  SortDir,
  SortField,
  TargetStatResult,
  TransferCapabilities,
  TransferEntry,
  TransferProviderContext,
  TransferSide,
  TransferSourceProvider,
} from "./types";
export { sortTransferEntries } from "./types";
export { parseOssTransferPath, formatOssTransferPath } from "./ossProvider";
