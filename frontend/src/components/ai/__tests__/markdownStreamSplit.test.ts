import { describe, expect, it } from "vitest";
import { splitStreamingMarkdown, type StreamingMarkdownSplit } from "../markdownStreamSplit";
import { EDGE_CASES, LLM_ANSWER } from "./markdownStreamFixtures";

const FENCE = "```";

function segmentsOf(text: string): string[] {
  return segments(splitStreamingMarkdown(null, text));
}

function segments(split: StreamingMarkdownSplit): string[] {
  return [...split.frozen, split.tail];
}

// 按 chunkSizes 循环切块逐段喂入，返回每一步的拆分结果。
function feed(text: string, chunkSizes: number[]): StreamingMarkdownSplit[] {
  const steps: StreamingMarkdownSplit[] = [];
  let split: StreamingMarkdownSplit | null = null;
  for (let end = 0, i = 0; end < text.length; i++) {
    end = Math.min(text.length, end + chunkSizes[i % chunkSizes.length]);
    split = splitStreamingMarkdown(split, text.slice(0, end));
    steps.push(split);
  }
  return steps;
}

describe("splitStreamingMarkdown", () => {
  it("freezes top-level blocks separated by a blank line and keeps the rest as the live tail", () => {
    expect(segmentsOf("# Title\n\nfirst paragraph\n\nsecond paragraph\n")).toEqual([
      "# Title\n\n",
      "first paragraph\n\n",
      "second paragraph\n",
    ]);
  });

  it("waits until the line after a blank line is complete before freezing", () => {
    // "-" 还可能长成列表标记，下一块的首行没收完之前不能下结论。
    expect(segmentsOf("para\n\n-")).toEqual(["para\n\n-"]);
    expect(segmentsOf("para\n\n- item\n")).toEqual(["para\n\n", "- item\n"]);
  });

  it("always reassembles to the original text", () => {
    for (const doc of [LLM_ANSWER, ...EDGE_CASES]) {
      for (const split of feed(doc, [1, 3, 7, 13])) {
        expect(segments(split).join("")).toBe(split.text);
      }
    }
  });

  it("gives the same segments whether the text arrives in one piece or in chunks", () => {
    for (const doc of [LLM_ANSWER, ...EDGE_CASES]) {
      for (const split of feed(doc, [1, 2, 5, 11, 40])) {
        expect(segments(split)).toEqual(segmentsOf(split.text));
      }
    }
  });

  it("rescans from scratch when the new text does not extend the previous one", () => {
    const first = splitStreamingMarkdown(null, "aaa\n\nbbb\n");
    expect(segments(splitStreamingMarkdown(first, "ccc\n\nddd\n\neee\n"))).toEqual(["ccc\n\n", "ddd\n\n", "eee\n"]);
  });

  it("keeps the same frozen list until another block is frozen", () => {
    // 渲染层靠数组引用判断已冻结的块要不要重新协调。
    const first = splitStreamingMarkdown(null, "aaa\n\nbbb\n");
    const grown = splitStreamingMarkdown(first, "aaa\n\nbbb\nccc\nddd");
    expect(grown.frozen).toBe(first.frozen);
    expect(grown.tail).toBe("bbb\nccc\nddd");
    const next = splitStreamingMarkdown(grown, "aaa\n\nbbb\nccc\nddd\n\neee\n");
    expect(next.frozen).toEqual(["aaa\n\n", "bbb\nccc\nddd\n\n"]);
  });

  it("never splits inside a fenced code block, including one that is still open", () => {
    const backtick = `${FENCE}sh\necho a\n\necho b\n`;
    expect(segmentsOf(backtick)).toEqual([backtick]);
    // 空行结束引用块，引用里没闭合的围栏也随之结束。
    expect(segmentsOf(`> ${FENCE}\n> code\n\nafter\n`)).toEqual([`> ${FENCE}\n> code\n\n`, "after\n"]);
    const tilde = "~~~\na\n\nb\n~~~\n\nafter\n";
    expect(segmentsOf(tilde)).toEqual(["~~~\na\n\nb\n~~~\n\n", "after\n"]);
    // 四个反引号的围栏里出现三个反引号不算闭合。
    const longFence = `\`\`\`\`md\n${FENCE}\n\ninner\n${FENCE}\n\nstill code\n\`\`\`\`\n\nafter\n`;
    expect(segmentsOf(longFence)).toEqual([longFence.slice(0, longFence.indexOf("after")), "after\n"]);
  });

  it("does not split between items of a loose list or before an indented continuation", () => {
    expect(segmentsOf("- a\n\n- b\n\n- c\n")).toEqual(["- a\n\n- b\n\n- c\n"]);
    expect(segmentsOf("1. a\n\n2. b\n")).toEqual(["1. a\n\n2. b\n"]);
    expect(segmentsOf("- a\n\n  more of a\n\nnext\n")).toEqual(["- a\n\n  more of a\n\n", "next\n"]);
    expect(segmentsOf("para\n\n    indented code\n\n    more\n\nnext\n")).toEqual([
      "para\n\n    indented code\n\n    more\n\n",
      "next\n",
    ]);
  });

  it("starts a new block after a list once a non-list line begins at column 0", () => {
    expect(segmentsOf("- a\n- b\n\npara\n\n- c\n")).toEqual(["- a\n- b\n\n", "para\n\n", "- c\n"]);
  });

  it("does not split inside an HTML block that may contain blank lines", () => {
    expect(segmentsOf("<!-- a\n\nb -->\n\nafter\n")).toEqual(["<!-- a\n\nb -->\n\n", "after\n"]);
    expect(segmentsOf("<pre>\nx\n\ny\n")).toEqual(["<pre>\nx\n\ny\n"]);
  });

  it("treats fence markers inside an HTML block that ends at a blank line as raw HTML", () => {
    expect(segmentsOf(`<div>\n${FENCE}\n\nafter\n\n${FENCE}\ncode\n\nstill code\n`)).toEqual([
      `<div>\n${FENCE}\n\n`,
      `after\n\n`,
      `${FENCE}\ncode\n\nstill code\n`,
    ]);
    // 行首像标签的行也可能只是段落里的行内 HTML，其后的围栏归属无法判断，停止拆分。
    const inline = `<span>\n${FENCE}\ncode\n\nmore\n${FENCE}\n\nafter\n`;
    expect(segmentsOf(inline)).toEqual([inline]);
  });

  it("does not freeze before an empty list item", () => {
    expect(segmentsOf("    code\n\n-\n-\n\nafter\n")).toEqual(["    code\n\n-\n-\n\n", "after\n"]);
  });

  it("renders the whole text as one segment once a reference or footnote definition appears", () => {
    expect(segmentsOf("a [x][1]\n\nb\n\n[1]: https://example.com\n")).toEqual([
      "a [x][1]\n\nb\n\n[1]: https://example.com\n",
    ]);
    expect(segmentsOf("a[^n]\n\nb\n\n[^n]: note\n")).toEqual(["a[^n]\n\nb\n\n[^n]: note\n"]);
    // 定义还在最后一行、没收完也要立即生效。
    expect(segmentsOf("a [x][1]\n\nb\n\n[1]: https://exa")).toEqual(["a [x][1]\n\nb\n\n[1]: https://exa"]);
  });

  it("stops splitting after a fence whose list membership is ambiguous", () => {
    // 缩进的围栏可能在列表项里，也可能在顶层；遇到顶格行就无法判断，之后一律不再拆分。
    const doc = `intro\n\n1. step\n   ${FENCE}\n   code\n${FENCE}\n\nafter\n\nmore\n`;
    expect(segmentsOf(doc)).toEqual(["intro\n\n", doc.slice("intro\n\n".length)]);
  });
});
