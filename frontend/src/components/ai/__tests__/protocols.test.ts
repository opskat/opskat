import { describe, it, expect } from "vitest";
import {
  AI_PROTOCOLS,
  getProtocolMeta,
  getAllowedReasoningEfforts,
  normalizeReasoningEffortForProtocol,
  isKnownNonReasoningModel,
  getModelDisplayName,
  resolveProviderModels,
} from "../protocols";

describe("protocols", () => {
  describe("AI_PROTOCOLS and getProtocolMeta", () => {
    it("exposes the three protocols in order with expected metadata", () => {
      expect(AI_PROTOCOLS.map((p) => p.id)).toEqual(["openai", "openai_responses", "anthropic"]);
      expect(getProtocolMeta("openai")).toMatchObject({
        id: "openai",
        labelKey: "settings.openai",
        shortLabelKey: "settings.openaiShort",
        defaultApiBase: "https://api.openai.com/v1",
        supportsMaxReasoning: false,
      });
      expect(getProtocolMeta("openai_responses")).toMatchObject({
        id: "openai_responses",
        labelKey: "settings.openaiResponses",
        shortLabelKey: "settings.openaiResponsesShort",
        defaultApiBase: "https://api.openai.com/v1",
        supportsMaxReasoning: false,
      });
      expect(getProtocolMeta("anthropic")).toMatchObject({
        id: "anthropic",
        labelKey: "settings.anthropic",
        shortLabelKey: "settings.anthropicShort",
        defaultApiBase: "https://api.anthropic.com",
        supportsMaxReasoning: true,
      });
    });

    it("falls back to openai for empty, null, undefined, or unknown protocols", () => {
      expect(getProtocolMeta(undefined).id).toBe("openai");
      expect(getProtocolMeta(null).id).toBe("openai");
      expect(getProtocolMeta("").id).toBe("openai");
      expect(getProtocolMeta("unknown_proto").id).toBe("openai");
      expect(getProtocolMeta("  ANTHROPIC  ").id).toBe("anthropic");
    });
  });

  describe("getAllowedReasoningEfforts & normalizeReasoningEffortForProtocol", () => {
    it("allows max only on anthropic", () => {
      expect(getAllowedReasoningEfforts("openai")).toEqual(["none", "low", "medium", "high", "xhigh"]);
      expect(getAllowedReasoningEfforts("openai_responses")).toEqual(["none", "low", "medium", "high", "xhigh"]);
      expect(getAllowedReasoningEfforts("anthropic")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
      expect(getAllowedReasoningEfforts(undefined)).toEqual(["none", "low", "medium", "high", "xhigh"]);
    });

    it("downgrades max to high on non-anthropic protocols and defaults invalid values to none", () => {
      expect(normalizeReasoningEffortForProtocol("openai", "max")).toBe("high");
      expect(normalizeReasoningEffortForProtocol("openai_responses", "max")).toBe("high");
      expect(normalizeReasoningEffortForProtocol("anthropic", "max")).toBe("max");
      expect(normalizeReasoningEffortForProtocol("openai_responses", "xhigh")).toBe("xhigh");
      expect(normalizeReasoningEffortForProtocol("openai", "MEDIUM")).toBe("medium");
      expect(normalizeReasoningEffortForProtocol("anthropic", "")).toBe("none");
      expect(normalizeReasoningEffortForProtocol("openai", null)).toBe("none");
      expect(normalizeReasoningEffortForProtocol("openai", "turbo")).toBe("none");
    });
  });

  describe("isKnownNonReasoningModel", () => {
    it("identifies known classic non-reasoning models including dated and vendor-prefixed names", () => {
      const nonReasoning = [
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4o-2024-11-20",
        "chatgpt-4o-latest",
        "gpt-4-turbo",
        "gpt-4",
        "gpt-3.5-turbo",
        "claude-3-5-haiku-20241022",
        "claude-3-5-sonnet-20241022",
        "claude-3-haiku-20240307",
        "claude-3-sonnet-20240229",
        "claude-3-opus-20240229",
        "deepseek-chat",
        "gemini-2.0-flash",
        "gemini-2.0-flash-001",
        "openai/gpt-4o",
      ];
      for (const model of nonReasoning) {
        expect(isKnownNonReasoningModel(model), model).toBe(true);
      }
    });

    it("returns false for reasoning, newer, thinking-tagged, custom, or empty models", () => {
      const reasoningOrCustom = [
        "",
        "   ",
        "o1",
        "o3-mini",
        "o4-mini",
        "gpt-5",
        "claude-3-7-sonnet-20250219",
        "claude-sonnet-4-5",
        "claude-opus-4-6",
        "deepseek-reasoner",
        "gemini-2.0-flash-thinking-exp",
        "gemini-2.5-pro",
        "my-custom-alias",
      ];
      for (const model of reasoningOrCustom) {
        expect(isKnownNonReasoningModel(model), model).toBe(false);
      }
    });
  });

  describe("resolveProviderModels", () => {
    it("returns trimmed, deduplicated models when models list is non-empty", () => {
      expect(
        resolveProviderModels({
          model: "gpt-4o",
          models: [
            { id: " gpt-4.1 ", maxOutputTokens: 16384, contextWindow: 1000000 },
            { id: "o3-mini" },
            { id: "gpt-4.1", maxOutputTokens: 100, contextWindow: 200 },
            { id: "   " },
          ],
        })
      ).toEqual([
        { id: "gpt-4.1", maxOutputTokens: 16384, contextWindow: 1000000 },
        { id: "o3-mini", maxOutputTokens: 0, contextWindow: 0 },
      ]);
    });

    it("falls back to single-element array from model when models is empty or blank", () => {
      expect(resolveProviderModels({ model: "gpt-4o" })).toEqual([
        { id: "gpt-4o", maxOutputTokens: 0, contextWindow: 0 },
      ]);
      expect(resolveProviderModels({ model: " claude-sonnet-4-5 ", models: [{ id: " " }] })).toEqual([
        { id: "claude-sonnet-4-5", maxOutputTokens: 0, contextWindow: 0 },
      ]);
    });

    it("returns empty array when both model and models are empty", () => {
      expect(resolveProviderModels({})).toEqual([]);
      expect(resolveProviderModels({ model: "  ", models: [] })).toEqual([]);
    });

    it("preserves trimmed displayName and resolves display name via getModelDisplayName", () => {
      const models = resolveProviderModels({
        models: [
          {
            id: "claude-sonnet-4-5",
            displayName: " Claude Sonnet 4.5 ",
            maxOutputTokens: 64000,
            contextWindow: 1000000,
          },
          { id: "gpt-4o", displayName: "   " },
          { id: "gpt-4.1", displayName: "gpt-4.1", maxOutputTokens: 16384, contextWindow: 1000000 },
        ],
      });
      expect(models).toEqual([
        { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", maxOutputTokens: 64000, contextWindow: 1000000 },
        { id: "gpt-4o", maxOutputTokens: 0, contextWindow: 0 },
        { id: "gpt-4.1", maxOutputTokens: 16384, contextWindow: 1000000 },
      ]);
      expect(getModelDisplayName(models[0])).toBe("Claude Sonnet 4.5");
      expect(getModelDisplayName(models[1])).toBe("gpt-4o");
      expect(getModelDisplayName(models[2])).toBe("gpt-4.1");
    });
  });
});
