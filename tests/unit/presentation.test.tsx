// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { endsPresentation, nextPage, Presentation } from "../../src/features/viewer/Presentation";
import { useWorkspace } from "../../src/stores/workspace";
import { savePreferences } from "../../src/services/native";
import { defaultPreferences } from "../../src/types/document";

vi.mock("../../src/services/native", () => ({ savePreferences: vi.fn(async () => {}) }));

function controller(pages = 3) {
  const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  return {
    render,
    pdf: {
      numPages: pages,
      getPage: vi.fn(async () => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
        render,
      })),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  useWorkspace.getState().reset();
  const local = useWorkspace.getState().local;
  useWorkspace.getState().set({ local: { ...local, preferences: defaultPreferences } });
});

describe("Present mode", () => {
  it("steps forward and back, loops when asked and stops at the end otherwise", () => {
    expect(nextPage(1, 3, 1, false)).toBe(2);
    expect(nextPage(3, 3, 1, false)).toBeNull();
    expect(nextPage(3, 3, 1, true)).toBe(1);
    expect(nextPage(1, 3, -1, true)).toBe(3);
    expect(nextPage(1, 3, -1, false)).toBeNull();
  });

  it("starts at the current page and moves with clicks and keys", async () => {
    useWorkspace.getState().set({ page: 2 });
    const view = controller();
    const onClose = vi.fn();
    render(<Presentation controller={view as never} onClose={onClose} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 2 of 3");
    fireEvent.click(screen.getByLabelText("Page 2"));
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 3 of 3");
    fireEvent.click(screen.getByLabelText("Page 3"), { shiftKey: true });
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 2 of 3");
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 1 of 3");
    fireEvent.keyDown(dialog, { key: "End" });
    // Going past the last page without looping ends the presentation.
    fireEvent.keyDown(dialog, { key: " " });
    expect(onClose).toHaveBeenCalled();
    await vi.waitFor(() => expect(view.pdf.getPage).toHaveBeenCalledWith(3));
  });

  it("opens a native dialog and leaves keyboard navigation to focused controls", () => {
    const onClose = vi.fn();
    render(<Presentation controller={controller() as never} onClose={onClose} />);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    expect(dialog.open).toBe(true);
    const advance = screen.getByRole("combobox", { name: "Advance automatically" });
    advance.focus();
    expect(fireEvent.keyDown(advance, { key: "ArrowDown" })).toBe(true);
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 1 of 3");
    const next = screen.getByRole("button", { name: "Next page" });
    next.focus();
    fireEvent.keyDown(next, { key: "PageDown" });
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 2 of 3");
    expect(fireEvent.keyDown(next, { key: " " })).toBe(true);
    expect(fireEvent.keyDown(next, { key: "Enter" })).toBe(true);
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 2 of 3");
    fireEvent.keyDown(next, { key: "End" });
    expect(dialog.getAttribute("aria-label")).toBe("Presentation, page 3 of 3");
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("advances on its own and loops", async () => {
    vi.useFakeTimers();
    useWorkspace.getState().set({ page: 3 });
    render(<Presentation controller={controller() as never} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Loop"));
    fireEvent.change(screen.getByLabelText("Advance automatically"), { target: { value: "5" } });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByRole("dialog").getAttribute("aria-label")).toBe("Presentation, page 1 of 3");
  });

  it("remembers the advance and loop choices with the preferences", () => {
    render(<Presentation controller={controller() as never} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Loop"));
    fireEvent.change(screen.getByLabelText("Advance automatically"), { target: { value: "10" } });
    const saved = vi.mocked(savePreferences).mock.calls.at(-1)?.[0];
    expect(saved).toMatchObject({ presentLoop: true, presentAdvance: 10 });
    expect(useWorkspace.getState().local.preferences).toMatchObject({
      presentLoop: true,
      presentAdvance: 10,
    });
  });

  it("keeps presenting on Escape when the preference says so, and ends on Command-L", () => {
    expect(endsPresentation({ key: "Escape", ctrlKey: false, metaKey: false }, true)).toBe(true);
    expect(endsPresentation({ key: "Escape", ctrlKey: false, metaKey: false }, false)).toBe(false);
    expect(endsPresentation({ key: "l", ctrlKey: true, metaKey: false }, false)).toBe(true);
    expect(endsPresentation({ key: "L", ctrlKey: false, metaKey: true }, false)).toBe(true);
    expect(endsPresentation({ key: "l", ctrlKey: false, metaKey: false }, true)).toBe(false);
    const local = useWorkspace.getState().local;
    useWorkspace.getState().set({
      local: { ...local, preferences: { ...defaultPreferences, presentEscapeEnds: false } },
    });
    const onClose = vi.fn();
    render(<Presentation controller={controller() as never} onClose={onClose} />);
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: "l", metaKey: true });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
