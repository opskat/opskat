import type { ComponentType, RefObject } from "react";
import { PluginKey } from "@tiptap/pm/state";
import { ReactRenderer } from "@tiptap/react";
import type { SuggestionKeyDownProps, SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";
import tippy, { type Instance } from "tippy.js";

/** 候选列表暴露给输入框的接口。 */
export interface SuggestionListRef {
  /** 有候选项可选。没有时方向键和 Enter 不归列表管，Enter 照常发送。 */
  hasItems: boolean;
  onKeyDown: (props: { event: KeyboardEvent }) => boolean;
}

/** 当前打开的候选弹窗；没有打开时为 null。 */
export type OpenSuggestionRef = RefObject<ReactRenderer<SuggestionListRef> | null>;

function createClientRect(left: number, top: number, right: number, bottom: number): DOMRect {
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return {
    x: left,
    y: top,
    width,
    height,
    left,
    top,
    right,
    bottom,
    toJSON: () => ({ x: left, y: top, width, height, left, top, right, bottom }),
  } as DOMRect;
}

function fallbackSuggestionClientRect(props: SuggestionProps<unknown>): DOMRect {
  const docSize = props.editor.state.doc.content.size;
  const from = Math.max(0, Math.min(props.range.from, docSize));
  const to = Math.max(from, Math.min(props.range.to, docSize));

  try {
    const start = props.editor.view.coordsAtPos(from);
    const end = props.editor.view.coordsAtPos(to);
    return createClientRect(
      Math.min(start.left, end.left),
      Math.min(start.top, end.top),
      Math.max(start.right, end.right),
      Math.max(start.bottom, end.bottom)
    );
  } catch {
    return createClientRect(0, 0, 0, 0);
  }
}

function suggestionReferenceClientRect<TItem>(props: SuggestionProps<TItem>) {
  return () => props.clientRect?.() ?? fallbackSuggestionClientRect(props as SuggestionProps<unknown>);
}

function createSuggestionPopup<TItem>(props: SuggestionProps<TItem>, content: Element): Instance {
  const [popup] = tippy("body", {
    getReferenceClientRect: suggestionReferenceClientRect(props),
    appendTo: () => document.body,
    content,
    showOnCreate: true,
    interactive: true,
    trigger: "manual",
    hideOnClick: false,
    // 箭头已由 .tippy-box[data-theme~="ai-suggestion"] 的 CSS 隐藏，勿再设 arrow:false：
    // 它会拖慢 tippy 在 jsdom 里的弹层出现时机，使 mention/snippet 弹层测试
    // 间歇性撞上 waitFor(1000ms) 超时（PR #291 回归）。
    theme: "ai-suggestion",
    // Side-assistant input sits at the bottom; flip up first so the list stays on screen.
    placement: "top-start",
    offset: [0, 8],
    zIndex: 80,
    popperOptions: {
      strategy: "fixed",
      modifiers: [
        { name: "flip", options: { fallbackPlacements: ["bottom-start", "top-end"] } },
        { name: "preventOverflow", options: { padding: 8 } },
      ],
    },
  });
  return popup;
}

/** 候选弹窗的开关与按键处理，@ 提及和 / 片段共用。 */
export function createSuggestionRender<TItem, TListProps extends object>({
  pluginKey,
  list,
  openRef,
  toListProps,
}: {
  pluginKey: PluginKey;
  list: ComponentType<TListProps>;
  openRef: OpenSuggestionRef;
  toListProps: (props: SuggestionProps<TItem>) => Omit<TListProps, "ref">;
}): NonNullable<SuggestionOptions<TItem>["render"]> {
  return () => {
    let component: ReactRenderer<SuggestionListRef> | null = null;
    let popup: Instance | null = null;
    const close = () => {
      popup?.destroy();
      component?.destroy();
      popup = null;
      component = null;
      openRef.current = null;
    };
    return {
      onStart: (props) => {
        close();
        // 候选项是异步取的，取到时触发符可能已经删掉或离开，onExit 早已跑过，这时不能再弹出来。
        if (props.editor.isDestroyed || !pluginKey.getState(props.editor.state)?.active) return;
        component = new ReactRenderer(list, { props: toListProps(props), editor: props.editor });
        openRef.current = component;
        popup = createSuggestionPopup(props, component.element);
      },
      onUpdate: (props) => {
        component?.updateProps(toListProps(props));
        popup?.setProps({ getReferenceClientRect: suggestionReferenceClientRect(props) });
      },
      onKeyDown: ({ event }: SuggestionKeyDownProps) => {
        if (!component) return false;
        if (event.key === "Escape") {
          close();
          return true;
        }
        return component.ref?.onKeyDown({ event }) ?? false;
      },
      onExit: close,
    };
  };
}
