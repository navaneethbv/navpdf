import { useEffect } from "react";
import type { ViewerController } from "./controller";
import { useWorkspace } from "../../stores/workspace";
import { boxOutlines, clearOutlines, documentBoxes, drawOutlines } from "./page-boxes";

interface PageView {
  div: HTMLElement;
  id: number;
  viewport: { convertToViewportPoint(x: number, y: number): number[] };
}

/** Draws each page's own art, trim and bleed boxes while the preference is on. */
export function PageBoxesLayer({
  controller,
  container,
}: Readonly<{ controller: ViewerController; container: HTMLElement }>) {
  const revision = useWorkspace((s) => s.revision);
  const documentId = useWorkspace((s) => s.document?.id);
  useEffect(() => {
    const pdf = controller.pdf;
    if (!pdf) return undefined;
    const abort = new AbortController();
    const draw = (view: PageView | undefined) => {
      if (!view?.div) return;
      void documentBoxes(pdf)
        .then((boxes) => {
          if (abort.signal.aborted || controller.pdf !== pdf) return;
          const info = boxes.at(view.id - 1);
          drawOutlines(view.div, info ? boxOutlines(info, view.viewport) : []);
        })
        .catch(() => {
          if (!abort.signal.aborted)
            useWorkspace.getState().set({ error: "The page boxes could not be read." });
        });
    };
    controller.bus.on(
      "pagerendered",
      ({ source }: { source: PageView }) => {
        draw(source);
      },
      {
        signal: abort.signal,
      },
    );
    for (let index = 0; index < pdf.numPages; index++) {
      const view = controller.viewer.getPageView(index) as PageView | undefined;
      if (view?.div.isConnected) draw(view);
    }
    return () => {
      abort.abort();
      clearOutlines(container);
    };
  }, [container, controller, documentId, revision]);
  return null;
}
