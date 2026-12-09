// 流式 AI 回复的增量拆分：把不断增长的 markdown 切成「已冻结的顶层块」+「还在增长的尾巴」，
// 让渲染层只重新解析尾巴（见 MarkdownContent）。
//
// 拆分点只放在「空行之后、顶格开始的一行」前面，而且只在能确定这里是顶层块边界时才放：
// 逐个冻结的块各自解析的结果，必须与整段解析时这些块的结果完全一致。判断靠一个只扫新增
// 完整行的小状态机，不做完整 markdown 解析。凡是拿不准的写法一律不拆（宁可多解析一点）：
//   - 围栏代码块（``` / ~~~，按字符和长度配对）里不拆；缩进、带容器前缀（列表项、引用）的围栏
//     状态无法精确判定时，直接停止后续拆分。
//   - 空行后是缩进行（缩进代码块 / 列表项续行）不拆；空行后是列表标记且前面在列表里不拆
//     （同一个松散列表）；空行后是空列表项（只有标记）不拆——micromark 在缩进代码块之后
//     不把它当列表项，单独解析时却会。
//   - 可能跨空行的 HTML 块（<pre>/<script>/<style>/<textarea>、注释、<?…?>、<!X…>、CDATA）里不拆；
//     到空行结束的 HTML 块会吞掉其中的围栏 / 列表标记，块内不跟踪这些结构。
//   - 出现引用式链接定义或脚注定义（作用于全文）时整段作为一个块。
// 空行后的那一行收完整（遇到换行）才做决定，因为它的开头几个字符决定它是不是列表标记。

const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/;
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const LIST_MARKER_PREFIX = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const EMPTY_LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])[ \t]*$/;
const DEFINITION = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t][ \t>]*)*\[(?:[^\]\\]|\\.)+\]:/;
const QUOTE_START = /^ {0,3}>/;

interface HtmlBlockKind {
  readonly start: RegExp;
  // null：到空行结束。
  readonly end: RegExp | null;
  // false：起始行也可能只是段落里的行内 HTML（CommonMark 第 7 类不能打断段落）。
  readonly certain: boolean;
}

// micromark-util-html-tag-name 的 htmlBlockNames（CommonMark 第 6 类）。
const HTML_BLOCK_NAMES =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|" +
  "fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|" +
  "main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|" +
  "title|tr|track|ul";

// CommonMark HTML 块，按判定顺序：1~5 类以各自的结束标记收尾，中间可以有空行；6、7 类到空行结束。
// 第 7 类这里用宽松的「行首像标签」匹配，配合 certain=false 只会让拆分更保守。
const HTML_BLOCKS: readonly HtmlBlockKind[] = [
  { start: /^<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, end: /<\/(?:script|pre|style|textarea)>/i, certain: true },
  { start: /^<!--/, end: /-->/, certain: true },
  { start: /^<\?/, end: /\?>/, certain: true },
  { start: /^<!\[CDATA\[/, end: /\]\]>/, certain: true },
  { start: /^<![A-Za-z]/, end: />/, certain: true },
  { start: new RegExp(`^</?(?:${HTML_BLOCK_NAMES})(?:[ \\t>]|/>|$)`, "i"), end: null, certain: true },
  { start: /^<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t/>]|$)/, end: null, certain: false },
];

interface Fence {
  readonly char: string;
  readonly length: number;
  // top：顶层围栏，开合精确跟踪。
  // ambiguous：缩进 1~3 且可能在列表里，顶层还是列表项内无法确定。
  // nested：开在列表项 / 引用里（或缩进 ≥4），这类结构遇到顶格行必然已结束。
  readonly kind: "top" | "ambiguous" | "nested";
  readonly inQuote: boolean;
  // 围栏标记所在列：比它缩进更少的非顶格行无法判定归属。
  readonly column: number;
}

interface HtmlBlock {
  readonly kind: HtmlBlockKind;
  // 顶格（或确定不在列表里）开始的 HTML 块一定是顶层块；否则可能属于列表项。
  readonly topLevel: boolean;
  readonly column: number;
}

interface ScanState {
  fence: Fence | null;
  html: HtmlBlock | null;
  inList: boolean;
  afterBlank: boolean;
  sawContent: boolean;
  stopped: boolean;
  hasDefinition: boolean;
}

interface ScanProgress {
  readonly state: Readonly<ScanState>;
  /** 下一行的起点（之前都是已处理的完整行）。 */
  readonly scanned: number;
  /** 尾巴的起点（最后一个冻结边界）。 */
  readonly tailStart: number;
  readonly frozen: readonly string[];
}

export interface StreamingMarkdownSplit {
  readonly text: string;
  /** 已冻结的顶层块，只会在末尾追加；没有新块冻结时沿用同一个数组。 */
  readonly frozen: readonly string[];
  /** 还在增长的尾巴；frozen.join("") + tail === text。 */
  readonly tail: string;
  readonly progress: ScanProgress;
}

const INITIAL_STATE: Readonly<ScanState> = {
  fence: null,
  html: null,
  inList: false,
  afterBlank: false,
  sawContent: false,
  stopped: false,
  hasDefinition: false,
};
const NOTHING_FROZEN: readonly string[] = [];

/**
 * 在上一次的拆分结果上增量扫描新追加的完整行。text 不是 prev.text 的延续时从头扫描。
 * 纯函数：不修改 prev。
 */
export function splitStreamingMarkdown(prev: StreamingMarkdownSplit | null, text: string): StreamingMarkdownSplit {
  const resume = prev !== null && text.length >= prev.text.length && text.startsWith(prev.text);
  const progress = resume ? prev.progress : null;
  const state: ScanState = { ...(progress?.state ?? INITIAL_STATE) };
  let scanned = progress?.scanned ?? 0;
  let tailStart = progress?.tailStart ?? 0;
  let frozen = progress?.frozen ?? NOTHING_FROZEN;

  const newlyFrozen: string[] = [];
  for (let newline = text.indexOf("\n", scanned); newline !== -1; newline = text.indexOf("\n", scanned)) {
    const end = newline > scanned && text.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
    if (scanLine(state, text.slice(scanned, end))) {
      newlyFrozen.push(text.slice(tailStart, scanned));
      tailStart = scanned;
    }
    scanned = newline + 1;
  }
  if (newlyFrozen.length > 0) frozen = [...frozen, ...newlyFrozen];

  const next: ScanProgress = { state, scanned, tailStart, frozen };
  // 定义作用于全文，出现后整段作为尾巴渲染。追加文本不会让已匹配的定义行失配，所以这是单向的。
  if (state.hasDefinition || DEFINITION.test(text.slice(scanned))) {
    return { text, frozen: NOTHING_FROZEN, tail: text, progress: next };
  }
  return { text, frozen, tail: text.slice(tailStart), progress: next };
}

/** 处理一整行；返回 true 表示这一行的开头是新的冻结边界。 */
function scanLine(state: ScanState, line: string): boolean {
  if (DEFINITION.test(line)) state.hasDefinition = true;
  if (state.stopped) return false;

  const blank = /^[ \t]*$/.test(line);
  const { width: indent, length: indentLength } = measureIndent(line);

  if (state.fence) {
    if (!continueFence(state, state.fence, line, blank, indent)) return false;
  }
  if (state.html) {
    if (!continueHtml(state, state.html, line, blank, indent)) return false;
  }

  if (blank) {
    if (state.sawContent) state.afterBlank = true;
    return false;
  }

  const content = line.slice(indentLength);
  const listMarker = LIST_MARKER.test(content);
  let boundary = false;
  if (indent === 0 && state.afterBlank) {
    // 空行后顶格开始：前面的列表项、缩进代码、引用都已结束。只有「列表里又来一个列表标记」
    // 会续上同一个（松散）列表。
    boundary = !(listMarker && (state.inList || EMPTY_LIST_ITEM.test(content)));
    if (!listMarker) state.inList = false;
  }
  state.afterBlank = false;
  state.sawContent = true;
  if (listMarker) state.inList = true;

  if (openFence(state, line, indent)) return boundary;

  const html = HTML_BLOCKS.find((kind) => kind.start.test(content));
  if (html && !html.end?.test(content)) {
    state.html = { kind: html, topLevel: indent === 0 || (indent <= 3 && !state.inList), column: indent };
  }
  return boundary;
}

/** 围栏内的一行。返回 true 表示围栏已因容器结束而关闭，这一行要按普通行继续处理。 */
function continueFence(state: ScanState, fence: Fence, line: string, blank: boolean, indent: number): boolean {
  // 围栏里的空行不算块间空行：拆分点只落在围栏关闭之后的空行上。
  if (fence.kind === "top") {
    if (isClosingFence(line, fence, 3)) state.fence = null;
    return false;
  }
  if (blank) {
    // 空行一定结束引用块，引用里的围栏随之结束，这个空行就是普通的块间空行。
    if (!fence.inQuote) return false;
    state.fence = null;
    return true;
  }
  if (fence.kind === "ambiguous") {
    // 缩进不到围栏列的行：若围栏在列表里，这行结束了列表项；若在顶层，这行只是代码。无法判断。
    if (indent < fence.column) {
      state.stopped = true;
    } else if (isClosingFence(line.trimStart(), fence, 0)) {
      if (indent <= 3) state.fence = null;
      else state.stopped = true;
    }
    return false;
  }
  const containerEnded = fence.inQuote ? !QUOTE_START.test(line) : indent === 0;
  if (containerEnded) {
    state.fence = null;
    return true;
  }
  if (!fence.inQuote && indent < fence.column) {
    state.stopped = true;
    return false;
  }
  if (isClosingFence(line.replace(/^[ \t>]*/, ""), fence, 0)) state.fence = null;
  return false;
}

/** HTML 块内的一行。返回 true 表示块在这个空行结束，这一行要按普通空行继续处理。 */
function continueHtml(state: ScanState, html: HtmlBlock, line: string, blank: boolean, indent: number): boolean {
  const { end, certain } = html.kind;
  if (blank) {
    if (end) return false;
    state.html = null;
    return true;
  }
  if (!html.topLevel && indent < html.column) {
    state.stopped = true;
    return false;
  }
  const content = line.trimStart();
  if (end === null) {
    // 起始行若其实是段落文本，这些行会打断段落、开出列表 / 围栏 / HTML 块；若真是 HTML 块，
    // 它们只是原样 HTML。两种解读下状态不同，无法判断。
    if (!certain && startsTrackedBlock(line, content)) state.stopped = true;
    return false;
  }
  if (end.test(line)) {
    state.html = null;
    return false;
  }
  const other = HTML_BLOCKS.find((kind) => kind.start.test(content));
  // 跟踪的块可能其实已随列表项结束，另一类 HTML 块的起点会让结束标记对不上。
  if (other && other !== html.kind && other.end) state.stopped = true;
  return false;
}

function startsTrackedBlock(line: string, content: string): boolean {
  return (
    LIST_MARKER.test(content) ||
    FENCE_OPEN.test(stripContainers(line).rest) ||
    HTML_BLOCKS.some((kind) => kind.certain && kind.start.test(content))
  );
}

function openFence(state: ScanState, line: string, indent: number): boolean {
  const { rest, container, column } = stripContainers(line);
  const match = FENCE_OPEN.exec(rest);
  if (!match) return false;
  const marker = match[1];
  if (marker[0] === "`" && match[2].includes("`")) return false;

  let kind: Fence["kind"];
  if (container === null && indent <= 3) {
    // 顶格的围栏不可能属于列表项（围栏不能惰性续行），它同时结束了前面的列表。
    if (indent === 0) state.inList = false;
    kind = indent > 0 && state.inList ? "ambiguous" : "top";
  } else {
    kind = "nested";
  }
  state.fence = { char: marker[0], length: marker.length, kind, inQuote: container === "quote", column };
  return true;
}

function isClosingFence(line: string, fence: Fence, maxIndent: number): boolean {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  if (i > maxIndent) return false;
  let count = 0;
  while (line[i + count] === fence.char) count++;
  return count >= fence.length && /^[ \t]*$/.test(line.slice(i + count));
}

function stripContainers(line: string): { rest: string; container: "quote" | "list" | null; column: number } {
  let container: "quote" | "list" | null = null;
  let rest = line;
  let column = 0;
  for (;;) {
    const indent = measureIndent(rest);
    const afterIndent = rest.slice(indent.length);
    column += indent.width;
    if (afterIndent.startsWith(">")) {
      container ??= "quote";
      rest = afterIndent.slice(1);
      column += 1;
      continue;
    }
    const marker = LIST_MARKER_PREFIX.exec(afterIndent);
    if (marker) {
      container ??= "list";
      rest = afterIndent.slice(marker[0].length);
      // 制表符按 4 列算：宁可把列估大（更早停止拆分），不能估小。
      column += marker[0].replace(/\t/g, "    ").length;
      continue;
    }
    return { rest: afterIndent, container, column };
  }
}

// 行首空白的宽度（制表符按 4 列制表位展开）与字符数。
function measureIndent(line: string): { width: number; length: number } {
  let width = 0;
  let length = 0;
  for (; length < line.length; length++) {
    const ch = line[length];
    if (ch === " ") width++;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return { width, length };
}
