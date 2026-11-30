/** 备份恢复成功后派发的跨页面刷新事件（CredentialManager / PortForwardPage / PolicyGroupManager 监听）。 */
export const BACKUP_RESTORED_EVENT = "opskat:backup-restored";

export function emitBackupRestored(): void {
  window.dispatchEvent(new CustomEvent(BACKUP_RESTORED_EVENT));
}

export function onBackupRestored(handler: () => void): () => void {
  window.addEventListener(BACKUP_RESTORED_EVENT, handler);
  return () => window.removeEventListener(BACKUP_RESTORED_EVENT, handler);
}
