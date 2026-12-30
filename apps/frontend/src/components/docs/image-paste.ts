import { isolateHistory } from "@codemirror/commands";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { docs } from "../../platform/docs";
import { relativeLink } from "./links";
import type { Session, Tab } from "./session";

// The user can keep typing while the attachment is being published. Track the
// original insertion point, but never replace a selection that has been edited.
export const imagePaste = ViewPlugin.fromClass(class {
  private target?: { from: number; to: number };
  constructor(private readonly view: EditorView) {}

  update({ changes, docChanged }: ViewUpdate) {
    if (!this.target || !docChanged) return;
    const { from, to } = this.target;
    const touched = changes.touchesRange(from, to);
    if (touched === "cover" || (touched && from !== to)) {
      this.target = undefined;
      return;
    }
    this.target = { from: changes.mapPos(from, -1), to: changes.mapPos(to, -1) };
  }

  cancel() {
    this.target = undefined;
  }

  destroy() {
    this.cancel();
  }

  async insert(session: Session, tab: Tab, image: Blob, alt: string) {
    const { root } = session;
    const { path } = tab;
    const { view } = this;
    const editable = () => session.root === root && session.active === tab && tab.path === path &&
      !tab.preview && !session.busy && !tab.conflict && !tab.readError && !!tab.version &&
      !view.state.readOnly && !view.composing && !view.dom.closest("[hidden]");
    if (!root || !editable()) throw new Error("pending");
    if (tab.savingImage) throw new Error("imageBusy");
    if (!image.size || !/^image\/(png|jpe?g|tiff)$/i.test(image.type)) throw new Error("imageInvalid");
    if (image.size > 25 * 1024 * 1024) throw new Error("imageLarge");

    const { from, to } = view.state.selection.main;
    this.target = { from, to };
    tab.savingImage = true;
    if (session.error.startsWith("image")) session.clearError();
    session.emit();
    try {
      const bytes = new Uint8Array(await image.arrayBuffer());
      if (!this.target || !editable()) throw new Error("imageCancelled");
      const saved = await docs.saveImage(root, path, bytes);
      if (session.root !== root) return;
      session.reload();
      if (!this.target || !editable()) throw new Error("imageSavedOnly");
      const range = this.target;
      const current = view.state.selection.main;
      const atTarget = current.from === range.from && current.to === range.to;
      const insert = "![" + alt + "](" + relativeLink(path, saved) + ")";
      this.target = undefined;
      view.dispatch({
        changes: { ...range, insert },
        selection: atTarget ? { anchor: range.from + insert.length } : undefined,
        scrollIntoView: atTarget,
        userEvent: "input.paste",
        annotations: isolateHistory.of("full"),
      });
    } finally {
      this.target = undefined;
      tab.savingImage = false;
      session.emit();
    }
  }
});
