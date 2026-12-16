import i18n from "@/i18n";
import {
  builtInEditorID,
  getExternalEditSettings,
  openExternalEdit,
  type ExternalEditEditor,
  type ExternalEditSettings,
} from "@/lib/externalEditApi";
import { resolveExternalEditorTarget } from "@/stores/externalEditStore";
import { openRemoteFileEditorTab } from "@/stores/tabStore";

/** 从外部编辑设置中筛出可用的外部编辑器（排除内置编辑器）。 */
export function filterAvailableExternalEditors(settings: ExternalEditSettings | null): ExternalEditEditor[] {
  return (settings?.editors ?? []).filter((editor) => editor.available && editor.id !== builtInEditorID);
}

/** 用内置编辑器标签页打开远程 SSH 文件（复用已有同资产同路径标签页）。 */
export async function openRemoteBuiltInEditor(params: {
  assetId: number;
  sessionId: string;
  remotePath: string;
}): Promise<void> {
  const { assetId, sessionId, remotePath } = params;
  await openRemoteFileEditorTab({
    assetId,
    remotePath,
    createSession: async () => {
      const session = await openExternalEdit({
        assetId,
        sessionId,
        remotePath,
        editorId: builtInEditorID,
      });
      return { sessionId: session.id, assetName: session.assetName };
    },
  });
}

/**
 * 用外部编辑器打开远程 SSH 文件：
 * - 指定 editorId 时直接使用该编辑器；
 * - 未指定时读取设置并按与侧栏面板一致的规则解析默认外部编辑器。
 */
export async function openRemoteWithExternalEditor(params: {
  assetId: number;
  sessionId: string;
  remotePath: string;
  editorId?: string;
}): Promise<void> {
  const { assetId, sessionId, remotePath, editorId } = params;
  let resolvedEditorId = editorId;
  if (!resolvedEditorId) {
    const settings = await getExternalEditSettings();
    const target = resolveExternalEditorTarget(settings);
    if (!target) {
      throw new Error(i18n.t("externalEdit.builtIn.noExternalEditor"));
    }
    resolvedEditorId = target.editorId;
  }
  await openExternalEdit({
    assetId,
    sessionId,
    remotePath,
    editorId: resolvedEditorId,
  });
}
