import AppKit

let files = FileManager.default

func makeIcon(_ name: String, color: String, at resources: URL) throws {
    let gradient: NSGradient
    switch color {
    case "green": gradient = NSGradient(starting: .systemMint, ending: NSColor(srgbRed: 0, green: 0.49, blue: 0.24, alpha: 1))!
    case "purple": gradient = NSGradient(starting: .systemPurple, ending: .systemIndigo)!
    case "orange": gradient = NSGradient(starting: .systemOrange, ending: .systemRed)!
    default: gradient = NSGradient(starting: .systemCyan, ending: .systemIndigo)!
    }
    let directory = files.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".iconset")
    try files.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: directory) }
    for points in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let pixels = points * scale
            let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels,
                pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
            let factor = CGFloat(pixels) / 512
            NSGraphicsContext.current!.cgContext.scaleBy(x: factor, y: factor)
            let tile = NSBezierPath(roundedRect: NSRect(x: 42, y: 42, width: 428, height: 428),
                xRadius: 100, yRadius: 100)
            gradient.draw(in: tile, angle: -90)
            let attributes: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 265, weight: .heavy),
                .foregroundColor: NSColor.white
            ]
            let letter = String(name.prefix(1)) as NSString
            let size = letter.size(withAttributes: attributes)
            letter.draw(at: NSPoint(x: 256 - size.width / 2, y: 260 - size.height / 2),
                withAttributes: attributes)
            NSGraphicsContext.current = nil
            let suffix = scale == 2 ? "@2x" : ""
            let url = directory.appendingPathComponent("icon_\(points)x\(points)\(suffix).png")
            try image.representation(using: .png, properties: [:])!.write(to: url)
        }
    }
    try run("/usr/bin/iconutil", ["-c", "icns", directory.path, "-o",
        resources.appendingPathComponent("Icon.icns").path])
}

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
    try makeIcon(name, color: args[5], at: resources)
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
