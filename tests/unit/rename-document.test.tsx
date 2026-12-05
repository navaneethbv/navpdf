// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { nameStem, RenameDocumentDialog } from "../../src/features/document/RenameDocumentDialog";
import { renameDocument } from "../../src/services/native";
import { useWorkspace } from "../../src/stores/workspace";

vi.mock("../../src/services/native", () => ({ renameDocument: vi.fn() }));

beforeEach(() => {
  useWorkspace.getState().reset();
  useWorkspace.getState().set({
    document: { id: "doc", name: "draft.v2.pdf", size: 10 } as never,
    tabs: [
      { id: "doc", name: "draft.v2.pdf", dirty: true },
      { id: "other", name: "other.pdf", dirty: false },
    ],
  });
  vi.mocked(renameDocument).mockReset();
});

describe("Rename File", () => {
  it("keeps the extension out of the editable name", () => {
    expect(nameStem("draft.v2.pdf")).toBe("draft.v2");
    expect(nameStem(".pdf")).toBe(".pdf");
    expect(nameStem("plain")).toBe("plain");
  });

  it("renames the file and updates the tab while unsaved changes stay", async () => {
    vi.mocked(renameDocument).mockResolvedValue({ name: "Final.pdf" });
    const close = vi.fn();
    render(<RenameDocumentDialog onClose={close} />);
    const input = screen.getByLabelText<HTMLInputElement>("New name");
    expect(input.value).toBe("draft.v2");
    fireEvent.change(input, { target: { value: "Final" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(renameDocument).toHaveBeenCalledWith("doc", "Final");
    const state = useWorkspace.getState();
    expect(state.document?.name).toBe("Final.pdf");
    expect(state.tabs).toEqual([
      { id: "doc", name: "Final.pdf", dirty: true },
      { id: "other", name: "other.pdf", dirty: false },
    ]);
  });

  it("shows why a rename was refused and keeps the old name", async () => {
    vi.mocked(renameDocument).mockRejectedValue(
      new Error('A file named "taken.pdf" is already in this folder.'),
    );
    const close = vi.fn();
    render(<RenameDocumentDialog onClose={close} />);
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "taken" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already in this folder");
    expect(close).not.toHaveBeenCalled();
    expect(useWorkspace.getState().document?.name).toBe("draft.v2.pdf");
  });
});
