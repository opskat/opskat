import { describe, expect, it, vi, beforeEach } from "vitest";
import { render } from "@testing-library/react";
import type { Options } from "react-markdown";
import { MarkdownContent } from "../MarkdownContent";
import { splitStreamingMarkdown } from "../markdownStreamSplit";
import { EDGE_CASES, LLM_ANSWER, buildLongAnswer } from "./markdownStreamFixtures";

// 记录每次 <Markdown> 渲染（= 一次完整的 remark/rehype 解析）收到的字符数。
const parses = vi.hoisted(() => ({ lengths: [] as number[] }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return {
    ...actual,
    default: function CountingMarkdown(props: Options) {
      parses.lengths.push((props.children ?? "").length);
      return actual.default(props);
    },
  };
});

function wholeHtml(content: string): string {
  const { container, unmount } = render(<MarkdownContent content={content} />);
  const html = container.innerHTML;
  unmount();
  return html;
}

// 按 chunkSizes 循环切块模拟流式 flush，每一步把流式渲染的 DOM 与同一前缀整段渲染的 DOM 比较。
function expectStreamingMatchesWhole(doc: string, chunkSizes: number[]) {
  let end = Math.min(doc.length, chunkSizes[0]);
  const streamingView = render(<MarkdownContent content={doc.slice(0, end)} streaming />);
  for (let i = 1; ; i++) {
    const prefix = doc.slice(0, end);
    expect(streamingView.container.innerHTML, `prefix of ${end} chars`).toBe(wholeHtml(prefix));
    if (end === doc.length) break;
    end = Math.min(doc.length, end + chunkSizes[i % chunkSizes.length]);
    streamingView.rerender(<MarkdownContent content={doc.slice(0, end)} streaming />);
  }
  streamingView.unmount();
}

describe("MarkdownContent", () => {
  beforeEach(() => {
    parses.lengths = [];
  });

  it("renders a streaming answer with the same DOM as rendering each prefix whole", () => {
    expectStreamingMatchesWhole(LLM_ANSWER, [1, 4, 9, 2, 17, 6]);
  });

  it("matches the whole render at every single-character prefix around block boundaries", () => {
    const doc = LLM_ANSWER.slice(0, 700);
    expectStreamingMatchesWhole(doc, [1]);
  });

  it("matches the whole render where splitting has to be refused", () => {
    for (const doc of EDGE_CASES) expectStreamingMatchesWhole(doc, [1, 3, 5]);
  });

  it("renders the finished answer exactly like a whole render once streaming ends", () => {
    const view = render(<MarkdownContent content={LLM_ANSWER} streaming />);
    parses.lengths = [];
    view.rerender(<MarkdownContent content={LLM_ANSWER} streaming={false} />);
    expect(parses.lengths).toEqual([LLM_ANSWER.length]);
    expect(view.container.innerHTML).toBe(wholeHtml(LLM_ANSWER));
  });

  it("parses only the live tail on each flush of a long streamed answer", () => {
    const doc = buildLongAnswer(50 * 1024);
    const chunk = 256;
    let end = chunk;
    const view = render(<MarkdownContent content={doc.slice(0, end)} streaming />);
    let maxParsedPerFlush = 0;
    let totalParsed = 0;
    while (end < doc.length) {
      const liveTail = splitStreamingMarkdown(null, doc.slice(0, end)).tail;
      const before = end;
      end = Math.min(doc.length, end + chunk);
      parses.lengths = [];
      view.rerender(<MarkdownContent content={doc.slice(0, end)} streaming />);
      const parsed = parses.lengths.reduce((sum, n) => sum + n, 0);
      // 每次 flush 只重解析上一拍还没冻结的尾巴加上新到的文本，已冻结的块一次都不再解析。
      expect(parsed).toBeLessThanOrEqual(liveTail.length + (end - before));
      maxParsedPerFlush = Math.max(maxParsedPerFlush, parsed);
      totalParsed += parsed;
    }
    // 尾巴的大小由单个顶层块决定（夹具里最大的块不到 1KB），与已输出的总长度无关。
    expect(maxParsedPerFlush).toBeLessThan(2048);
    // 整段重解析的总量是 Σ前缀长度 ≈ n²/2c；拆分后应是线性的。
    const wholeReparseTotal = ((doc.length / chunk) * doc.length) / 2;
    expect(totalParsed).toBeLessThan(wholeReparseTotal / 20);
  });
});
