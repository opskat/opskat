import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisKeyDetail } from "../components/query/RedisKeyDetail";
import { RedisStringEditor } from "../components/query/RedisStringEditor";
import { useQueryStore, type RedisTabState } from "../stores/queryStore";
import { useTabStore } from "../stores/tabStore";
import { profiled } from "./renderCount";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function redisState(selectedKey: string): RedisTabState {
  return {
    currentDb: 0,
    keys: [selectedKey],
    loadingKeys: false,
    keyFilter: "*",
    scanCursor: "0",
    hasMore: false,
    selectedKey,
    keyInfo: {
      type: "string",
      ttl: -1,
      size: 5,
      total: -1,
      value: "value",
      valueCursor: "",
      valueOffset: 0,
      hasMoreValues: false,
      loadingMore: false,
    },
    dbKeyCounts: {},
    error: null,
  };
}

// 另一个 Redis 标签页扫描出新 key：与 query-10 的详情无关。
function scanAnotherTab() {
  useQueryStore.setState((s) => ({
    redisStates: { ...s.redisStates, "query-20": { ...redisState("other:1"), keys: ["other:1", "other:2"] } },
  }));
}

describe("Redis key detail render isolation", () => {
  beforeEach(() => {
    useTabStore.setState({
      activeTabId: "query-10",
      tabs: [
        {
          id: "query-10",
          type: "query",
          label: "Redis",
          meta: { type: "query", assetId: 10, assetName: "Redis", assetIcon: "", assetType: "redis" },
        },
      ],
    });
    useQueryStore.setState({ redisStates: { "query-10": redisState("user:1"), "query-20": redisState("other:1") } });
  });

  it("RedisKeyDetail does not re-render when another tab's redis state changes", async () => {
    const { tree, counter } = profiled(<RedisKeyDetail tabId="query-10" />);
    await act(async () => {
      render(tree);
    });
    const before = counter.commits;

    await act(async () => {
      scanAnotherTab();
    });

    expect(counter.commits).toBe(before);
  });

  it("RedisStringEditor does not re-render when another tab's redis state changes", async () => {
    const { tree, counter } = profiled(<RedisStringEditor tabId="query-10" t={(k) => k} />);
    await act(async () => {
      render(tree);
    });
    const before = counter.commits;

    await act(async () => {
      scanAnotherTab();
    });

    expect(counter.commits).toBe(before);
  });
});
