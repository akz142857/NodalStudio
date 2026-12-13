import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { docs, type Root } from "../../platform/docs";
import * as models from "../../platform/agent-models";
import * as storage from "../code-view/agents/agent-storage";
import { UpdateDocument } from "./UpdateDocument";
import { Session } from "./session";
import { checkSources, saveSelection } from "./sources";
import { sections } from "./retrieve";

const root: Root = { id: "r", key: "a", git: null, path: "/private", name: null, watching: true };
const original = "# History\nprivate\n## Term\nold\n\n## Term\nother\n";
const path = "policy.md";
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});
async function setup() {
  const session = new Session();
  session.root = root;
  let disk = { text: original, version: "1" };
  vi.spyOn(docs, "read").mockImplementation(() => Promise.resolve(disk));
  vi.spyOn(docs, "backup").mockResolvedValue();
  vi.spyOn(docs, "save").mockImplementation((_, __, text) =>
    Promise.resolve((disk = { text, version: String(+disk.version + 1) })),
  );
  const tab = (await session.open(path))!;
  const target = sections({ ...disk, path, revision: 0 }, [])[1];
  const check = () => checkSources(session, root, [target]);
  return {
    session,
    tab,
    target,
    check,
    disk: () => disk,
    external: () => {
      disk = { text: "external", version: "other" };
    },
  };
}

it("updates the exact chosen heading, sends no siblings and verifies undo on disk", async () => {
  const { session, disk } = await setup();
  vi.spyOn(storage, "listAgentConnections").mockResolvedValue([
    {
      provider: "openai",
      id: "m",
      name: "Model",
      defaultModel: "demo",
      availableModels: [],
      endpoint: "https://example.invalid",
      confirmedHost: "example.invalid",
      credentialRef: "test",
      createdAt: "",
      updatedAt: "",
    },
  ]);
  const send = vi
    .spyOn(models, "sendAgentChatCompletion")
    .mockResolvedValue({ content: "## Term\nnew" } as Awaited<ReturnType<typeof models.sendAgentChatCompletion>>);
  const close = vi.fn();
  render(
    <UpdateDocument
      input={{ text: "reply\nunselected" }}
      session={session}
      root={root}
      close={close}
      saveAs={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("option"));
  const select = await screen.findByRole("combobox");
  expect(screen.getByText("Review update")).toBeDisabled();
  fireEvent.change(select, { target: { value: "1" } });
  expect(screen.getByText("Review update")).toBeDisabled();
  const excerpt = screen.getByLabelText<HTMLTextAreaElement>("Conclusion to include");
  excerpt.focus();
  excerpt.setSelectionRange(0, 5);
  fireEvent.select(excerpt);
  fireEvent.click(screen.getByText("Review update"));
  await screen.findByText("Model");
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Send"));
  const apply = await screen.findByText("Apply changes");
  const request = JSON.parse(send.mock.calls[0][0].messages[1].content) as {
    target: { text: string };
    conclusion: string;
  };
  expect(request.target.text).toEqual("## Term\nold");
  expect(request.conclusion).toBe("reply");
  expect(JSON.stringify(request)).not.toMatch(/private|other/);
  expect(docs.save).not.toHaveBeenCalled();
  fireEvent.click(apply);
  const undo = await screen.findByText("Undo update");
  expect(disk().text).toBe(original.replace("old", "new"));
  fireEvent.click(undo);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(disk().text).toBe(original);
});

it.each(["external", "saving", "dirty", "conflict", "evidence", "cancel"])(
  "blocks a write on %s",
  async (reason) => {
    const { session, tab, target, external, check } = await setup();
    await expect(
      saveSelection(
        session,
        root,
        target,
        "new",
        async () => {
          if (reason === "external") external();
          if (reason === "evidence") throw new Error("changedEvidence");
          if (reason === "saving") tab.saving = true;
          if (reason === "dirty") tab.dirty = true;
          if (reason === "conflict") tab.conflict = { text: "conflict", version: "2" };
          await check();
        },
        () => reason !== "cancel",
      ),
    ).rejects.toThrow();
    expect(docs.save).not.toHaveBeenCalled();
  },
);
it("never retries or authorizes undo if the saved bytes cannot be verified", async () => {
  const { session, target, check } = await setup();
  vi.mocked(docs.save).mockResolvedValue({ text: "new", version: "2" });
  await expect(saveSelection(session, root, target, "new", check, () => true)).rejects.toThrow("verifyWrite");
  expect(docs.save).toHaveBeenCalledOnce();
});
