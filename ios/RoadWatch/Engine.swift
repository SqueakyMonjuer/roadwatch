// Background engine. Runs engine.js (the web app's own warning and direction code, bundled by
// esbuild) in JavaScriptCore while the web view sleeps. Camera files from the page are saved
// here too, so warnings work from the first fix after a restart.

import JavaScriptCore
import UIKit

final class Engine {
    private let ctx: JSContext
    private var api: JSValue?
    private let dir: URL

    init() {
        ctx = JSContext()!
        dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("engine", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        ctx.exceptionHandler = { _, e in NSLog("RoadWatch engine: %@", e?.toString() ?? "?") }

        let native = JSValue(newObjectIn: ctx)!
        let say: @convention(block) (String, Double) -> Void = { text, p in
            let pri = Int(p)
            Speaker.shared.say(text, pri: pri)
            if pri >= 2 && UIApplication.shared.applicationState != .active {
                Notifier.post(title: "Camera warning", body: text)
            }
        }
        let beep: @convention(block) (String) -> Void = { kind in Speaker.shared.beep(kind) }
        let notify: @convention(block) (String, String) -> Void = { t, b in Notifier.post(title: t, body: b) }
        let log: @convention(block) (String) -> Void = { s in NSLog("RoadWatch engine: %@", s) }
        native.setObject(unsafeBitCast(say, to: AnyObject.self), forKeyedSubscript: "say" as NSString)
        native.setObject(unsafeBitCast(beep, to: AnyObject.self), forKeyedSubscript: "beep" as NSString)
        native.setObject(unsafeBitCast(notify, to: AnyObject.self), forKeyedSubscript: "notify" as NSString)
        native.setObject(unsafeBitCast(log, to: AnyObject.self), forKeyedSubscript: "log" as NSString)
        ctx.setObject(native, forKeyedSubscript: "RWNative" as NSString)

        if let url = Bundle.main.url(forResource: "engine", withExtension: "js"),
           let src = try? String(contentsOf: url, encoding: .utf8) {
            ctx.evaluateScript(src, withSourceURL: url)
        }
        api = ctx.objectForKeyedSubscript("RWEngine")

        for st in ["QLD", "NSW", "VIC"] {
            if let json = try? String(contentsOf: file(st, "json"), encoding: .utf8) {
                _ = api?.invokeMethod("setCameras", withArguments: [st, json])
            }
        }
    }

    private func file(_ state: String, _ ext: String) -> URL {
        dir.appendingPathComponent("cameras-\(state).\(ext)")
    }

    func setCameras(state: String, version: String, json: String) {
        let saved = try? String(contentsOf: file(state, "v"), encoding: .utf8)
        if saved == version && !version.isEmpty { return }
        try? json.write(to: file(state, "json"), atomically: true, encoding: .utf8)
        try? version.write(to: file(state, "v"), atomically: true, encoding: .utf8)
        _ = api?.invokeMethod("setCameras", withArguments: [state, json])
    }

    func handoff(_ json: String) {
        guard let prefsJSON = api?.invokeMethod("handoff", withArguments: [json])?.toString(),
              let data = prefsJSON.data(using: .utf8),
              let prefs = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        if let v = prefs["volume"] as? NSNumber { Speaker.shared.volume = v.floatValue }
        if let n = prefs["voiceName"] as? String { Speaker.shared.voiceName = n }
    }

    func fix(_ f: [String: Any]) {
        _ = api?.invokeMethod("fix", withArguments: [f])
    }

    func state() -> String? {
        guard let v = api?.invokeMethod("state", withArguments: []), v.isString else { return nil }
        return v.toString()
    }
}
