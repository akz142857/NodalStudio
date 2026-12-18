const textInputTypes = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

function disableTextCorrections(event: FocusEvent) {
  const field = event.composedPath()[0];
  if (!(field instanceof HTMLElement)) return;
  if (field instanceof HTMLInputElement) {
    if (!textInputTypes.has(field.type)) return;
  } else if (!field.matches('textarea, [contenteditable]:not([contenteditable="false" i])')) {
    return;
  }

  // Avoid redundant mutations on editor surfaces that already set these attributes.
  if (field.getAttribute("autocorrect") !== "off") field.setAttribute("autocorrect", "off");
  const capitalize = field.getAttribute("autocapitalize");
  if (capitalize !== "off" && capitalize !== "none") field.setAttribute("autocapitalize", "off");
  if (field.getAttribute("spellcheck") !== "false") field.setAttribute("spellcheck", "false");
}

export function installTextInputDefaults() {
  // Capture focus before component handlers, including auto-focused dialogs and portals.
  document.addEventListener("focus", disableTextCorrections, true);
}
