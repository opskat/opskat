import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ApprovalBlock } from "../components/approval/ApprovalBlock";
import type { ContentBlock } from "../stores/aiStore";
import { RespondAIApproval } from "../../wailsjs/go/ai/AI";

function cpBlock(): ContentBlock {
  return {
    type: "approval",
    status: "pending_confirm",
    confirmId: "confirm-1",
    approvalKind: "single",
    approvalItems: [
      {
        type: "cp",
        asset_id: 1,
        asset_name: "web-01",
        command: "/etc/cron.d/backup",
        detail: "upload /tmp/payload → /etc/cron.d/backup",
      },
    ],
  } as ContentBlock;
}

// 一条递归/通配 cp 展开出的批量审批项：每条都是独立主体（D17），detail 是这次传输
// 唯一携带"两端基点"的地方（checkAccessBatch 给每条都填了同一句 "cp src → dst"）。
function batchItems(n: number, detail?: string) {
  return Array.from({ length: n }, (_, i) => ({
    type: "cp",
    asset_id: (i % 2) + 1,
    asset_name: i % 2 === 0 ? "web-01" : "s3-prod",
    command: `/var/log/app-${i}.log`,
    detail,
  }));
}

function renderApproval(overrides: Partial<ContentBlock>) {
  const block: ContentBlock = {
    type: "approval",
    status: "pending_confirm",
    confirmId: "confirm-1",
    approvalKind: "single",
    approvalItems: [],
    ...overrides,
  } as ContentBlock;
  render(<ApprovalBlock block={block} />);
}

describe("ApprovalBlock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("命令和展开详情可选中复制，但 summary 仍不可选", () => {
    render(<ApprovalBlock block={cpBlock()} />);

    expect(screen.getByTestId("ai-approval-command")).toHaveClass("select-text");
    const summary = screen.getByText("ai.approvalTransferDetail");
    expect(summary).toHaveClass("select-none");
    expect(screen.getByText(/upload \/tmp\/payload/)).toHaveClass("select-text");
  });

  it("labels a put_asset / put_group detail as what will be saved, not as a transfer", () => {
    render(
      <ApprovalBlock
        block={
          {
            type: "approval",
            status: "pending_confirm",
            confirmId: "confirm-1",
            approvalKind: "once",
            approvalItems: [
              {
                type: "update",
                asset_id: 1,
                asset_name: "mock-ssh",
                command: 'update asset "mock-ssh" (type=ssh)',
                detail: '{"description":"web tier","operation":"update"}',
              },
            ],
          } as ContentBlock
        }
      />
    );

    expect(screen.getByText("ai.approvalDataWriteDetail")).toBeInTheDocument();
    expect(screen.queryByText("ai.approvalTransferDetail")).not.toBeInTheDocument();
  });

  it("renders a cp approval with its remote path as the subject", () => {
    render(<ApprovalBlock block={cpBlock()} />);

    expect(screen.getByText("ai.approvalType.cp")).toBeInTheDocument();
    expect(screen.getByText("web-01")).toBeInTheDocument();
    expect(screen.getByText("/etc/cron.d/backup")).toBeInTheDocument();
  });

  it("shows the transfer detail so the local side is visible too", () => {
    render(<ApprovalBlock block={cpBlock()} />);

    expect(screen.getByText(/upload \/tmp\/payload/)).toBeInTheDocument();
  });

  it("删除审批不提供「全部允许」——删除不可 grant", () => {
    renderApproval({
      approvalKind: "delete",
      approvalItems: [{ type: "delete", asset_id: 1, asset_name: "web-9", command: 'delete asset "web-9" (type=ssh)' }],
    });

    expect(screen.getByTestId("ai-approval-block")).toHaveAttribute("data-approval-kind", "delete");
    // 「记住」开关是通往 allowAll 的唯一入口，删除审批必须没有它
    expect(screen.queryByTestId("ai-approval-remember")).not.toBeInTheDocument();
    expect(screen.queryByText(/allow all|全部允许/i)).not.toBeInTheDocument();
  });

  it("普通命令审批（kind=single）显示「记住」入口", () => {
    // 与上一条的否定断言配对：若有人把渲染条件误改窄成只剩 local_tool，
    // 这条会先变红——上一条本来就断言它不存在，单靠它捕不住这个回归。
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "exec", asset_id: 1, asset_name: "web-1", command: "ls -la" }],
    });

    expect(screen.getByTestId("ai-approval-remember")).toBeInTheDocument();
  });

  it("未修改 remember pattern 时不伪造 edited_items，保留后端的系统主体收窄", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "oss", asset_id: 1, asset_name: "s3-prod", command: "object.read mybucket/secrets*" }],
    });

    fireEvent.click(screen.getByTestId("ai-approval-remember"));
    fireEvent.click(screen.getByTestId("ai-approval-allow-all"));

    const response = vi.mocked(RespondAIApproval).mock.calls[0]?.[1];
    expect(response?.decision).toBe("allowAll");
    expect(response?.edited_items).toBeUndefined();
  });

  it("实际修改 remember pattern 时仍发送完整 edited_items", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "oss", asset_id: 1, asset_name: "s3-prod", command: "object.read mybucket/secrets*" }],
    });

    fireEvent.click(screen.getByTestId("ai-approval-remember"));
    fireEvent.change(screen.getByPlaceholderText("opsctlApproval.patternPlaceholder"), {
      target: { value: "object.read mybucket/safe/*" },
    });
    fireEvent.click(screen.getByTestId("ai-approval-allow-all"));

    const response = vi.mocked(RespondAIApproval).mock.calls[0]?.[1];
    expect(response?.edited_items).toHaveLength(1);
    expect(response?.edited_items?.[0].command).toBe("object.read mybucket/safe/*");
  });

  it("扩展审批（kind=single 带 action/resource）显示动作、资源，请求详情可折叠", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [
        {
          type: "acme-store",
          asset_id: 1,
          asset_name: "s3-prod",
          command: "list_objects --bucket=prod",
          action: "object.write",
          resource: "prod-bucket",
          detail: '{\n  "tool": "list_objects",\n  "args": {\n    "bucket": "prod"\n  }\n}',
        },
      ],
    });

    expect(screen.getByText("object.write")).toBeInTheDocument();
    expect(screen.getByText("prod-bucket")).toBeInTheDocument();
    // 请求详情走既有的 <details> 折叠机制，摘要用专门的文案，不是传输/删除的文案。
    const summary = screen.getByText("ai.approvalRequestDetail");
    expect(summary.closest("details")).not.toBeNull();
    expect(screen.getByTestId("approval-tool")).toHaveTextContent("list_objects");
    expect(screen.getByTestId("approval-arg-bucket")).toHaveTextContent("prod");
  });

  describe("分类过的扩展审批：「记住」编辑的是落库的 action:resource", () => {
    const classified = {
      type: "esverify",
      asset_id: 3,
      asset_name: "es-logs",
      command: "request --body='' --method=DELETE --path=/logs-app",
      action: "delete",
      resource: "logs-app",
      remember_pattern: "delete:logs-app",
    };

    it("预填 remember_pattern 而不是命令串", () => {
      renderApproval({ approvalKind: "single", approvalItems: [classified] });

      fireEvent.click(screen.getByTestId("ai-approval-remember"));

      expect(screen.getByTestId("approval-remember-pattern")).toHaveValue("delete:logs-app");
    });

    it("修改后的 action:resource-glob 原样作为 edited_items 发回", () => {
      renderApproval({ approvalKind: "single", approvalItems: [classified] });

      fireEvent.click(screen.getByTestId("ai-approval-remember"));
      fireEvent.change(screen.getByTestId("approval-remember-pattern"), { target: { value: "delete:logs-*" } });
      fireEvent.click(screen.getByTestId("ai-approval-allow-all"));

      const response = vi.mocked(RespondAIApproval).mock.calls[0]?.[1];
      expect(response?.decision).toBe("allowAll");
      expect(response?.edited_items?.[0].command).toBe("delete:logs-*");
    });

    it("未修改直接「记住并允许」不伪造 edited_items", () => {
      renderApproval({ approvalKind: "single", approvalItems: [classified] });

      fireEvent.click(screen.getByTestId("ai-approval-remember"));
      fireEvent.click(screen.getByTestId("ai-approval-allow-all"));

      const response = vi.mocked(RespondAIApproval).mock.calls[0]?.[1];
      expect(response?.decision).toBe("allowAll");
      expect(response?.edited_items).toBeUndefined();
    });

    it("去掉或改动动作时提示错误且不能提交", () => {
      renderApproval({ approvalKind: "single", approvalItems: [classified] });

      fireEvent.click(screen.getByTestId("ai-approval-remember"));
      fireEvent.change(screen.getByTestId("approval-remember-pattern"), { target: { value: "*" } });

      expect(screen.getByTestId("approval-remember-pattern-error")).toHaveTextContent(
        "opsctlApproval.classificationPatternActionRequired"
      );
      expect(screen.getByTestId("ai-approval-allow-all")).toBeDisabled();
      fireEvent.click(screen.getByTestId("ai-approval-allow-all"));
      expect(RespondAIApproval).not.toHaveBeenCalled();
    });
  });

  it("普通命令（无 action/resource）不显示动作/资源行", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "exec", asset_id: 1, asset_name: "web-1", command: "ls -la" }],
    });

    expect(screen.queryByText("ai.approvalActionLabel")).not.toBeInTheDocument();
    expect(screen.queryByText("ai.approvalResourceLabel")).not.toBeInTheDocument();
  });

  it("oss 审批项有自己的徽章图标，不回落到通用的终端图标", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "oss", asset_id: 1, asset_name: "s3-prod", command: "object.read mybucket/logs/" }],
    });

    const badge = screen.getByText("ai.approvalType.oss").closest("span");
    expect(badge).not.toBeNull();
    const svg = badge!.querySelector("svg");
    expect(svg).not.toBeNull();
    // lucide-react 图标统一带 "lucide-<kebab-name>" class；OSS 复用的是 S3 品牌图标（Iconify），
    // 不是这套 lucide 图标里的任何一个，因此不该带这个 class —— 这与它没有落到 Terminal 兜底是同一件事。
    expect(svg!.getAttribute("class") || "").not.toMatch(/lucide/);
  });

  it("删除分组的审批项在徽标行也要显示分组名（没有 asset_name，只有 group_name）", () => {
    renderApproval({
      approvalKind: "delete",
      approvalItems: [
        {
          type: "delete",
          asset_id: 0,
          asset_name: "",
          group_id: 7,
          group_name: "生产环境",
          command: 'delete group "生产环境" (assets move to ungrouped)',
        },
      ],
    });

    // "生产环境" 只在命令文本里出现是不够的——徽标行必须也能查到（同一个名字在文档里出现两次也没关系，
    // getAllByText 至少要命中一次；这里直接用 getByText 加上 selector 限定徽标行更精确会更啰嗦，
    // 用 getAllByText 更贴近"徽标行是否显示得出名字"这个问题本身）。
    const matches = screen.getAllByText("生产环境");
    expect(matches.length).toBeGreaterThanOrEqual(1);
  });

  it("删除审批的不可逆警告无需展开即可见", () => {
    renderApproval({
      approvalKind: "delete",
      approvalItems: [
        {
          type: "delete",
          asset_id: 1,
          asset_name: "web-9",
          command: 'delete asset "web-9" (type=ssh)',
          detail: "此操作不可撤销，连接会被断开。",
        },
      ],
    });

    // 不做任何点击/展开操作，警告文本必须直接可见——藏在一次点击之后就等于没警告。
    expect(screen.getByText("此操作不可撤销，连接会被断开。")).toBeVisible();
  });
});

// 递归/通配 cp 一次性送来上百条 ApprovalItem，原样铺开没法读——超过 10 条时折叠为一行
// 摘要（条数 + 两端基点），展开后仍是全部具体主体。折叠只是呈现，批的还是那 N 条主体（D17），
// 因此只对 kind=batch 生效——grant 的每条都要能编辑，折叠会让人够不着编辑框。
describe("ApprovalBlock 批量审批折叠（kind=batch，D17）", () => {
  it("恰好 10 条不折叠：全部主体直接可见，没有折叠摘要", () => {
    renderApproval({ approvalKind: "batch", approvalItems: batchItems(10) });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getByText("/var/log/app-0.log")).toBeVisible();
    expect(screen.getByText("/var/log/app-9.log")).toBeVisible();
  });

  it("11 条时折叠为一行摘要（含条数与两端基点），具体主体默认不可见", () => {
    renderApproval({
      approvalKind: "batch",
      approvalItems: batchItems(11, "cp web-01:/var/log → s3-prod:/bucket/logs/"),
    });

    const summary = screen.getByTestId("ai-approval-batch-summary");
    expect(summary).toHaveAttribute("data-count", "11");
    expect(summary.textContent).toContain("cp web-01:/var/log → s3-prod:/bucket/logs/");
    expect(screen.getByText("/var/log/app-0.log")).not.toBeVisible();
  });

  it("展开折叠摘要后，11 条具体主体全部可见——折叠只是呈现，不是新的授权范围（D17）", () => {
    renderApproval({
      approvalKind: "batch",
      approvalItems: batchItems(11, "cp web-01:/var/log → s3-prod:/bucket/logs/"),
    });

    fireEvent.click(screen.getByTestId("ai-approval-batch-summary"));

    for (let i = 0; i < 11; i++) {
      expect(screen.getByText(`/var/log/app-${i}.log`)).toBeVisible();
    }
  });

  it("200 条（D19 上限）同样折叠，展开后 200 条全部可见，一条不少", () => {
    renderApproval({
      approvalKind: "batch",
      approvalItems: batchItems(200, "cp web-01:/var/log → s3-prod:/bucket/logs/"),
    });

    const summary = screen.getByTestId("ai-approval-batch-summary");
    expect(summary).toHaveAttribute("data-count", "200");

    fireEvent.click(summary);
    expect(screen.getByText("/var/log/app-0.log")).toBeVisible();
    expect(screen.getByText("/var/log/app-199.log")).toBeVisible();
  });

  it("1 条批量审批不折叠", () => {
    renderApproval({ approvalKind: "batch", approvalItems: batchItems(1) });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getByText("/var/log/app-0.log")).toBeVisible();
  });

  it("grant 审批哪怕超过 10 条也不折叠——每条都要能编辑，折叠只对 batch 生效", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      type: "exec",
      asset_id: i + 1,
      asset_name: `web-${i}`,
      command: `cat /var/log/app-${i}.log`,
    }));
    renderApproval({ approvalKind: "grant", approvalItems: items });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getAllByDisplayValue(/cat \/var\/log\/app-/)).toHaveLength(12);
  });

  // batch_exec（exec/sql/redis/mongo 混合批）同样是 kind=batch，但 tool_handler_batch.go
  // 建 item 时不填 Detail——它的条目分属不同资产/工具，没有 cp 那种"两端基点"可摘要。
  // 折叠是为 cp 设计的：collapse 掉一句读不出内容的"N 项已折叠"，Approve 按钮却还活着，
  // 比展示 11 条异构命令更危险。detail 是 payload 里现成的、可靠的判据（cp 每条都填
  // 同一句非空摘要，batch_exec 从不填）——不新增字段，只是不再对没有它的 batch 折叠。
  it("batch_exec 没有 detail 摘要，超过 10 条也不折叠——各条目没有可摘要的共同点", () => {
    const items = Array.from({ length: 11 }, (_, i) => ({
      type: i % 2 === 0 ? "exec" : "sql",
      asset_id: i + 1,
      asset_name: `web-${i}`,
      command: `do something ${i}`,
    }));
    renderApproval({ approvalKind: "batch", approvalItems: items });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getByText("do something 0")).toBeVisible();
    expect(screen.getByText("do something 10")).toBeVisible();
  });

  it.each([
    ["GET /api/search", "opsctlApproval.genericHttp"],
    ["secret:token", "opsctlApproval.genericSecret"],
    ["aws s3 ls", "opsctlApproval.genericCommand"],
    // 只是以 "secret:" 开头的命令仍是命令（后端按执行方式判定），不能标成取值。
    ["secret:x; rm -rf /", "opsctlApproval.genericCommand"],
  ])("通用资产审批按匹配对象标出操作类型并常驻显示目标：%s", (command, label) => {
    renderApproval({
      approvalItems: [
        {
          type: "generic",
          asset_id: 3,
          asset_name: "grafana-prod",
          command,
          detail: "HTTP request: GET https://grafana.internal:3000/api/search",
        },
      ],
    });
    expect(screen.getByTestId("approval-type-badge")).toHaveTextContent(label);
    expect(screen.getByText("ai.approvalGenericTarget")).toBeVisible();
    expect(screen.getByText(/https:\/\/grafana\.internal:3000/)).toBeVisible();
  });

  // 通用资产的目标地址对批量审批同样必须可见（spec「策略、审批与审计」）；各条目标不同，
  // 不能被当成 cp 那种"每条共享同一句摘要"折叠起来。
  it("批量审批里通用资产条目常驻显示各自的目标，目标各异时超过 10 条也不折叠", () => {
    const items = Array.from({ length: 11 }, (_, i) => ({
      type: "generic",
      asset_id: i + 1,
      asset_name: `grafana-${i}`,
      command: `GET /api/${i}`,
      detail: `HTTP request: GET https://grafana-${i}.internal/api/${i}`,
    }));
    renderApproval({ approvalKind: "batch", approvalItems: items });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getByText(/https:\/\/grafana-0\.internal\/api\/0/)).toBeVisible();
    expect(screen.getByText(/https:\/\/grafana-10\.internal\/api\/10/)).toBeVisible();
  });

  // 命令方式的通用资产每条的 detail 都是同一句（"Local command via <shell>"），但它说的是
  // 这一条用什么执行，不是整批的摘要：各条命令不同，折叠了就是让人对着看不见的命令点批准。
  it("批量审批里命令方式的通用资产条目 detail 相同也不折叠，逐条显示命令", () => {
    const items = Array.from({ length: 11 }, (_, i) => ({
      type: "generic",
      asset_id: 1,
      asset_name: "runner",
      command: `systemctl restart svc-${i}`,
      detail: "Local command via /bin/zsh",
    }));
    renderApproval({ approvalKind: "batch", approvalItems: items });

    expect(screen.queryByTestId("ai-approval-batch-summary")).not.toBeInTheDocument();
    expect(screen.getByText("systemctl restart svc-0")).toBeVisible();
    expect(screen.getByText("systemctl restart svc-10")).toBeVisible();
  });

  it("扩展审批列出动作与全部资源，记住预填取后端规则", () => {
    renderApproval({
      approvalItems: [
        {
          type: "esverify",
          asset_id: 3,
          asset_name: "es-logs",
          command: "request --method=DELETE",
          action: "delete",
          resources: ["logs-a", "logs-b"],
          remember_pattern: "delete:logs-*",
        },
      ],
    });

    expect(screen.getByText("delete")).toBeInTheDocument();
    expect(screen.getAllByTestId("approval-resource").map((el) => el.textContent)).toEqual(["logs-a", "logs-b"]);
    fireEvent.click(screen.getByTestId("ai-approval-remember"));
    expect(screen.getByTestId("approval-remember-pattern")).toHaveValue("delete:logs-*");
  });

  it("超长参数值截断显示并标出总大小，可展开看全文", () => {
    const body = "y".repeat(3000) + "TAIL-MARKER";
    renderApproval({
      approvalItems: [
        {
          type: "esverify",
          asset_id: 3,
          asset_name: "es-logs",
          command: "request --method=POST",
          action: "write",
          resource: "logs-a",
          resources: ["logs-a"],
          remember_pattern: "write:logs-a",
          detail: JSON.stringify({ tool: "request", args: { body } }, null, 2),
        },
      ],
    });

    expect(screen.getByTestId("approval-arg-body").textContent).not.toContain("TAIL-MARKER");
    // 全局 t 丢掉插值参数，大小数值在 OpsctlApprovalDialogExtension 里断言。
    expect(screen.getByTestId("approval-arg-body-size")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("approval-arg-body-toggle"));
    expect(screen.getByTestId("approval-arg-body").textContent).toBe(body);
  });
});

describe("ApprovalBlock 可读性（规格 04）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("命令是正文色且不小于 12px，目标资产与命令同级可见", () => {
    render(<ApprovalBlock block={cpBlock()} />);
    const cmd = screen.getByTestId("ai-approval-command");
    expect(cmd.className).not.toMatch(/text-muted-foreground/);
    expect(cmd.className).toMatch(/text-xs|text-\[1[2-9]px\]/);
    expect(screen.getByText("web-01").className).toMatch(/text-xs|text-\[1[2-9]px\]/);
  });

  it("徽标显示翻译名而不是大写类型名，且不小于 11px", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [{ type: "sql", asset_id: 1, asset_name: "db", command: "select 1" }],
    });
    const badge = screen.getByTestId("approval-type-badge");
    expect(badge).toHaveTextContent("ai.approvalType.sql");
    expect(badge.className).not.toMatch(/text-\[(8|9|10)px\]/);
  });

  it("批量项的命令、资产、徽标同样满足", () => {
    renderApproval({ approvalKind: "batch", approvalItems: batchItems(2) });
    const badge = screen.getAllByTestId("approval-type-badge")[0];
    expect(badge).toHaveTextContent("ai.approvalType.cp");
    expect(badge.className).not.toMatch(/text-\[(8|9|10)px\]/);
    const cmd = screen.getByText("/var/log/app-0.log");
    expect(cmd.className).not.toMatch(/text-muted-foreground|text-\[(8|9|10|11)px\]/);
    expect(screen.getAllByText("web-01")[0].className).not.toMatch(/text-\[(8|9|10)px\]/);
  });

  it("按钮文案为 拒绝 / 记住并允许 / 仅本次允许", () => {
    render(
      <ApprovalBlock
        block={
          {
            ...cpBlock(),
            approvalItems: [{ type: "exec", asset_id: 1, asset_name: "w", command: "ls" }],
          } as ContentBlock
        }
      />
    );
    expect(screen.getByTestId("ai-approval-deny")).toHaveTextContent("ai.approvalDeny");
    expect(screen.getByTestId("ai-approval-remember")).toHaveTextContent("ai.approvalRememberAndAllow");
    expect(screen.getByTestId("ai-approval-allow")).toHaveTextContent("ai.approvalAllowOnce");
  });
});

describe("ApprovalBlock 未命中放行规则的子命令诊断", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("单条审批携带 unmatched_sub_cmds 时展示标题与可选中的等宽子命令标签", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [
        {
          type: "exec",
          asset_id: 1,
          asset_name: "web-1",
          command: "ls -la && rm -rf /tmp/cache && chmod 777 /app",
          unmatched_sub_cmds: ["rm -rf /tmp/cache", "chmod 777 /app"],
        },
      ],
    });

    const diag = screen.getByTestId("ai-approval-unmatched-subcmds");
    expect(diag).toHaveTextContent("ai.approvalUnmatchedSubCmds");
    const firstPill = screen.getByText("rm -rf /tmp/cache");
    const secondPill = screen.getByText("chmod 777 /app");
    expect(firstPill).toHaveClass("select-text", "font-mono");
    expect(secondPill).toHaveClass("select-text", "font-mono");
  });

  it("批量审批只对携带 unmatched_sub_cmds 的条目展示诊断块", () => {
    renderApproval({
      approvalKind: "batch",
      approvalItems: [
        {
          type: "exec",
          asset_id: 1,
          asset_name: "web-1",
          command: "uptime && systemctl restart nginx",
          unmatched_sub_cmds: ["systemctl restart nginx"],
        },
        {
          type: "exec",
          asset_id: 2,
          asset_name: "web-2",
          command: "cat /etc/hosts",
        },
      ],
    });

    const blocks = screen.getAllByTestId("ai-approval-unmatched-subcmds");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveTextContent("systemctl restart nginx");
  });

  it("无 unmatched_sub_cmds 或为空数组时不渲染诊断块", () => {
    renderApproval({
      approvalKind: "single",
      approvalItems: [
        {
          type: "exec",
          asset_id: 1,
          asset_name: "web-1",
          command: "ls -la",
          unmatched_sub_cmds: [],
        },
      ],
    });

    expect(screen.queryByTestId("ai-approval-unmatched-subcmds")).not.toBeInTheDocument();
  });
});
