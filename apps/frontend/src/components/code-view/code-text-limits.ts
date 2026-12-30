// Source preview and search have a separate 2 MiB budget on desktop.
// Preserve the smaller raw UTF-8 budget for editing, tools and evidence.
export const maxCodeEditBytes = 512 * 1024;

export function exceedsCodeToolLimit(text: string): boolean {
  return text.length > maxCodeEditBytes || (text.length * 3 > maxCodeEditBytes
    && new TextEncoder().encode(text).length > maxCodeEditBytes);
}
