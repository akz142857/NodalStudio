import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TerminalPasteReview } from "./TerminalPasteReview";

describe("TerminalPasteReview", () => {
  it("lets the user edit text, strip trailing newlines, and submit the edited payload", () => {
    const onChoose = vi.fn();
    render(
      <TerminalPasteReview
        text={"echo hello\n"}
        image={false}
        target="Local · zsh"
        onChoose={onChoose}
      />,
    );

    const editor = screen.getByRole("textbox", { name: "Editable paste content" });
    expect(editor).toHaveValue("echo hello\n");

    fireEvent.click(screen.getByRole("button", { name: "Strip trailing newline" }));
    expect(editor).toHaveValue("echo hello");

    fireEvent.change(editor, { target: { value: "echo world" } });
    fireEvent.click(screen.getByRole("button", { name: "Paste text" }));

    expect(onChoose).toHaveBeenCalledWith({ kind: "text", text: "echo world" });
  });

  it("supports collapsing multiline commands to a single line and Cmd/Ctrl+Enter submission", () => {
    const onChoose = vi.fn();
    render(
      <TerminalPasteReview
        text={"docker compose \\\n  up -d\n"}
        image={false}
        target="SSH · staging"
        onChoose={onChoose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Single line" }));
    const editor = screen.getByRole("textbox", { name: "Editable paste content" });
    expect(editor).toHaveValue("docker compose \\ up -d");

    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    expect(onChoose).toHaveBeenCalledWith({ kind: "text", text: "docker compose \\ up -d" });
  });

  it("allows choosing image upload when clipboard contains both text and image", () => {
    const onChoose = vi.fn();
    render(
      <TerminalPasteReview
        text="screenshot.png"
        image
        target="SSH · prod"
        onChoose={onChoose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Upload image to SSH · prod" }));
    expect(onChoose).toHaveBeenCalledWith({ kind: "image" });
  });

  it("surfaces a high-risk alert when classifyText flags dangerous commands", async () => {
    const classifyText = vi.fn().mockResolvedValue({
      level: "highRisk",
      requiresExplicitConfirmation: true,
      categories: ["destructive"],
      reasons: ["Recursive or forced file deletion (`rm -r/-f`)."],
    });
    render(
      <TerminalPasteReview
        text={"rm -rf /tmp/demo\n"}
        image={false}
        target="SSH · prod"
        onChoose={vi.fn()}
        classifyText={classifyText}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/High-risk command detected/);
    expect(screen.getByRole("alert")).toHaveTextContent(/Recursive or forced file deletion/);
  });

  it("strips a single outer Markdown code fence with undo and supports line-by-line submission", () => {
    const onChoose = vi.fn();
    render(
      <TerminalPasteReview
        text={"```sh\necho one\necho two\n```"}
        image={false}
        target="Local · zsh"
        onChoose={onChoose}
      />,
    );

    const editor = screen.getByRole("textbox", { name: "Editable paste content" });
    fireEvent.click(screen.getByRole("button", { name: "Strip code fence" }));
    expect(editor).toHaveValue("echo one\necho two");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(editor).toHaveValue("```sh\necho one\necho two\n```");

    fireEvent.click(screen.getByRole("button", { name: "Strip code fence" }));
    fireEvent.click(screen.getByRole("button", { name: "Send line by line" }));
    expect(onChoose).toHaveBeenCalledWith({
      kind: "text",
      text: "echo one\necho two",
      mode: "lineByLine",
    });
  });
});

it("fails closed while checking, after failure, during IME, and when a risk warning needs confirmation", async () => {
  const onChoose = vi.fn();
  const classify = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
    level: "highRisk", requiresExplicitConfirmation: true, categories: [], reasons: ["review this text"],
  });
  render(<TerminalPasteReview text={"first\nsecond"} image={false} target="ssh" classifyText={classify} onChoose={onChoose} />);
  const field = screen.getByRole("textbox");
  const send = () => fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  send();
  expect(screen.getByRole("button", { name: "Send line by line" })).toBeDisabled();
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText("review this text");
  send();
  expect(onChoose).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "changed" } });
  send();
  expect(screen.queryByText("review this text")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Confirm paste" }));
  expect(onChoose).toHaveBeenCalledExactlyOnceWith({ kind: "text", text: "changed" });
});

it("requires removing terminal controls and never submits on IME confirm or autorepeat", () => {
  const onChoose = vi.fn();
  render(<TerminalPasteReview text={"one\x1b[201~two\x03"} image={false} target="ssh" onChoose={onChoose} />);
  const field = screen.getByRole("textbox");
  expect(screen.getByRole("button", { name: "Paste text" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Remove control characters" }));
  expect(field).toHaveValue("onetwo");
  for (const mods of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, ...mods });
  }
  expect(onChoose).not.toHaveBeenCalled();
});
