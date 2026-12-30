export interface ClipboardSnapshot {
  text?: string;
  image?: Blob;
  imageUnavailable?: boolean;
}

/** The native paste event supplies its own snapshot, including in macOS WebKit. */
export function pasteSnapshot(data: DataTransfer, withImages: boolean): ClipboardSnapshot {
  const text = data.getData?.("text/plain") || undefined;
  if (!withImages) return { text };
  const items = Array.from(data.items ?? []);
  const image = Array.from(data.files ?? []).find((file) => file.type.startsWith("image/"))
    ?? items.find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile()
    ?? undefined;
  const imageUnavailable = !image && (Array.from(data.types ?? []).some((type) => type.startsWith("image/"))
    || items.some((item) => item.type.startsWith("image/")));
  return { text, image, imageUnavailable };
}

/** Menu and Ctrl+Shift+V paste do not carry a native paste event. */
export async function readClipboardSnapshot(withImages: boolean): Promise<ClipboardSnapshot> {
  const clipboard = navigator.clipboard;
  if (!withImages || !clipboard?.read) return { text: await clipboard.readText() };
  const items = await clipboard.read();
  const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
  const imageType = imageItem?.types.find((type) => type === "image/png" || type === "image/jpeg")
    ?? imageItem?.types.find((type) => type.startsWith("image/"));
  const textItem = items.find((item) => item.types.includes("text/plain"));
  const [text, image] = await Promise.all([
    textItem?.getType("text/plain").then((blob) => blob.text()).catch(() => undefined),
    imageType ? imageItem?.getType(imageType).catch(() => undefined) : undefined,
  ]);
  return { text, image, imageUnavailable: Boolean(imageType && !image) };
}
