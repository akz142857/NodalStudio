import Foundation

// Bookmarks are local app preferences, never exported with a model or settings.
private let bookmarkLock = NSLock()
private let bookmarkKey = "NodalSecurityScopedBookmarksV1"

private func trimTrailingSlash(_ path: String) -> String {
    guard path.count > 1 else { return path }
    var result = path
    while result.count > 1 && result.hasSuffix("/") {
        result.removeLast()
    }
    return result
}

/// Aligns Swift path normalization with Rust `canonicalize` (e.g. `/var` -> `/private/var`),
/// resolving symlinks for existing paths or the deepest existing ancestor.
private func canonicalizePath(_ rawPath: String) -> String {
    let standardized = URL(fileURLWithPath: rawPath).standardizedFileURL
    let fm = FileManager.default
    if fm.fileExists(atPath: standardized.path) {
        return trimTrailingSlash(standardized.resolvingSymlinksInPath().standardizedFileURL.path)
    }

    var tail: [String] = []
    var cursor = standardized
    while !fm.fileExists(atPath: cursor.path) {
        let parent = cursor.deletingLastPathComponent().standardizedFileURL
        if parent.path == cursor.path {
            break
        }
        tail.append(cursor.lastPathComponent)
        cursor = parent
    }

    var resolved = cursor.resolvingSymlinksInPath().standardizedFileURL
    for component in tail.reversed() {
        resolved.appendPathComponent(component)
    }
    return trimTrailingSlash(resolved.standardizedFileURL.path)
}

/// Strict directory boundary check so `/tmp/foo` never matches `/tmp/foobar`.
private func isSameOrDescendant(_ path: String, of root: String) -> Bool {
    if path == root { return true }
    if root == "/" { return path.hasPrefix("/") }
    return path.hasPrefix(root + "/")
}

@_cdecl("nodal_remember_file")
public func nodalRememberFile(_ path: UnsafePointer<CChar>?) -> Int32 {
    guard let path else { return 0 }
    let raw = String(cString: path)
    let canonical = canonicalizePath(raw)
    let url = URL(fileURLWithPath: canonical)
    bookmarkLock.lock(); defer { bookmarkLock.unlock() }
    do {
        let data = try url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        var bookmarks = UserDefaults.standard.dictionary(forKey: bookmarkKey) as? [String: Data] ?? [:]
        let standardized = trimTrailingSlash(URL(fileURLWithPath: raw).standardizedFileURL.path)
        if standardized != canonical {
            bookmarks.removeValue(forKey: standardized)
        }
        bookmarks[canonical] = data
        UserDefaults.standard.set(bookmarks, forKey: bookmarkKey)
        return 1
    } catch { return 0 }
}

// Each successful acquisition returns one retained URL, released by Rust RAII.
// Supports exact matches and nearest-ancestor directory matches while blocking symlink escapes.
@_cdecl("nodal_access_file")
public func nodalAccessFile(_ path: UnsafePointer<CChar>?) -> UnsafeMutableRawPointer? {
    guard let path else { return nil }
    let raw = String(cString: path)
    let requestedReal = canonicalizePath(raw)
    bookmarkLock.lock(); defer { bookmarkLock.unlock() }
    var bookmarks = UserDefaults.standard.dictionary(forKey: bookmarkKey) as? [String: Data] ?? [:]

    var candidates: [(storedKey: String, normalizedKey: String, data: Data)] = []
    for (storedKey, data) in bookmarks {
        let normalizedKey = canonicalizePath(storedKey)
        if isSameOrDescendant(requestedReal, of: normalizedKey) {
            candidates.append((storedKey: storedKey, normalizedKey: normalizedKey, data: data))
        }
    }
    // Prefer the deepest (most specific) matching ancestor bookmark.
    candidates.sort { lhs, rhs in
        if lhs.normalizedKey.count != rhs.normalizedKey.count {
            return lhs.normalizedKey.count > rhs.normalizedKey.count
        }
        return lhs.storedKey < rhs.storedKey
    }

    for candidate in candidates {
        do {
            var stale = false
            let url = try URL(
                resolvingBookmarkData: candidate.data,
                options: [.withSecurityScope, .withoutUI],
                relativeTo: nil,
                bookmarkDataIsStale: &stale
            )
            let resolvedReal = canonicalizePath(url.path)
            // Do not silently use a moved folder/credential or allow symlink escapes outside the scope.
            guard resolvedReal == candidate.normalizedKey,
                  isSameOrDescendant(requestedReal, of: resolvedReal),
                  url.startAccessingSecurityScopedResource() else {
                continue
            }
            if stale || candidate.storedKey != resolvedReal {
                do {
                    let refreshed = try url.bookmarkData(
                        options: .withSecurityScope,
                        includingResourceValuesForKeys: nil,
                        relativeTo: nil
                    )
                    if candidate.storedKey != resolvedReal {
                        bookmarks.removeValue(forKey: candidate.storedKey)
                    }
                    bookmarks[resolvedReal] = refreshed
                    UserDefaults.standard.set(bookmarks, forKey: bookmarkKey)
                } catch {
                    url.stopAccessingSecurityScopedResource()
                    continue
                }
            }
            return Unmanaged.passRetained(url as NSURL).toOpaque()
        } catch {
            continue
        }
    }
    return nil
}

@_cdecl("nodal_release_file")
public func nodalReleaseFile(_ handle: UnsafeMutableRawPointer?) {
    guard let handle else { return }
    let url = Unmanaged<NSURL>.fromOpaque(handle).takeRetainedValue()
    url.stopAccessingSecurityScopedResource()
}

@_cdecl("nodal_forget_file")
public func nodalForgetFile(_ path: UnsafePointer<CChar>?) {
    guard let path else { return }
    let raw = String(cString: path)
    let standardized = trimTrailingSlash(URL(fileURLWithPath: raw).standardizedFileURL.path)
    let canonical = canonicalizePath(raw)
    bookmarkLock.lock(); defer { bookmarkLock.unlock() }
    var bookmarks = UserDefaults.standard.dictionary(forKey: bookmarkKey) as? [String: Data] ?? [:]
    bookmarks.removeValue(forKey: standardized)
    bookmarks.removeValue(forKey: canonical)
    let matchingKeys = bookmarks.keys.filter { canonicalizePath($0) == canonical }
    for key in matchingKeys {
        bookmarks.removeValue(forKey: key)
    }
    UserDefaults.standard.set(bookmarks, forKey: bookmarkKey)
}
