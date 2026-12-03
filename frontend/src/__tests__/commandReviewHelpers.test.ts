import { describe, expect, it } from "vitest";
import {
  effectiveSessionPermissionMode,
  isSessionModeCapped,
  isValidSessionPermissionMode,
  normalizeSessionPermissionMode,
  resolveAssetExplicitPermissionMode,
  type EffectivePermissionMode,
  type SessionPermissionMode,
} from "@/lib/commandReview";

describe("commandReview session permission mode helpers", () => {
  describe("normalizeSessionPermissionMode & isValidSessionPermissionMode", () => {
    it.each<SessionPermissionMode>(["ask", "read_only", "assisted", "auto"])(
      "accepts valid session mode %s unchanged",
      (mode) => {
        expect(isValidSessionPermissionMode(mode)).toBe(true);
        expect(normalizeSessionPermissionMode(mode)).toBe(mode);
      }
    );

    it.each([undefined, null, "", "default", "autopilot", "READ_ONLY", "unknown"])(
      "normalizes invalid or missing value %j to read_only",
      (value) => {
        expect(isValidSessionPermissionMode(value)).toBe(false);
        expect(normalizeSessionPermissionMode(value)).toBe("read_only");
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

  describe("effectiveSessionPermissionMode", () => {
    it.each<[SessionPermissionMode, EffectivePermissionMode | null, SessionPermissionMode | "autopilot"]>([
      // No asset ceiling: session mode takes effect directly
      ["ask", null, "ask"],
      ["read_only", null, "read_only"],
      ["assisted", null, "assisted"],
      ["auto", null, "auto"],
      // Asset ceiling = default: ask stays ask, anything looser caps at read_only
      ["ask", "default", "ask"],
      ["read_only", "default", "read_only"],
      ["assisted", "default", "read_only"],
      ["auto", "default", "read_only"],
      // Asset ceiling = assisted: auto caps at assisted, stricter modes stay as-is
      ["ask", "assisted", "ask"],
      ["read_only", "assisted", "read_only"],
      ["assisted", "assisted", "assisted"],
      ["auto", "assisted", "assisted"],
      // Asset ceiling = autopilot: assisted and auto map to autopilot; ask/read_only stay stricter
      ["ask", "autopilot", "ask"],
      ["read_only", "autopilot", "read_only"],
      ["assisted", "autopilot", "autopilot"],
      ["auto", "autopilot", "autopilot"],
    ])("effectiveSessionPermissionMode(%s, %s) === %s", (sessionMode, ceiling, expected) => {
      expect(effectiveSessionPermissionMode(sessionMode, ceiling)).toBe(expected);
    });

    it("normalizes invalid session mode before applying ceiling", () => {
      expect(effectiveSessionPermissionMode("invalid" as SessionPermissionMode, null)).toBe("read_only");
      expect(effectiveSessionPermissionMode("invalid" as SessionPermissionMode, "default")).toBe("read_only");
    });
  });

  describe("isSessionModeCapped", () => {
    it.each<[SessionPermissionMode, EffectivePermissionMode | null, boolean]>([
      ["ask", null, false],
      ["read_only", null, false],
      ["assisted", null, false],
      ["auto", null, false],
      ["ask", "default", false],
      ["read_only", "default", false],
      ["assisted", "default", true],
      ["auto", "default", true],
      ["ask", "assisted", false],
      ["read_only", "assisted", false],
      ["assisted", "assisted", false],
      ["auto", "assisted", true],
      ["ask", "autopilot", false],
      ["read_only", "autopilot", false],
      ["assisted", "autopilot", true],
      ["auto", "autopilot", true],
    ])("isSessionModeCapped(%s, %s) === %s", (sessionMode, ceiling, expected) => {
      expect(isSessionModeCapped(sessionMode, ceiling)).toBe(expected);
    });
  });
});
