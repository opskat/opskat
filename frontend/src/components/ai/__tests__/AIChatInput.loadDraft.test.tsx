import { createRef } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { AIChatInput, type AIChatInputHandle } from "../AIChatInput";
import { useAssetStore } from "@/stores/assetStore";

describe("AIChatInput loadDraft and history update notifications", () => {
  beforeEach(() => {
    useAssetStore.setState({
      assets: [{ ID: 42, Name: "prod-db", Type: "mysql", GroupID: 0 }],
      groups: [],
    } as unknown as Parameters<typeof useAssetStore.setState>[0]);
  });

  it("triggers onEmptyChange(false) on loadDraft and allows immediate submit without editing", async () => {
    const onSubmit = vi.fn();
    const onEmptyChange = vi.fn();
    const inputRef = createRef<AIChatInputHandle>();
    const editorRef = { current: null as Editor | null };

    render(
      <AIChatInput
        ref={inputRef}
        editorRef={editorRef}
        onSubmit={onSubmit}
        onEmptyChange={onEmptyChange}
        sendOnEnter={true}
      />
    );
    await waitFor(() => expect(editorRef.current).not.toBeNull());

    act(() => {
      inputRef.current?.loadDraft({ content: "check disk usage" });
    });

    expect(onEmptyChange).toHaveBeenCalledWith(false);

    act(() => {
      inputRef.current?.submit();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("check disk usage");
    expect(onEmptyChange).toHaveBeenLastCalledWith(true);
  });

  it("triggers onEmptyChange on ArrowUp/ArrowDown history navigation while preserving history browsing state", async () => {
    const onSubmit = vi.fn();
    const onEmptyChange = vi.fn();
    const editorRef = { current: null as Editor | null };

    render(
      <AIChatInput
        editorRef={editorRef}
        onSubmit={onSubmit}
        onEmptyChange={onEmptyChange}
        sendOnEnter={true}
        userMessageHistory={["latest prompt", "older prompt"]}
      />
    );
    await waitFor(() => expect(editorRef.current).not.toBeNull());

    const textbox = screen.getByRole("textbox");
    act(() => {
      editorRef.current!.commands.focus("start");
    });

    fireEvent.keyDown(textbox, { key: "ArrowUp", code: "ArrowUp" });
    expect(onEmptyChange).toHaveBeenLastCalledWith(false);
    expect(editorRef.current!.getText()).toBe("latest prompt");

    // Second ArrowUp should continue browsing to the older message instead of resetting historyIndexRef.
    fireEvent.keyDown(textbox, { key: "ArrowUp", code: "ArrowUp" });
    expect(editorRef.current!.getText()).toBe("older prompt");

    // ArrowDown twice returns to empty and notifies onEmptyChange(true).
    fireEvent.keyDown(textbox, { key: "ArrowDown", code: "ArrowDown" });
    expect(editorRef.current!.getText()).toBe("latest prompt");

    fireEvent.keyDown(textbox, { key: "ArrowDown", code: "ArrowDown" });
    expect(editorRef.current!.getText()).toBe("");
    expect(onEmptyChange).toHaveBeenLastCalledWith(true);
  });
});
