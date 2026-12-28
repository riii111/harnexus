import AppKit

func ownsProfile(_ pid: Int32, data: String) -> Bool {
    // A stale SingletonLock may name a PID that now belongs to the other ChatGPT instance.
    let ps = Process()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-ww", "-p", String(pid), "-o", "command="]
    let output = Pipe()
    ps.standardOutput = output
    do {
        try ps.run()
    } catch {
        return false
    }
    let command = output.fileHandleForReading.readDataToEndOfFile()
    ps.waitUntilExit()
    let expected = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --user-data-dir=\(data)\n"
    return ps.terminationStatus == 0 && command.elementsEqual(expected.utf8)
}

func openProfile() throws {
    let info = Bundle.main.infoDictionary!
    let directory = info["ProfileData"] as! String
    let lock = directory + "/SingletonLock"
    if let target = try? FileManager.default.destinationOfSymbolicLink(atPath: lock),
       let pid = Int32(target.split(separator: "-").last ?? ""),
       let running = NSRunningApplication(processIdentifier: pid),
       running.bundleURL?.path == "/Applications/ChatGPT.app",
       ownsProfile(pid, data: directory),
       running.activate(options: [.activateAllWindows]) {
        return
    }

    let task = Process()
    task.executableURL = URL(fileURLWithPath: info["BunPath"] as! String)
    task.arguments = ["--no-env-file", "--config=/dev/null", info["CLIPath"] as! String,
        "open-app", "--profile", info["Profile"] as! String]
    let errors = Pipe()
    task.standardError = errors
    try task.run()
    let data = errors.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    if task.terminationStatus != 0 {
        let alert = NSAlert()
        alert.messageText = "Could not open ChatGPT"
        alert.informativeText = String(decoding: data, as: UTF8.self)
        alert.runModal()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
do {
    try openProfile()
} catch {
    NSAlert(error: error).runModal()
}
