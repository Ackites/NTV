// Rendered Markdown document: wraps nsh/base's native TextView with NTV's theme tokens,
// compact embedded-card typography, and safe http(s) link opening.
import { openUrl } from "nsh";
import {
  type MarkdownOptions,
  TextView,
  type TextViewClasses,
  type TextViewLinkPressEvent,
} from "nsh/base";
import { GAP } from "./spacing";

/** CommonMark + GFM options suited for release notes and documentation: no LaTeX math parsing so literal `$` stays untouched. */
export const MARKDOWN_OPTIONS: MarkdownOptions = {
  math: false,
  html: true,
  alerts: true,
  links: true,
  images: true,
  preserveLineBreaks: true,
};

/**
 * Theme-tokenized part styles aligning TextView with NTV's Card surface in both dark and light appearances.
 * Note: in NTV's dark palette `muted` equals `card` (#1b1c21), so code surfaces and table headers use `secondary`
 * (#26272d dark / #e5e5ea light), and links use `highlight` rather than neutral monochrome `primary`.
 */
const MARKDOWN_CLASSES: TextViewClasses = {
  root: "min-w-0 gap-3 text-[15px] leading-6 text-foreground",
  heading: "font-bold text-foreground",
  heading1: "text-[20px] leading-[26px]",
  heading2: "text-[18px] leading-[24px]",
  heading3: "text-[16px] leading-[22px] font-semibold",
  heading4: "text-[15px] leading-[21px] font-semibold",
  heading5: "text-[14px] leading-5 font-semibold text-muted-foreground",
  heading6: "text-[13px] leading-5 font-semibold text-muted-foreground",
  strong: "font-semibold text-foreground",
  list: GAP.compact,
  listItemContent: "min-w-0",
  code: "rounded-[4px] bg-secondary text-[13px] text-secondary-foreground font-mono",
  keyboard: "rounded-[4px] border border-border bg-secondary text-[12px] text-secondary-foreground font-mono",
  codeBlock: "rounded-[8px] border border-border bg-secondary text-[13px] leading-5",
  link: "text-highlight underline decoration-highlight/40",
  footnoteReference: "text-highlight",
  rule: "border-t border-border my-2",
  tableHead: "bg-secondary",
  tableHeaderCell: "font-semibold text-foreground",
};

/** Whether `raw` is an http(s) web URL safe to hand to the system browser. */
export function isSafeWebUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const { protocol } = new URL(trimmed);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Whether `text` parses into at least one visible Markdown block (false for empty, whitespace, or HTML-comment-only input). */
export function hasMarkdownContent(text: string): boolean {
  if (!text.trim()) return false;
  return TextView.parse(text, MARKDOWN_OPTIONS).blocks.length > 0;
}

export interface MarkdownProps {
  /** Raw Markdown source (CommonMark + GFM). */
  text: string;
  /** Allows selecting and copying rendered text (defaults to true). */
  selectable?: boolean;
  /** Custom link press handler; when omitted, safe http(s) links open in the system browser. */
  onLinkPress?: (url: string) => void;
  /** Layout-only classes on the root container. */
  class?: string;
}

/** Styled Markdown reader built on nsh/base's TextView. Does not scroll on its own; place inside a scrollable container such as PageBody. */
export function Markdown(props: MarkdownProps) {
  const handleLinkPress = (event: TextViewLinkPressEvent) => {
    if (props.onLinkPress) {
      props.onLinkPress(event.url);
      return;
    }
    if (isSafeWebUrl(event.url)) {
      void openUrl(event.url.trim()).catch(() => {});
    }
  };

  return (
    <TextView
      markdown={props.text}
      options={MARKDOWN_OPTIONS}
      classes={MARKDOWN_CLASSES}
      selectable={props.selectable ?? true}
      links="report"
      onLinkPress={handleLinkPress}
      class={props.class}
    />
  );
}
