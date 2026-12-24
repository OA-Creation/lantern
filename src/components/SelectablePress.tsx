import type { ReactNode } from "react";

/**
 * A row that can be pressed and whose words can also be selected. A `<button>`
 * cannot be both: WebKit selects nothing inside one, and `index.css` turns
 * selection off in controls under a finger. A press that selected words does
 * not also open the row.
 */
export default function SelectablePress({ onPress, className = "", children }: {
  onPress: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={(event) => {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        onPress();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onPress();
      }}
      className={`selectable-press cursor-pointer ${className}`}
    >
      {children}
    </div>
  );
}
