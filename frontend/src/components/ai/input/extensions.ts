import { Extension } from "@tiptap/core";
import Mention from "@tiptap/extension-mention";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion from "@tiptap/suggestion";
import { useSnippetStore } from "@/stores/snippetStore";
import { ListSnippets } from "../../../../wailsjs/go/extension/Extension";
import { snippet_svc } from "../../../../wailsjs/go/models";
import { MentionList, type MentionItem, type MentionListProps } from "../MentionList";
import {
  SnippetSuggestionList,
  type SnippetSuggestionItem,
  type SnippetSuggestionListProps,
} from "../SnippetSuggestionList";
import { createSuggestionRender, type OpenSuggestionRef } from "./suggestionPopup";

const ContextMention = Mention.extend({
  addAttributes() {
    const parentAttributes = this.parent?.() ?? {};
    return {
      ...parentAttributes,
      kind: {
        default: "asset",
      },
      database: {
        default: null,
      },
      table: {
        default: null,
      },
      driver: {
        default: null,
      },
    };
  },
});

function firstLine(s: string): string {
  const index = s.indexOf("\n");
  return index === -1 ? s.trim() : s.slice(0, index).trim();
}

export function createMentionExtension(openRef: OpenSuggestionRef) {
  const pluginKey = new PluginKey("mentionSuggestion");
  return ContextMention.configure({
    HTMLAttributes: {
      class: "ai-mention inline-flex items-center rounded bg-primary/10 text-primary px-1 py-0.5 text-xs font-medium",
    },
    renderLabel: ({ node }) => `@${node.attrs.label}`,
    deleteTriggerWithBackspace: true,
    suggestion: {
      pluginKey,
      // Default prefixes are only space/start-of-line. Chinese input usually has no
      // space before @ ("查一下@web"), so allow the trigger after any character.
      allowedPrefixes: null,
      items: () => [] as MentionItem[],
      render: createSuggestionRender<MentionItem, MentionListProps>({
        pluginKey,
        list: MentionList,
        openRef,
        toListProps: (props) => ({
          query: props.query,
          command: (item) => {
            props.command({
              id: String(item.id),
              label: item.label,
              kind: item.kind,
              database: item.database,
              table: item.table,
              driver: item.driver,
            } as unknown as MentionItem);
          },
        }),
      }),
    },
  });
}

export function createSnippetSuggestionExtension(openRef: OpenSuggestionRef) {
  const pluginKey = new PluginKey("snippetSuggestion");
  return Extension.create({
    name: "snippetSuggestion",
    addProseMirrorPlugins() {
      let lastTotal = 0;
      return [
        Suggestion<SnippetSuggestionItem>({
          editor: this.editor,
          pluginKey,
          char: "/",
          command: ({ editor, range, props }) => {
            editor.chain().focus().deleteRange(range).insertContent(props.content).run();
            useSnippetStore.getState().recordUse(props.id);
          },
          items: async ({ query }) => {
            try {
              const req = new snippet_svc.ListReq({
                categories: ["prompt"],
                keyword: "",
                limit: 0,
                offset: 0,
                orderBy: "",
              });
              const all = await ListSnippets(req);
              const list: SnippetSuggestionItem[] = (all ?? []).map((snippet) => ({
                id: snippet.ID,
                name: snippet.Name,
                preview: firstLine(snippet.Content ?? "").slice(0, 80),
                content: snippet.Content ?? "",
                readOnly: (snippet.Source ?? "").startsWith("ext:"),
              }));
              lastTotal = list.length;
              const q = query.toLowerCase();
              const filtered = q
                ? list.filter((item) => item.name.toLowerCase().includes(q) || item.preview.toLowerCase().includes(q))
                : list;
              return filtered.slice(0, 20);
            } catch {
              return [];
            }
          },
          render: createSuggestionRender<SnippetSuggestionItem, SnippetSuggestionListProps>({
            pluginKey,
            list: SnippetSuggestionList,
            openRef,
            toListProps: (props) => ({
              items: props.items,
              totalAvailable: lastTotal,
              command: props.command,
            }),
          }),
        }),
      ];
    },
  });
}
