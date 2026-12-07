import type { HTMLAttributes, ReactNode } from "react";

type BlockTag = "div" | "section" | "ul" | "ol" | "article";

interface BlockProps extends HTMLAttributes<HTMLElement> {
  /** The element to render; a list of rows is a `ul`. */
  as?: BlockTag;
  /** Rows inside are split by a hairline inset 16px from both edges. */
  divided?: boolean;
  children: ReactNode;
}

/**
 * A group of content on a page: the surface ground on the darker page,
 * rounded, no border and no shadow (docs/design/ui.md#grounds). One group, one
 * block; a block never holds another block — a part inside that needs setting
 * apart takes the input ground (`bg-bg-input`). Padding is the caller's: a
 * list of rows usually has none, a card of prose `p-4`.
 */
export default function Block({ as: Tag = "div", divided = false, className = "", children, ...rest }: BlockProps) {
  return (
    <Tag className={`content-block${divided ? " content-block-divided" : ""}${className ? ` ${className}` : ""}`} {...rest}>
      {children}
    </Tag>
  );
}
