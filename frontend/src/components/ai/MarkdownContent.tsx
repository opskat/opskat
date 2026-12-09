import { Fragment, memo, useDeferredValue, useState } from "react";
import Markdown, { type Options } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { markdownComponents, markdownUrlTransform } from "@/components/MarkdownLink";
import { splitStreamingMarkdown } from "./markdownStreamSplit";

// 常量化 Markdown 插件数组，避免每次渲染创建新引用导致 Markdown 重解析
const mdRemarkPlugins = [remarkGfm];
const mdSanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? ["http", "https", "mailto"]), "opsctl"],
  },
};
const mdRehypePlugins: NonNullable<Options["rehypePlugins"]> = [[rehypeSanitize, mdSanitizeSchema]];

const MarkdownBlock = memo(function MarkdownBlock({ content }: { content: string }) {
  return (
    <Markdown
      remarkPlugins={mdRemarkPlugins}
      rehypePlugins={mdRehypePlugins}
      urlTransform={markdownUrlTransform}
      components={markdownComponents}
    >
      {content}
    </Markdown>
  );
});

// 块之间补一个 "\n" 文本节点：整段解析时 hast 根节点的子节点之间就是这样一个换行，
// 补上后 DOM 与整段渲染逐节点一致，选区 / 复制也照常连续。
// frozen 数组只在有新块冻结时换引用，其余 flush 整个列表连协调都跳过。
const FrozenBlocks = memo(function FrozenBlocks({ blocks }: { blocks: readonly string[] }) {
  return blocks.map((block, index) => (
    // 冻结块只会在末尾追加，下标就是稳定的 key。
    <Fragment key={index}>
      {index > 0 && "\n"}
      <MarkdownBlock content={block} />
    </Fragment>
  ));
});

// 流式中的文本块：已冻结的顶层块各自一个 memo 的 <Markdown>，冻结后不再解析，
// 每次 flush 只重新解析还在增长的尾巴。
function StreamingMarkdown({ content }: { content: string }) {
  // 按上一次的拆分结果增量扫描新增的行；渲染期间根据 prop 调整 state 是官方推荐写法
  // （不放进 effect，避免先用旧拆分渲染一帧）。
  const [split, setSplit] = useState(() => splitStreamingMarkdown(null, content));
  let current = split;
  if (current.text !== content) {
    current = splitStreamingMarkdown(split, content);
    setSplit(current);
  }
  return (
    <>
      <FrozenBlocks blocks={current.frozen} />
      {current.frozen.length > 0 && "\n"}
      <MarkdownBlock content={current.tail} />
    </>
  );
}

// react-markdown 是同步主线程解析，长文本下会直接卡住键盘 IME。这里三层保护：
//   1. memo 让"内容没变"的历史 block 一次也不重渲染（参数 content 是稳定字符串引用）。
//   2. 流式中（streaming）的 block 按顶层块增量拆分，每次 store flush（aiStore 50ms 一次）
//      只解析尾巴，解析量与已输出的总长度无关；结束后整段渲染一次，与非流式渲染完全一致。
//   3. useDeferredValue 让渲染走低优先级：尾巴仍可能是一个很长的代码块 / 列表（或因定义、
//      无法判定的写法而整段作为尾巴），按键等高优先级更新可以先提交，过期的尾巴渲染被丢弃重来。
export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  const deferred = useDeferredValue(content);
  return streaming ? <StreamingMarkdown content={deferred} /> : <MarkdownBlock content={deferred} />;
});
