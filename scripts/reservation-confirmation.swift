import AppKit
import Foundation
import LocalAuthentication

struct Request: Decodable {
    let requestId: String
    let reservationId: String
    let revision: String
    let proposal: Proposal
}

struct Proposal: Codable {
    struct Grant: Codable {
        let purpose: String
        let scope: String
        let repositories: [String]
        let issues: [String]
        let operations: [String]
    }
    let taskId: String
    let identities: [String]
    let slotId: String
    let startsAt: String
    let endsAt: String
    let expiresAt: String
    let slotLimit: Int
    let continuationLimit: Int
    let stopCondition: String
    let target: String
    let grant: Grant
}

final class Confirmation: NSObject, NSWindowDelegate {
    let request: Request
    let window: NSWindow
    let scroll: NSScrollView
    let confirmButton: NSButton
    var finished = false

    init(request: Request, text: String) {
        self.request = request
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 720, height: 640), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        scroll = NSScrollView(frame: NSRect(x: 20, y: 90, width: 680, height: 480))
        confirmButton = NSButton(title: "確認して承認", target: nil, action: nil)
        super.init()
        window.title = "予約内容の確認"
        window.delegate = self
        window.center()
        let heading = NSTextField(labelWithString: "予約条件をすべて確認してください。承認には本人確認が必要です。")
        heading.frame = NSRect(x: 20, y: 580, width: 680, height: 24)
        window.contentView?.addSubview(heading)
        let view = NSTextView(frame: NSRect(x: 0, y: 0, width: 660, height: 480))
        view.isEditable = false
        view.isSelectable = true
        view.font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        view.string = text
        view.minSize = NSSize(width: 660, height: 480)
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        view.textContainer?.containerSize = NSSize(width: 660, height: CGFloat.greatestFiniteMagnitude)
        view.textContainer?.widthTracksTextView = true
        view.textContainer?.heightTracksTextView = false
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.layoutManager?.ensureLayout(for: view.textContainer!)
        view.frame.size.height = max(480, (view.layoutManager?.usedRect(for: view.textContainer!).height ?? 480) + 20)
        scroll.hasVerticalScroller = true
        scroll.documentView = view
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)
        window.contentView?.addSubview(scroll)
        let cancel = NSButton(title: "承認しない", target: self, action: #selector(decline))
        cancel.frame = NSRect(x: 440, y: 25, width: 110, height: 32)
        window.contentView?.addSubview(cancel)
        confirmButton.frame = NSRect(x: 560, y: 25, width: 140, height: 32)
        confirmButton.target = self
        confirmButton.action = #selector(confirm)
        confirmButton.isEnabled = false
        window.contentView?.addSubview(confirmButton)
        scrolled()
    }

    @objc func scrolled() {
        guard let document = scroll.documentView else { return }
        if scroll.contentView.bounds.maxY >= document.bounds.maxY - 2 {
            confirmButton.isEnabled = true
        }
    }

    @objc func decline() { finish("declined") }

    @objc func confirm() {
        confirmButton.isEnabled = false
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            finish(nil)
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "表示された予約の条件を承認します") { accepted, _ in
            DispatchQueue.main.async { self.finish(accepted ? "confirmed" : nil) }
        }
    }

    func windowWillClose(_ notification: Notification) { finish(nil) }

    func finish(_ decision: String?) {
        guard !finished else { return }
        finished = true
        if let decision {
            let result: [String: String] = ["requestId": request.requestId, "reservationId": request.reservationId, "revision": request.revision, "decision": decision]
            if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) {
                print(text)
            }
        }
        NSApp.terminate(nil)
    }
}

let data = FileHandle.standardInput.readDataToEndOfFile()
guard data.count <= 131072,
      let request = try? JSONDecoder().decode(Request.self, from: data) else { exit(1) }
func shown(_ value: String) -> String {
    let encoded = (try? JSONEncoder().encode(value)).flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
    return encoded.unicodeScalars.map { scalar in
        if scalar.properties.generalCategory == .format || scalar.properties.generalCategory == .control {
            return String(format: "\\u{%04X}", scalar.value)
        }
        return String(scalar)
    }.joined()
}
func list(_ values: [String]) -> String { values.map { "  - " + shown($0) }.joined(separator: "\n") }
let p = request.proposal
let text = [
    "予約ID: \(shown(request.reservationId))",
    "予約の版: \(shown(request.revision))",
    "案件: \(shown(p.taskId))",
    "案件の識別子:\n\(list(p.identities))",
    "実行枠: \(shown(p.slotId))",
    "開始: \(shown(p.startsAt))",
    "終了: \(shown(p.endsAt))",
    "有効期限: \(shown(p.expiresAt))",
    "実行枠の上限: \(p.slotLimit)",
    "続行の上限: \(p.continuationLimit)",
    "終了条件: \(shown(p.stopCondition))",
    "到達点: \(shown(p.target))",
    "目的: \(shown(p.grant.purpose))",
    "範囲: \(shown(p.grant.scope))",
    "対象リポジトリ:\n\(list(p.grant.repositories))",
    "対象Issue:\n\(list(p.grant.issues))",
    "許可する操作:\n\(list(p.grant.operations))",
].joined(separator: "\n\n")
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let controller = Confirmation(request: request, text: text)
controller.window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
