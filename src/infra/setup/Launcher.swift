import AppKit

func openProfile() throws {
    let info = Bundle.main.infoDictionary!
    let lock = (info["ProfileData"] as! String) + "/SingletonLock"
    if let target = try? FileManager.default.destinationOfSymbolicLink(atPath: lock),
       let pid = Int32(target.split(separator: "-").last ?? ""),
       let running = NSRunningApplication(processIdentifier: pid),
       running.bundleURL?.path == "/Applications/ChatGPT.app",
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
