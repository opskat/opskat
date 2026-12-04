import { Server, type LucideIcon } from "lucide-react";
import { getAssetType } from "@/lib/assetTypes";

/** 导入来源 / 条目的资产类型图标：取资产类型注册表里的默认图标，未注册的类型用通用服务器图标。 */
export function getImportAssetIcon(assetType: string): LucideIcon {
  return (getAssetType(assetType)?.icon as LucideIcon | undefined) ?? Server;
}
