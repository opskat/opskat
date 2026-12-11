// frontend/src/extension/types.ts
//
// ExtManifest is the backend's merged view of one extension, delivered by
// ListInstalledExtensions — the security contract read from manifest.json plus the
// functional face the WASM module reported through describe(). The frontend never
// parses manifest.json itself: pkg/extmanifest.Parse is the only reader of that
// file, and the shape below is internal/extreg.Manifest, the typed view
// internal/service/extension_svc serialises.

export interface ExtManifest {
  name: string;
  version: string;
  icon: string;
  minAppVersion?: string;
  i18n: { displayName: string; description: string };
  backend?: { runtime: string; binary: string };
  permissions?: ExtPermissions;
  assetTypes?: ExtAssetType[];
  tools?: ExtToolDef[];
  policies?: ExtPolicies;
  frontend?: ExtFrontend;
}

/** The permission grants from manifest.json (the subset the frontend reads). */
export interface ExtPermissions {
  /** "read" hands the extension the plaintext of its assets' password fields. */
  credentials: string;
  /** true lets the extension call the AI models the user configured (never their keys). */
  ai?: boolean;
}

export interface ExtAssetType {
  type: string;
  i18n: { name: string };
  configSchema?: Record<string, unknown>;
  /** Host-owned connection settings the type supports; absent means none. */
  connection?: ExtConnection;
  /** Host-side credential injection the type declares; absent means none. */
  auth?: ExtAuth;
  /** The type registers a test-connection handler; the asset form shows "Test connection" only when true. */
  testConnection?: boolean;
}

/**
 * The credential injection an asset type declares in describe(), as far as a form
 * needs it: `selector` is the config field (a dropdown) that picks the auth method,
 * and each group lists the config fields its method uses — derived by the backend
 * from the group's bindings (internal/extreg AuthGroup.MarshalJSON).
 */
export interface ExtAuth {
  selector?: string;
  groups: { when?: string; fields: string[] }[];
}

/**
 * The host-owned connection settings an asset type declares in describe(). The host
 * renders and applies a declared item; the extension never reads it — the SSH tunnel
 * is the asset's own `sshTunnelId`, outside its config.
 */
export interface ExtConnection {
  sshTunnel?: boolean;
  proxyChain?: boolean;
  tls?: boolean;
}

export interface ExtToolDef {
  name: string;
  i18n: { description: string };
  parameters: Record<string, unknown>;
  /**
   * The fixed policy action this tool requests; declared at the tool's registration in
   * the guest. Absent for a tool that classifies each call from its arguments, and for
   * a page-only or host-only tool, which request none (a page cannot call a host-only tool).
   */
  policyAction?: string;
}

export interface ExtPolicies {
  type: string;
  /**
   * Derived by the backend from the tools' policy actions — not declared separately.
   * A rule is `<action>` or `<action>:<resource-glob>`; the action part is one of these.
   */
  actions: string[];
  groups: { id: string; i18n: { name: string; description: string }; policy: Record<string, unknown> }[];
  default: string[];
}

export interface ExtFrontend {
  entry: string;
  styles: string;
  /** `null` for an extension with no pages: Go marshals an empty slice as null. */
  pages: ExtPage[] | null;
}

export interface ExtPage {
  id: string;
  /** Always set: the host refuses a page without a slot (internal/extreg pagesPoint). */
  slot: string;
  i18n: { name: string };
  component: string;
}

export interface LoadedExtension {
  name: string;
  manifest: ExtManifest;
  components: Record<string, React.ComponentType<{ assetId?: number }>>;
}

export interface ExtEvent {
  eventType: string;
  data: unknown;
}

// `assetId` is how a call names the asset it runs against. Extension tools take no
// asset argument — the backend puts the asset in the call envelope — so a page that
// works on an asset passes the `assetId` prop it was rendered with. Leaving it out
// means "this call has no asset", which is what testing an unsaved configuration is.
//
// `options.signal` cancels a call in flight: the tool's ShouldStop turns true,
// host IO it is blocked in fails, a tool that does not stop on its own is cut
// off, and the returned promise rejects with the signal's reason (an AbortError
// unless the caller gave another).
//
// `options.onEvent` receives the events the tool emits while this call runs —
// this call's only, never another call's of the same extension.
export interface ExtCallOptions {
  signal?: AbortSignal;
  onEvent?: (e: ExtEvent) => void;
}

// The page API: calling a tool is the one entry point, canceling is its signal.
// A page may call any tool of its own extension, page-only or not, except a host-only one.
export interface ExtAPI {
  callTool(extName: string, tool: string, args: unknown, assetId?: number, options?: ExtCallOptions): Promise<unknown>;
}
