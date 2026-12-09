// 流式 markdown 拆分测试共用的文档夹具：覆盖 LLM 回复里常见的块级结构，
// 外加几段必须拒绝拆分的边界写法（引用式定义、缩进不一致的围栏、跨空行的 HTML 块）。

const FENCE = "```";

export const LLM_ANSWER = `## 排查步骤

先确认服务状态，再看日志。参考 [文档](https://example.com/docs) 和资产 [web-01](opsctl://asset/12)。

Setext 标题
===========

1. 检查进程：

   ${FENCE}bash
   systemctl status nginx

   journalctl -u nginx -n 50
   ${FENCE}

2. 查看端口
3. 重启服务

- 紧凑列表 A
- 紧凑列表 B
  - 嵌套 B1
  - 嵌套 B2
- 紧凑列表 C
- [ ] 待办
- [x] 已完成

* 松散列表一

* 松散列表二

  第二段落属于同一项。

3) 从 3 开始的有序列表
4) 第二项

> 引用第一行
> 引用第二行
>
> - 引用里的列表

> 另一个引用

| 名称 | 状态 | 说明 |
| --- | :---: | ---: |
| nginx | ok | **正常** |
| mysql | down | \`restart\` |

---

${FENCE}go
func main() {
	fmt.Println("a")

	fmt.Println("b")
}
${FENCE}

~~~~text
${FENCE}
nested fence marker

${FENCE}
~~~~

    indented code

    more indented

Plain paragraph with *emphasis*, ~~strike~~, \`code\` and https://autolink.example.com.
Second line of the same paragraph.

<!-- comment
spanning

lines -->

<div align="center">
**raw html block**
</div>

***

- 列表项里的围栏：
  ${FENCE}js
  const a = 1;

  const b = 2;
  ${FENCE}
- 下一项

Final paragraph.
`;

// 必须拒绝拆分（或拒绝跨越）的写法；整段渲染与逐段渲染都要一致。
export const EDGE_CASES = [
  // 列表项里的围栏用顶格 ``` 收尾：顶格行结束了列表项，又开了一个新围栏。
  `Intro paragraph.

1. 步骤一
   ${FENCE}bash
   echo inside
${FENCE}

after unindented closer

more text
`,
  // 定义作用于全文：前面已经输出的段落里的引用要在定义出现后变成链接。
  `Para with [ref link][r1] and footnote[^1].

Another paragraph.

[r1]: https://example.com/ref

[^1]: The footnote.
`,
  // 引用块里的围栏遇空行即结束；HTML 注释跨空行。
  `> ${FENCE}
> quoted code

after quote

<!-- a

b -->

tail
`,
  // 到空行结束的 HTML 块里的围栏标记只是原样 HTML；缩进代码块之后的空列表项。
  `<div>
${FENCE}
</div>

after div

${FENCE}
real code

still code
${FENCE}

    indented

-
-
`,
];

// 生成约 targetBytes 字节的长回复：由多段互不相同的 LLM_ANSWER 片段拼成，块数随长度增长。
export function buildLongAnswer(targetBytes: number): string {
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < targetBytes; i++) {
    const part = `### 第 ${i} 节\n\n${LLM_ANSWER.split("nginx").join(`svc-${i}`)}\n`;
    parts.push(part);
    size += part.length;
  }
  return parts.join("");
}
