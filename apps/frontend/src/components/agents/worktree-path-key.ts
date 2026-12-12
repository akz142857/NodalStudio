export function worktreePathKey(path: string) {
  return path.replaceAll("\\", "/")
    .replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "")
    .replace(/^[A-Z](?=:\/)/, drive => drive.toLowerCase())
    .replace(/^\/private\/(var|tmp)\//, "/$1/").replace(/\/+$/, "");
}
