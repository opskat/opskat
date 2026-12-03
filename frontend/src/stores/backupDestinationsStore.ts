import { create } from "zustand";
import type { WebDAVAuthType, WebDAVFormValues } from "@/components/settings/WebDAVConfigDialog";
import type { WebDAVExportDefaults } from "@/components/settings/ExportDialog";
import type { LoadState } from "@/stores/autoBackupStore";
import { errorMessage } from "@/lib/errorMessage";
import {
  CancelGitHubAuth,
  ClearGitHubToken,
  ClearWebDAVConfig,
  ExportToGist,
  ExportToWebDAV,
  GetGitHubToken,
  GetGitHubUser,
  GetStoredGitHubUser,
  GetWebDAVConfig,
  ListBackupGists,
  ListWebDAVBackups,
  SaveGitHubToken,
  StartGitHubDeviceFlow,
  WaitGitHubDeviceAuth,
} from "../../wailsjs/go/system/System";
import { backup_svc } from "../../wailsjs/go/models";

const GITHUB_TOKEN_INVALID_MARKER = "[GITHUB_TOKEN_INVALID]";
const GITHUB_AUTH_CANCELED_MARKER = "[GITHUB_AUTH_CANCELED]";
const WEBDAV_AUTH_TYPES: ReadonlyArray<WebDAVAuthType> = ["none", "basic", "bearer"];

const emptyWebDAVForm: WebDAVFormValues = { url: "", authType: "basic", username: "", password: "", token: "" };

const emptyWebDAVExportDefaults: WebDAVExportDefaults = {
  configured: false,
  password: "",
  includeCredentials: false,
  includeForwards: true,
  includePolicyGroups: true,
  includeShortcuts: false,
  includeThemes: false,
};

const loading: LoadState = { status: "loading", error: null };
const ready: LoadState = { status: "ready", error: null };
const failed = (e: unknown): LoadState => ({ status: "error", error: errorMessage(e) });

interface BackupDestinationsState {
  // WebDAV
  webdavConfigLoad: LoadState;
  webdavConfigured: boolean;
  webdavForm: WebDAVFormValues;
  webdavExportDefaults: WebDAVExportDefaults;
  webdavDialogOpen: boolean;
  webdavBackups: backup_svc.WebDAVBackupInfo[];
  webdavBackupsLoad: LoadState;
  // GitHub Gist
  githubLoad: LoadState;
  githubToken: string;
  githubUser: string;
  githubSigningIn: boolean;
  /** 设备码授权进行中时的验证码信息；非空即显示授权对话框。 */
  deviceFlow: backup_svc.DeviceFlowInfo | null;
  gists: backup_svc.GistInfo[];
  gistsLoad: LoadState;

  loadWebDAVConfig: () => Promise<void>;
  refreshWebDAVBackups: () => Promise<void>;
  setWebDAVDialogOpen: (open: boolean) => void;
  clearWebDAV: () => Promise<void>;
  exportToWebDAV: (password: string, opts: backup_svc.ExportOptions) => Promise<void>;
  /**
   * 读取已保存的 GitHub 登录，再在后台向 GitHub 校验 token。
   * 校验明确判定 token 失效时清除登录并返回 tokenExpired；网络等临时失败保留登录
   * （Gist 列表会用同一个 token 请求，失败原因显示在那里）。
   */
  loadGitHub: () => Promise<{ tokenExpired: boolean }>;
  refreshGists: () => Promise<void>;
  /** 走设备码授权登录 GitHub，返回登录名；用户取消返回 null。 */
  signInGitHub: () => Promise<string | null>;
  cancelGitHubSignIn: () => Promise<void>;
  signOutGitHub: () => Promise<void>;
  exportToGist: (password: string, gistId: string, opts: backup_svc.ExportOptions) => Promise<void>;
}

/** 备份的存储位置（WebDAV、GitHub Gist）：连接配置、登录状态与各自的远端快照列表。 */
export const useBackupDestinationsStore = create<BackupDestinationsState>((set, get) => {
  function signedOut() {
    set({ githubToken: "", githubUser: "", gists: [], gistsLoad: loading });
  }

  return {
    webdavConfigLoad: loading,
    webdavConfigured: false,
    webdavForm: emptyWebDAVForm,
    webdavExportDefaults: emptyWebDAVExportDefaults,
    webdavDialogOpen: false,
    webdavBackups: [],
    webdavBackupsLoad: loading,
    githubLoad: loading,
    githubToken: "",
    githubUser: "",
    githubSigningIn: false,
    deviceFlow: null,
    gists: [],
    gistsLoad: loading,

    loadWebDAVConfig: async () => {
      set({ webdavConfigLoad: loading });
      let cfg;
      try {
        cfg = await GetWebDAVConfig();
      } catch (e: unknown) {
        set({ webdavConfigLoad: failed(e) });
        return;
      }
      const authType = WEBDAV_AUTH_TYPES.find((a) => a === cfg.authType) ?? "basic";
      set({
        webdavConfigLoad: ready,
        webdavConfigured: cfg.configured,
        webdavForm: {
          url: cfg.url,
          authType,
          username: cfg.username ?? "",
          password: cfg.password ?? "",
          token: cfg.token ?? "",
        },
        webdavExportDefaults: {
          configured: cfg.exportDefaultsConfigured,
          password: cfg.exportPassword ?? "",
          includeCredentials: cfg.exportIncludeCredentials,
          includeForwards: cfg.exportDefaultsConfigured ? cfg.exportIncludeForwards : true,
          includePolicyGroups: cfg.exportDefaultsConfigured ? cfg.exportIncludePolicyGroups : true,
          includeShortcuts: cfg.exportIncludeShortcuts,
          includeThemes: cfg.exportIncludeThemes,
        },
      });
      if (cfg.configured) await get().refreshWebDAVBackups();
    },

    refreshWebDAVBackups: async () => {
      if (!get().webdavConfigured) return;
      set({ webdavBackupsLoad: loading });
      try {
        const list = await ListWebDAVBackups();
        set({ webdavBackups: list ?? [], webdavBackupsLoad: ready });
      } catch (e: unknown) {
        set({ webdavBackups: [], webdavBackupsLoad: failed(e) });
      }
    },

    setWebDAVDialogOpen: (open) => set({ webdavDialogOpen: open }),

    clearWebDAV: async () => {
      await ClearWebDAVConfig();
      set({
        webdavConfigured: false,
        webdavForm: emptyWebDAVForm,
        webdavExportDefaults: emptyWebDAVExportDefaults,
        webdavBackups: [],
        webdavBackupsLoad: loading,
      });
    },

    exportToWebDAV: async (password, opts) => {
      await ExportToWebDAV(password, opts);
      set({
        webdavExportDefaults: {
          configured: true,
          password,
          includeCredentials: opts.include_credentials,
          includeForwards: opts.include_forwards,
          includePolicyGroups: opts.include_policy_groups,
          includeShortcuts: opts.include_shortcuts,
          includeThemes: opts.include_themes,
        },
      });
      await get().refreshWebDAVBackups();
    },

    loadGitHub: async () => {
      set({ githubLoad: loading });
      let token: string;
      let storedUser: string;
      try {
        token = await GetGitHubToken();
        storedUser = await GetStoredGitHubUser();
      } catch (e: unknown) {
        set({ githubLoad: failed(e) });
        return { tokenExpired: false };
      }
      set({ githubLoad: ready, githubToken: token, githubUser: token ? storedUser : "" });
      if (!token) return { tokenExpired: false };
      void get().refreshGists();

      let login: string;
      try {
        login = (await GetGitHubUser(token)).login;
      } catch (e: unknown) {
        if (!errorMessage(e).includes(GITHUB_TOKEN_INVALID_MARKER) || get().githubToken !== token) {
          return { tokenExpired: false };
        }
        signedOut();
        await ClearGitHubToken();
        return { tokenExpired: true };
      }
      // 校验期间已退出或换了账号：不再写回这次读到的登录名。
      if (get().githubToken !== token) return { tokenExpired: false };
      set({ githubUser: login });
      if (login !== storedUser) await SaveGitHubToken(token, login);
      return { tokenExpired: false };
    },

    refreshGists: async () => {
      const token = get().githubToken;
      if (!token) return;
      set({ gistsLoad: loading });
      try {
        const list = await ListBackupGists(token);
        if (get().githubToken === token) set({ gists: list ?? [], gistsLoad: ready });
      } catch (e: unknown) {
        if (get().githubToken === token) set({ gists: [], gistsLoad: failed(e) });
      }
    },

    signInGitHub: async () => {
      if (get().githubSigningIn) return null;
      set({ githubSigningIn: true });
      try {
        const info = await StartGitHubDeviceFlow();
        set({ deviceFlow: info });
        const token = await WaitGitHubDeviceAuth(info.deviceCode, info.interval);
        set({ deviceFlow: null, githubToken: token, githubLoad: ready });
        void get().refreshGists();
        const user = await GetGitHubUser(token);
        set({ githubUser: user.login });
        await SaveGitHubToken(token, user.login);
        return user.login;
      } catch (e: unknown) {
        if (errorMessage(e).includes(GITHUB_AUTH_CANCELED_MARKER)) return null;
        throw e;
      } finally {
        set({ deviceFlow: null, githubSigningIn: false });
      }
    },

    cancelGitHubSignIn: async () => {
      set({ deviceFlow: null });
      await CancelGitHubAuth();
    },

    signOutGitHub: async () => {
      await ClearGitHubToken();
      signedOut();
    },

    exportToGist: async (password, gistId, opts) => {
      await ExportToGist(password, get().githubToken, gistId, opts);
      await get().refreshGists();
    },
  };
});
