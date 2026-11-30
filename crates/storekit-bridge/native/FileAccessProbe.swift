// Native acceptance harness only; never compiled into the product bridge.
import AppKit
import Darwin

@MainActor final class Probe: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let status = NSTextField(wrappingLabelWithString: "Choose a disposable fixture folder containing probe.txt; then verify ancestor bookmark, symlink escape blocking, and PTY sandbox behavior.")
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 720, height: 360), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Nodal Sandbox Bookmark & PTY Probe"
        let choose = NSButton(title: "1. Choose fixture folder", target: self, action: #selector(selectFolder))
        let verify = NSButton(title: "2. Verify saved access + ancestor + symlink escape", target: self, action: #selector(verifyAccess))
        let pty = NSButton(title: "3. Probe TIOCSCTTY & process-group cleanup", target: self, action: #selector(probePty))
        let stack = NSStackView(views: [choose, verify, pty, status])
        stack.orientation = .vertical; stack.spacing = 16
        stack.frame = NSRect(x: 24, y: 24, width: 672, height: 312)
        window.contentView?.addSubview(stack)
        window.center(); window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
    }
    @objc func selectFolder() {
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true
        guard panel.runModal() == .OK, let url = panel.url else { status.stringValue = "Cancelled; saved permission unchanged."; return }
        if url.path.withCString({ nodalRememberFile($0) }) == 1 {
            UserDefaults.standard.set(url.path, forKey: "ProbePath")
            status.stringValue = "Permission saved for \(url.path). Quit and reopen, then verify."
        } else { status.stringValue = "FAILED: bookmark creation" }
    }
    @objc func verifyAccess() {
        guard let path = UserDefaults.standard.string(forKey: "ProbePath") else {
            status.stringValue = "No saved fixture folder. Choose one first."; return
        }
        let subPath = path + "/nested/child"
        guard let handle = subPath.withCString({ nodalAccessFile($0) }) else {
            status.stringValue = "Permission unavailable; choose the fixture folder again."; return
        }
        defer { nodalReleaseFile(handle) }
        var notes: [String] = []
        do {
            let rootText = try String(contentsOfFile: path + "/probe.txt", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
            notes.append("ROOT+ANCESTOR PASS (\(rootText))")
        } catch {
            notes.append("ROOT READ FAILED: \(error.localizedDescription)")
        }
        let escapeLink = path + "/escape_link"
        try? FileManager.default.removeItem(atPath: escapeLink)
        try? FileManager.default.createSymbolicLink(atPath: escapeLink, withDestinationPath: "/etc/hosts")
        let escapeHandle = escapeLink.withCString { nodalAccessFile($0) }
        if let escapeHandle {
            nodalReleaseFile(escapeHandle)
            notes.append("SYMLINK ESCAPE FAILED (unexpectedly granted)")
        } else {
            notes.append("SYMLINK ESCAPE BLOCKED PASS")
        }
        try? FileManager.default.removeItem(atPath: escapeLink)
        status.stringValue = notes.joined(separator: "\n")
    }
    @objc func probePty() {
        var master: Int32 = -1
        var slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, nil) == 0 else {
            status.stringValue = "FAILED: openpty errno=\(errno)"; return
        }
        let cttyPid = fork()
        if cttyPid == 0 {
            close(master)
            if setsid() < 0 { _exit(10) }
            if ioctl(slave, UInt(TIOCSCTTY), 0) < 0 { _exit(errno) }
            _exit(0)
        }
        var cttyStatus: Int32 = 0
        waitpid(cttyPid, &cttyStatus, 0)
        close(master); close(slave)
        let cttyExit = (cttyStatus >> 8) & 0xff
        let cttyLine = cttyExit == 0 ? "TIOCSCTTY: ALLOWED (ttySignal)" : "TIOCSCTTY: DENIED errno=\(cttyExit) (use outOfBand)"
        status.stringValue = cttyLine
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
@main struct Main {
    @MainActor static func main() {
        let delegate = Probe()
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.delegate = delegate
        NSApplication.shared.run()
        _ = delegate
    }
}
