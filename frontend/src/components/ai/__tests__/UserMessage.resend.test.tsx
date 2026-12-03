import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import { UserMessage } from "../UserMessage";
import type { ChatMessage } from "@/stores/aiStore";

const resendButtonName = /ai\.resendMessage|重发消息|Resend message/i;

describe("UserMessage resend action", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.setItem("language", "zh-CN");
  });

  it("renders the resend button when onResend and index are provided and invokes onResend", async () => {
    const user = userEvent.setup();
    const onResend = vi.fn();
    const msg: ChatMessage = {
      role: "user",
      content: "检查磁盘空间",
      blocks: [],
    };

    render(<UserMessage msg={msg} index={3} onResend={onResend} />);

    const resendBtn = screen.getByRole("button", { name: resendButtonName });
    expect(resendBtn).toBeInTheDocument();

    await user.click(resendBtn);
    expect(onResend).toHaveBeenCalledTimes(1);
    expect(onResend).toHaveBeenCalledWith(3, msg);
  });

  it("omits the resend button when onResend is not provided", () => {
    const msg: ChatMessage = {
      role: "user",
      content: "检查磁盘空间",
      blocks: [],
    };

    render(<UserMessage msg={msg} index={0} />);
    expect(screen.queryByRole("button", { name: resendButtonName })).toBeNull();
  });
});
