// Lock-screen notices for safety warnings and "off route" while the app is behind.

import UserNotifications

enum Notifier {
    static func ask() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    static func post(title: String, body: String) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        // No sound: the voice already speaks. One notice at a time, the newest replaces the last.
        let r = UNNotificationRequest(identifier: "rw-alert", content: c, trigger: nil)
        UNUserNotificationCenter.current().add(r, withCompletionHandler: nil)
    }
}
