// Shows the web app and connects it to the native parts.
// In front: native GPS fixes go to the page (RW.nativeFix). Speech goes through Speaker.
// Behind:   the page sleeps. Fixes go to Engine, which runs the same warning code in JavaScriptCore.

import UIKit
import WebKit

final class WebViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var web: WKWebView!
    private let engine = Engine()
    private let location = LocationService()
    private var inFront = true
    private var offlineView: UIView?

    private var appURL: URL {
        let s = (Bundle.main.object(forInfoDictionaryKey: "RWAppURL") as? String) ?? ""
        return URL(string: s) ?? URL(string: "https://example.github.io/roadwatch/")!
    }

    override func loadView() {
        let cfg = WKWebViewConfiguration()
        // The app's own site is app-bound (Info.plist WKAppBoundDomains).
        // This turns on service workers, so the app works offline after the first start.
        cfg.limitsNavigationsToAppBoundDomains = true
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.websiteDataStore = .default()
        let ucc = WKUserContentController()
        ucc.add(WeakHandler(self), name: "rw")
        cfg.userContentController = ucc
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.scrollView.contentInsetAdjustmentBehavior = .never // the page uses safe-area insets itself
        web.scrollView.bounces = false
        web.isOpaque = false
        web.backgroundColor = .black
        if #available(iOS 16.4, *) { web.isInspectable = true }
        view = web
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        location.onFix = { [weak self] f in self?.deliver(f) }
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(willResign), name: UIApplication.willResignActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        load()
    }

    private func load() {
        offlineView?.removeFromSuperview()
        offlineView = nil
        web.load(URLRequest(url: appURL, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 20))
    }

    // MARK: GPS

    private func deliver(_ f: [String: Any]) {
        if inFront && UIApplication.shared.applicationState == .active {
            guard let data = try? JSONSerialization.data(withJSONObject: f),
                  let s = String(data: data, encoding: .utf8) else { return }
            web.evaluateJavaScript("window.RW && window.RW.nativeFix(\(s))", completionHandler: nil)
        } else {
            engine.fix(f)
        }
    }

    // MARK: app moves behind / comes back

    @objc private func willResign() {
        // Get the latest route, progress and settings before the page is paused.
        let task = UIApplication.shared.beginBackgroundTask(expirationHandler: nil)
        web.evaluateJavaScript("window.RW && window.RW.handoff ? window.RW.handoff() : null") { [weak self] res, _ in
            if let s = res as? String { self?.engine.handoff(s) }
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    @objc private func didEnterBackground() {
        inFront = false
    }

    @objc private func didBecomeActive() {
        let wasBehind = !inFront
        inFront = true
        guard wasBehind, let st = engine.state() else { return }
        web.evaluateJavaScript("window.RW && window.RW.resume && window.RW.resume(\(st))", completionHandler: nil)
    }

    // MARK: messages from the page

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let m = message.body as? [String: Any], let op = m["op"] as? String else { return }
        switch op {
        case "say":
            Speaker.shared.say(m["text"] as? String ?? "", pri: (m["pri"] as? NSNumber)?.intValue ?? 1)
        case "beep":
            Speaker.shared.beep(m["kind"] as? String ?? "alert")
        case "location":
            location.keepInBackground = (m["background"] as? Bool) ?? true
            if (m["on"] as? Bool) ?? true {
                location.start()
                Notifier.ask()
            } else {
                location.stop()
            }
        case "awake":
            UIApplication.shared.isIdleTimerDisabled = (m["on"] as? Bool) ?? true
        case "cameras":
            if let st = m["state"] as? String, let json = m["json"] as? String {
                engine.setCameras(state: st, version: "\(m["v"] ?? "")", json: json)
            }
        case "handoff":
            if let json = m["json"] as? String { engine.handoff(json) }
        default:
            break
        }
    }

    // MARK: links and page loading

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        let scheme = url.scheme ?? ""
        if (scheme == "https" && url.host == appURL.host) || ["about", "blob", "data"].contains(scheme) {
            return decisionHandler(.allow)
        }
        // Google Maps, Waze and source links open outside the app.
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { UIApplication.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showOffline(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    private func showOffline(_ why: String) {
        guard offlineView == nil else { return }
        let v = UIView(frame: view.bounds)
        v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        v.backgroundColor = .black
        let label = UILabel()
        label.numberOfLines = 0
        label.textAlignment = .center
        label.textColor = .white
        label.text = "RoadWatch needs internet once to set itself up.\nAfter that it works offline.\n\n(\(why))"
        let button = UIButton(type: .system)
        button.setTitle("Try again", for: .normal)
        button.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        button.addTarget(self, action: #selector(retry), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, button])
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        v.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: v.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: v.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: v.trailingAnchor, constant: -32),
        ])
        view.addSubview(v)
        offlineView = v
    }

    @objc private func retry() { load() }

    // MARK: alert(), confirm() and prompt() from the page

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        a.addTextField { $0.text = defaultText }
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(a.textFields?.first?.text) })
        present(a, animated: true)
    }
}

// WKUserContentController keeps a strong reference to its handlers. This breaks the cycle.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}
