import { describe, expect, it } from "vitest";
import {
  effectiveSessionPermissionMode,
  followedPermissionMode,
  isSessionModeCapped,
  isValidSessionPermissionMode,
  normalizeSessionPermissionMode,
  resolveAssetExplicitPermissionMode,
  type EffectivePermissionMode,
  type SessionPermissionMode,
} from "@/lib/commandReview";

describe("commandReview session permission mode helpers", () => {
  describe("normalizeSessionPermissionMode & isValidSessionPermissionMode", () => {
    it.each<SessionPermissionMode>(["ask", "allowlist", "assisted"])(
      "accepts valid session mode %s unchanged",
      (mode) => {
        expect(isValidSessionPermissionMode(mode)).toBe(true);
        expect(normalizeSessionPermissionMode(mode)).toBe(mode);
      }
    );

    it.each([undefined, null, "", "default", "autopilot", "auto", "read_only", "unknown"])(
      "normalizes invalid or missing value %j to allowlist",
      (value) => {
        expect(isValidSessionPermissionMode(value)).toBe(false);
        expect(normalizeSessionPermissionMode(value)).toBe("allowlist");
      }
    );
  });

  describe("resolveAssetExplicitPermissionMode", () => {
    const groups = [
      { ID: 1, ParentID: 0, Name: "prod", permissionMode: "default" },
      { ID: 2, ParentID: 1, Name: "prod-web", permissionMode: "" },
      { ID: 3, ParentID: 0, Name: "dev", permissionMode: "" },
      { ID: 4, ParentID: 3, Name: "dev-sub", permissionMode: "" },
    ];

    it("returns null for null/undefined asset", () => {
      expect(resolveAssetExplicitPermissionMode(null, groups)).toBeNull();
      expect(resolveAssetExplicitPermissionMode(undefined, groups)).toBeNull();
    });

    it("prefers the asset's own explicit mode over any group mode", () => {
      expect(resolveAssetExplicitPermissionMode({ GroupID: 1, permissionMode: "assisted" }, groups)).toBe("assisted");
      expect(resolveAssetExplicitPermissionMode({ GroupID: 3, permissionMode: "autopilot" }, groups)).toBe("autopilot");
    });

    it("inherits explicit mode from ancestor groups when asset leaves mode unset", () => {
      expect(resolveAssetExplicitPermissionMode({ GroupID: 2, permissionMode: "" }, groups)).toBe("default");
    });

    it("returns null when neither asset nor any ancestor group configures a mode", () => {
      expect(resolveAssetExplicitPermissionMode({ GroupID: 4, permissionMode: "" }, groups)).toBeNull();
      expect(resolveAssetExplicitPermissionMode({ GroupID: 0, permissionMode: "" }, groups)).toBeNull();
    });

    it("terminates safely on cyclic groups without an explicit mode", () => {
      const cyclic = [
        { ID: 10, ParentID: 11, Name: "a", permissionMode: "" },
        { ID: 11, ParentID: 10, Name: "b", permissionMode: "" },
      ];
      expect(resolveAssetExplicitPermissionMode({ GroupID: 10, permissionMode: "" }, cyclic)).toBeNull();
    });
  });

  describe("followedPermissionMode", () => {
    it.each<[SessionPermissionMode, EffectivePermissionMode | null, SessionPermissionMode | "autopilot"]>([
      ["allowlist", null, "allowlist"],
      ["allowlist", "default", "allowlist"],
      ["allowlist", "assisted", "assisted"],
      ["allowlist", "autopilot", "autopilot"],
      ["assisted", null, "assisted"],
      ["assisted", "default", "allowlist"],
      ["ask", "default", "ask"],
      ["ask", "autopilot", "autopilot"],
    ])("default %s with asset mode %s runs as %s", (defaultMode, assetMode, expected) => {
      expect(followedPermissionMode(defaultMode, assetMode)).toBe(expected);
    });
  });

  describe("effectiveSessionPermissionMode", () => {
    it.each<[SessionPermissionMode, EffectivePermissionMode | null, SessionPermissionMode | "autopilot"]>([
      // No asset ceiling: session mode takes effect directly
      ["ask", null, "ask"],
      ["allowlist", null, "allowlist"],
      ["assisted", null, "assisted"],
      // Asset ceiling = default: ask stays ask, anything looser caps at allowlist
      ["ask", "default", "ask"],
      ["allowlist", "default", "allowlist"],
      ["assisted", "default", "allowlist"],
      // Asset ceiling = assisted: session modes stay as-is
      ["ask", "assisted", "ask"],
      ["allowlist", "assisted", "allowlist"],
      ["assisted", "assisted", "assisted"],
      // Asset ceiling = autopilot: assisted maps to autopilot; ask/allowlist stay stricter
      ["ask", "autopilot", "ask"],
      ["allowlist", "autopilot", "allowlist"],
      ["assisted", "autopilot", "autopilot"],
    ])("effectiveSessionPermissionMode(%s, %s) === %s", (sessionMode, ceiling, expected) => {
      expect(effectiveSessionPermissionMode(sessionMode, ceiling)).toBe(expected);
    });

    it("normalizes invalid session mode before applying ceiling", () => {
      expect(effectiveSessionPermissionMode("invalid" as SessionPermissionMode, null)).toBe("allowlist");
      expect(effectiveSessionPermissionMode("invalid" as SessionPermissionMode, "default")).toBe("allowlist");
    });
  });

  describe("isSessionModeCapped", () => {
    it.each<[SessionPermissionMode, EffectivePermissionMode | null, boolean]>([
      ["ask", null, false],
      ["allowlist", null, false],
      ["assisted", null, false],
      ["ask", "default", false],
      ["allowlist", "default", false],
      ["assisted", "default", true],
      ["ask", "assisted", false],
      ["allowlist", "assisted", false],
      ["assisted", "assisted", false],
      ["ask", "autopilot", false],
      ["allowlist", "autopilot", false],
      ["assisted", "autopilot", true],
    ])("isSessionModeCapped(%s, %s) === %s", (sessionMode, ceiling, expected) => {
      expect(isSessionModeCapped(sessionMode, ceiling)).toBe(expected);
    });
  });
});
