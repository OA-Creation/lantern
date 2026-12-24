import type { RefObject } from "react";
import { trapTabKey } from "../focus-trap";
import { useKeyLayer } from "../use-key-layer";

/** While somebody is selected, Escape lets go of them before it closes the panel around the graph. */
export function useLetGo(selected: boolean, stage: RefObject<HTMLElement | null>, letGo: () => void) {
  useKeyLayer(selected, {
    onEscape: letGo,
    // On a phone the graph stands in a sheet, which keeps the keyboard inside.
    onTab: (event) => {
      const sheet = stage.current?.closest<HTMLElement>("[aria-modal='true']");
      if (sheet) trapTabKey(event, sheet);
    },
  });
}
