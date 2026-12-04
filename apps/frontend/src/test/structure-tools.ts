import { fireEvent, screen, within } from "@testing-library/react";

export function openStructureTools() {
  const trigger = screen.getByRole("button", { name: "Structure tools" });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return within(screen.getByRole("menu", { name: "Structure tools" }));
}

export function chooseStructureTool(name: string) {
  fireEvent.click(openStructureTools().getByRole("menuitem", { name }));
}
