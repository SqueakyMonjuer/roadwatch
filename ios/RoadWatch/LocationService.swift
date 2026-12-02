// GPS for the app. Keeps running behind other apps and with the screen off
// (Info.plist UIBackgroundModes: location). iOS shows a blue location pill while it runs behind.

import CoreLocation

final class LocationService: NSObject, CLLocationManagerDelegate {
    var onFix: (([String: Any]) -> Void)?
    var keepInBackground = true { didSet { apply() } }
    private let lm = CLLocationManager()
    private var running = false

    override init() {
        super.init()
        lm.delegate = self
        lm.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        lm.distanceFilter = kCLDistanceFilterNone
        lm.activityType = .automotiveNavigation
        lm.pausesLocationUpdatesAutomatically = false
    }

    func start() {
        running = true
        switch lm.authorizationStatus {
        case .notDetermined:
            lm.requestWhenInUseAuthorization()
        case .denied, .restricted:
            break
        default:
            apply()
            lm.startUpdatingLocation()
        }
    }

    func stop() {
        running = false
        lm.stopUpdatingLocation()
    }

    private func apply() {
        let s = lm.authorizationStatus
        guard s == .authorizedWhenInUse || s == .authorizedAlways else { return }
        lm.allowsBackgroundLocationUpdates = keepInBackground
        lm.showsBackgroundLocationIndicator = true
    }

    func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
        let s = m.authorizationStatus
        if running && (s == .authorizedWhenInUse || s == .authorizedAlways) {
            apply()
            m.startUpdatingLocation()
        }
    }

    func locationManager(_ m: CLLocationManager, didUpdateLocations locs: [CLLocation]) {
        for l in locs where l.horizontalAccuracy >= 0 {
            var f: [String: Any] = [
                "lat": l.coordinate.latitude,
                "lon": l.coordinate.longitude,
                "acc": l.horizontalAccuracy,
                "t": l.timestamp.timeIntervalSince1970 * 1000,
            ]
            f["speed"] = l.speed >= 0 ? l.speed : NSNull()
            f["heading"] = l.course >= 0 ? l.course : NSNull()
            onFix?(f)
        }
    }

    func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {
        // Temporary loss of signal. CoreLocation keeps trying.
    }
}
