import { memo, useEffect, useImperativeHandle, useMemo, useRef, type Ref, type RefObject } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import Paragraph from "@tiptap/extension-paragraph";
import Placeholder from "@tiptap/extension-placeholder";
import Text from "@tiptap/extension-text";
import { buildPastedOpsctlContent, extractContentXml } from "./input/content";
import { createMentionExtension, createSnippetSuggestionExtension } from "./input/extensions";
import type { OpenSuggestionRef } from "./input/suggestionPopup";
import {
  applyInputHistoryMessage,
  getInputHistoryNavigationState,
  shouldContinueInputHistory,
  shouldIgnoreEditorShortcut,
  shouldStartInputHistory,
} from "./input/keyboard";
import { useInputDraftSync } from "./input/useInputDraft";
import type { AIChatInputDraft, AIChatInputHandle, ProseMirrorLikeNode } from "./input/types";

export type { AIChatInputDraft, AIChatInputHandle } from "./input/types";

export interface AIChatInputProps {
  onSubmit: (content: string) => void;
  onEmptyChange?: (empty: boolean) => void;
  onDraftChange?: (draft: AIChatInputDraft) => void;
  onCyclePermissionMode?: () => void;
  onPasteFiles?: (files: File[]) => void;
  /** 允许在文本为空时也能触发提交（例如仅粘贴了图片/文件附件）。 */
  canSubmitWhenEmpty?: boolean;
  sendOnEnter: boolean;
  userMessageHistory?: string[];
  placeholder?: string;
  disabled?: boolean;
  /** 仅用于测试：暴露 TipTap editor 以便测试代码直接操作富文本。 */
  editorRef?: RefObject<Editor | null>;
  ref?: Ref<AIChatInputHandle>;
}

function AIChatInputComponent({
  onSubmit,
  onEmptyChange,
  onDraftChange,
  onCyclePermissionMode,
  onPasteFiles,
  canSubmitWhenEmpty = false,
  sendOnEnter,
  userMessageHistory = [],
  placeholder,
  disabled,
  editorRef,
  ref,
}: AIChatInputProps) {
  const submitRef = useRef(onSubmit);
  const sendOnEnterRef = useRef(sendOnEnter);
  const onEmptyChangeRef = useRef(onEmptyChange);
  const onDraftChangeRef = useRef(onDraftChange);
  const onCyclePermissionModeRef = useRef(onCyclePermissionMode);
  const onPasteFilesRef = useRef(onPasteFiles);
  const canSubmitWhenEmptyRef = useRef(canSubmitWhenEmpty);
  const historyRef = useRef(userMessageHistory);
  const historyIndexRef = useRef(-1);
  const applyingHistoryRef = useRef(false); // 由 onUpdate 消费：只清历史游标，不在别处复位
  const lastIsEmptyRef = useRef<boolean | null>(null);
  const triggerSubmitRef = useRef<() => void>(() => {});
  const openMentionRef: OpenSuggestionRef = useRef(null);
  const openSnippetSuggestionRef: OpenSuggestionRef = useRef(null);
  // The extension factory stores the ref for later suggestion callbacks; it does not read current during render.
  // eslint-disable-next-line react-hooks/refs
  const mentionExtension = useMemo(() => createMentionExtension(openMentionRef), []);
  // The extension factory stores the ref for later suggestion callbacks; it does not read current during render.
  // eslint-disable-next-line react-hooks/refs
  const snippetSuggestionExtension = useMemo(() => createSnippetSuggestionExtension(openSnippetSuggestionRef), []);
  const { scheduleDraftFlush, clearDraftImmediately } = useInputDraftSync(onDraftChangeRef);

  useEffect(() => {
    submitRef.current = onSubmit;
  }, [onSubmit]);

  useEffect(() => {
    sendOnEnterRef.current = sendOnEnter;
  }, [sendOnEnter]);

  useEffect(() => {
    onEmptyChangeRef.current = onEmptyChange;
  }, [onEmptyChange]);

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  useEffect(() => {
    onCyclePermissionModeRef.current = onCyclePermissionMode;
  }, [onCyclePermissionMode]);

  useEffect(() => {
    onPasteFilesRef.current = onPasteFiles;
  }, [onPasteFiles]);

  useEffect(() => {
    canSubmitWhenEmptyRef.current = canSubmitWhenEmpty;
  }, [canSubmitWhenEmpty]);

  useEffect(() => {
    historyRef.current = userMessageHistory;
    historyIndexRef.current = -1;
  }, [userMessageHistory]);

  const editor = useEditor({
    extensions: [
      Document,
      HardBreak,
      Paragraph,
      Text,
      Placeholder.configure({ placeholder: placeholder || "" }),
      mentionExtension,
      snippetSuggestionExtension,
    ],
    editorProps: {
      attributes: {
        class: "ProseMirror min-h-[3rem] max-h-[25vh] overflow-y-auto px-3 pt-3 pb-1 text-sm outline-none resize-none",
        role: "textbox",
        "data-testid": "ai-chat-input",
      },
      handleKeyDown: (view, event) => {
        if (!editor) return false;
        if (shouldIgnoreEditorShortcut(view, event)) return false;

        const shouldSendOnEnter = sendOnEnterRef.current;
        const isEnter = event.key === "Enter";
        const mod = event.ctrlKey || event.metaKey;

        if (
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey
        ) {
          const currentContent = extractContentXml(editor.state.doc as unknown as ProseMirrorLikeNode);
          const nextHistoryState = getInputHistoryNavigationState({
            direction: event.key === "ArrowUp" ? "up" : "down",
            currentText: currentContent,
            historyIndex: historyIndexRef.current,
            userMessageHistory: historyRef.current,
            canStartHistory: shouldStartInputHistory(editor),
            canContinueHistory: shouldContinueInputHistory(editor),
          });

          if (nextHistoryState) {
            event.preventDefault();
            historyIndexRef.current = nextHistoryState.nextHistoryIndex;
            applyingHistoryRef.current = true;
            applyInputHistoryMessage(editor, nextHistoryState.nextMessage);
            return true;
          }
        }

        const openSuggestion = openMentionRef.current ?? openSnippetSuggestionRef.current;
        if (
          event.key === "Tab" &&
          event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !openSuggestion &&
          onCyclePermissionModeRef.current
        ) {
          event.preventDefault();
          onCyclePermissionModeRef.current();
          return true;
        }
        if (isEnter && openSuggestion?.ref?.hasItems) {
          return false;
        }
        if (isEnter && shouldSendOnEnter && !event.shiftKey && !mod) {
          event.preventDefault();
          triggerSubmitRef.current();
          return true;
        }
        if (isEnter && !shouldSendOnEnter && mod) {
          event.preventDefault();
          triggerSubmitRef.current();
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        if (!editor) return false;
        const clipboard = event.clipboardData;
        // Office 复制单元格或段落时，会在文本旁边附一张渲染图：同时有纯文本和 HTML 就当文本粘贴。
        // 网页上复制图片没有纯文本，文件管理器里复制文件没有 HTML，这两种仍按文件处理。
        const isRichText = !!clipboard?.getData("text/plain") && !!clipboard.getData("text/html");
        if (clipboard && !isRichText && onPasteFilesRef.current) {
          const pastedFiles: File[] = [];
          if (clipboard.items && clipboard.items.length > 0) {
            for (const item of Array.from(clipboard.items)) {
              if (item.kind === "file") {
                const file = item.getAsFile();
                if (file) pastedFiles.push(file);
              }
            }
          }
          if (pastedFiles.length === 0 && clipboard.files && clipboard.files.length > 0) {
            pastedFiles.push(...Array.from(clipboard.files));
          }
          if (pastedFiles.length > 0) {
            event.preventDefault();
            onPasteFilesRef.current(pastedFiles);
            return true;
          }
        }
        const text = clipboard?.getData("text/plain") ?? "";
        const content = buildPastedOpsctlContent(text);
        if (!content) return false;
        event.preventDefault();
        editor.chain().focus().insertContent(content).run();
        return true;
      },
    },
    onUpdate: ({ editor: ed }) => {
      if (applyingHistoryRef.current) {
        applyingHistoryRef.current = false;
      } else {
        historyIndexRef.current = -1;
      }

      const isEmpty = ed.isEmpty;
      if (lastIsEmptyRef.current !== isEmpty) {
        lastIsEmptyRef.current = isEmpty;
        onEmptyChangeRef.current?.(isEmpty);
      }

      scheduleDraftFlush(ed);
    },
    editable: !disabled,
  });

  useEffect(() => {
    if (editorRef) editorRef.current = editor ?? null;
    return () => {
      if (editorRef) editorRef.current = null;
    };
  }, [editor, editorRef]);

  useEffect(() => {
    triggerSubmitRef.current = () => {
      if (!editor || disabled || editor.view.composing) return;
      const allowEmpty = canSubmitWhenEmptyRef.current;
      if (editor.isEmpty && !allowEmpty) return;
      const content = editor.isEmpty ? "" : extractContentXml(editor.state.doc as unknown as ProseMirrorLikeNode);
      if (!content.trim() && !allowEmpty) return;

      historyIndexRef.current = -1;
      clearDraftImmediately();
      submitRef.current(content);
      editor.commands.clearContent(true);
    };
  }, [clearDraftImmediately, disabled, editor]);

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor?.commands.focus(),
      clear: () => {
        historyIndexRef.current = -1;
        clearDraftImmediately();
        editor?.commands.clearContent(true);
      },
      isEmpty: () => editor?.isEmpty ?? true,
      submit: () => triggerSubmitRef.current(),
      loadDraft: (draft) => {
        if (!editor) return;
        historyIndexRef.current = -1;
        applyInputHistoryMessage(editor, draft);
      },
    }),
    [clearDraftImmediately, editor]
  );

  return <EditorContent editor={editor} />;
}

export const AIChatInput = memo(AIChatInputComponent) as typeof AIChatInputComponent;
