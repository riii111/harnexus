import Foundation

let files = FileManager.default

func run(_ executable: String, _ arguments: [String]) throws {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: executable)
    task.arguments = arguments
    let errors = Pipe()
    task.standardError = errors
    try task.run()
    let data = errors.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    if task.terminationStatus != 0 {
        throw NSError(domain: executable, code: Int(task.terminationStatus),
            userInfo: [NSLocalizedDescriptionKey: String(decoding: data, as: UTF8.self)])
    }
}

func install() throws {
    let args = CommandLine.arguments
    guard let chatGPT = Bundle(path: args[5]),
          let file = chatGPT.object(forInfoDictionaryKey: "CFBundleIconFile") as? String,
          let icon = chatGPT.url(forResource: (file as NSString).deletingPathExtension, withExtension: "icns") else {
        throw NSError(domain: "Harnexus", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Cannot find the ChatGPT icon at \(args[5]). Check HARNEXUS_APP_PATH."
        ])
    }
    let applications = URL(fileURLWithPath: args[1])
    try files.createDirectory(at: applications, withIntermediateDirectories: true)
    let stage = applications.appendingPathComponent("." + UUID().uuidString)
    try files.createDirectory(at: stage, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: stage) }
    let profile = args[4]
    let name = profile.capitalized
    let app = stage.appendingPathComponent(name + ".app")
    let contents = app.appendingPathComponent("Contents")
    let resources = contents.appendingPathComponent("Resources")
    let macOS = contents.appendingPathComponent("MacOS")
    try files.createDirectory(at: resources, withIntermediateDirectories: true)
    try files.createDirectory(at: macOS, withIntermediateDirectories: true)
    let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    try run("/usr/bin/swiftc", [source.appendingPathComponent("Launcher.swift").path,
        "-o", macOS.appendingPathComponent("Launcher").path])
    try files.copyItem(at: icon, to: resources.appendingPathComponent("Icon.icns"))
    let info = [
        "CFBundleName": name, "CFBundlePackageType": "APPL", "CFBundleExecutable": "Launcher",
        "CFBundleIdentifier": "io.github.riii111.harnexus." + profile, "CFBundleIconFile": "Icon.icns",
        "Profile": profile, "ProfileData": args[6], "BunPath": args[2], "CLIPath": args[3]
    ]
    let plist = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
    try plist.write(to: contents.appendingPathComponent("Info.plist"))
    try run("/usr/bin/codesign", ["--force", "--sign", "-", app.path])
    let destination = applications.appendingPathComponent(app.lastPathComponent)
    try files.moveItem(at: app, to: destination)
    print("Drag \(destination.path) to the Dock.")
}

do {
    try install()
} catch {
    fputs(error.localizedDescription + "\n", stderr)
    exit(1)
}
