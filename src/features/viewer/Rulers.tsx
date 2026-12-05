import { useEffect, useRef, useState } from "react";
import type { ViewerController } from "./controller";
import { useWorkspace } from "../../stores/workspace";
import { UNIT_NAMES, unitsPerPoint } from "../../services/pdf/measure";
import { pageAt } from "../annotations/page-pointer";
import { rulerTicks, tickLabel } from "./ruler-ticks";

/** The ruler's thickness in pixels; the page area starts after it. */
export const RULER_SIZE = 20;

interface RulerState {
  /** The anchored page's top-left corner, in pixels from the page area's top-left corner. */
  originX: number;
  originY: number;
  pixelsPerUnit: number;
  width: number;
  height: number;
  page: number;
  /** The pointer over the page area, in pixels from its top-left corner. */
  cursor: { x: number; y: number } | null;
}

/** CSS pixels per PDF point for a rendered page, from its page view or the viewer's scale. */
function pixelsPerPoint(controller: ViewerController, page: number) {
  const view = controller.viewer.getPageView(page - 1) as
    { viewport?: { scale?: number } } | undefined;
  return view?.viewport?.scale ?? controller.viewer.currentScale * (96 / 72);
}

/**
 * Rulers along the top and left of the page area, in the measuring tool's units and scale. They are
 * anchored to the page under the pointer, or the current page, in its displayed orientation.
 */
export function Rulers({
  controller,
  container,
}: Readonly<{ controller: ViewerController; container: HTMLElement }>) {
  const scale = useWorkspace((s) => s.measureScale);
  const [state, setState] = useState<RulerState | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = container.getBoundingClientRect();
      const at = pointer.current;
      const current = useWorkspace.getState().page;
      const element =
        (at && pageAt(at.x, at.y)) ??
        container.querySelector<HTMLElement>(`.page[data-page-number="${current}"]`);
      if (!element || !box.width) {
        setState(null);
        return;
      }
      const page = Number(element.dataset.pageNumber) || current;
      const rect = element.getBoundingClientRect();
      let perUnit: number;
      try {
        perUnit = pixelsPerPoint(controller, page) / unitsPerPoint(scale);
      } catch {
        perUnit = 0;
      }
      setState({
        originX: rect.left - box.left,
        originY: rect.top - box.top,
        pixelsPerUnit: perUnit,
        width: box.width,
        height: box.height,
        page,
        cursor: at ? { x: at.x - box.left, y: at.y - box.top } : null,
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const abort = new AbortController();
    const options = { signal: abort.signal, passive: true };
    container.addEventListener("scroll", schedule, options);
    container.addEventListener(
      "pointermove",
      (event) => {
        pointer.current = { x: event.clientX, y: event.clientY };
        schedule();
      },
      options,
    );
    container.addEventListener(
      "pointerleave",
      () => {
        pointer.current = null;
        schedule();
      },
      options,
    );
    for (const name of ["scalechanging", "pagechanging", "pagesinit", "rotationchanging"])
      controller.bus.on(name, schedule, { signal: abort.signal });
    const resize = new ResizeObserver(schedule);
    resize.observe(container);
    schedule();
    return () => {
      abort.abort();
      resize.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [container, controller, scale]);

  const unit = UNIT_NAMES[scale.unit];
  const pageNote = state ? `, page ${state.page}` : "";
  const horizontal = state ? rulerTicks(state.width, state.originX, state.pixelsPerUnit) : [];
  const vertical = state ? rulerTicks(state.height, state.originY, state.pixelsPerUnit) : [];
  return (
    <>
      <div className="ruler-corner" aria-hidden="true" title={unit}>
        {scale.unit}
      </div>
      <svg
        className="ruler ruler-top"
        role="img"
        aria-label={`Horizontal ruler in ${unit}${pageNote}`}
      >
        {horizontal.map((tick) => (
          <g key={tick.value}>
            <line x1={tick.position} x2={tick.position} y1={tick.major ? 4 : 14} y2={RULER_SIZE} />
            {tick.major && (
              <text x={tick.position + 3} y={11}>
                {tickLabel(tick.value)}
              </text>
            )}
          </g>
        ))}
        {state?.cursor && (
          <line
            className="ruler-cursor"
            x1={state.cursor.x}
            x2={state.cursor.x}
            y1={0}
            y2={RULER_SIZE}
          />
        )}
      </svg>
      <svg
        className="ruler ruler-left"
        role="img"
        aria-label={`Vertical ruler in ${unit}${pageNote}`}
      >
        {vertical.map((tick) => (
          <g key={tick.value}>
            <line y1={tick.position} y2={tick.position} x1={tick.major ? 4 : 14} x2={RULER_SIZE} />
            {tick.major && (
              <text
                x={11}
                y={tick.position + 3}
                transform={`rotate(-90 11 ${tick.position + 3})`}
                textAnchor="end"
              >
                {tickLabel(tick.value)}
              </text>
            )}
          </g>
        ))}
        {state?.cursor && (
          <line
            className="ruler-cursor"
            y1={state.cursor.y}
            y2={state.cursor.y}
            x1={0}
            x2={RULER_SIZE}
          />
        )}
      </svg>
    </>
  );
}
