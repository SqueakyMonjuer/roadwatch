// Spoken warnings and directions, and warning tones. Works behind other apps
// (Info.plist UIBackgroundModes: audio). Music and podcasts duck while RoadWatch speaks.

import AVFoundation
import UIKit

final class Speaker: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    static let shared = Speaker()
    var volume: Float = 1
    var voiceName = ""
    private let synth = AVSpeechSynthesizer()
    private var player: AVAudioPlayer?

    override init() {
        super.init()
        synth.delegate = self
    }

    // pri: 2 = safety warning (cuts in), 1 = direction, 0 = info, -1 = stop
    func say(_ text: String, pri: Int) {
        if pri < 0 || text.isEmpty {
            synth.stopSpeaking(at: .immediate)
            return
        }
        activate()
        if pri >= 2 && synth.isSpeaking { synth.stopSpeaking(at: .word) }
        let u = AVSpeechUtterance(string: text)
        u.voice = pickVoice()
        u.rate = AVSpeechUtteranceDefaultSpeechRate * 1.02
        u.volume = volume
        synth.speak(u)
    }

    private static let tones: [String: [Double]] = [
        "alert": [880, 1175], "warn": [660, 660, 660], "soft": [740], "speed": [988, 784],
    ]

    func beep(_ kind: String) {
        let tones = Speaker.tones[kind] ?? [880]
        activate()
        player = try? AVAudioPlayer(data: Speaker.wav(tones))
        player?.delegate = self
        player?.volume = volume
        player?.play()
    }

    private func pickVoice() -> AVSpeechSynthesisVoice? {
        let all = AVSpeechSynthesisVoice.speechVoices()
        if !voiceName.isEmpty, let v = all.first(where: { $0.name == voiceName }) { return v }
        let au = all.filter { $0.language == "en-AU" }.sorted { $0.quality.rawValue > $1.quality.rawValue }
        return au.first ?? AVSpeechSynthesisVoice(language: "en-AU")
    }

    private func activate() {
        let s = AVAudioSession.sharedInstance()
        try? s.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers, .interruptSpokenAudioAndMixWithOthers])
        try? s.setActive(true)
    }

    private func deactivateSoon() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self = self, !self.synth.isSpeaking, !(self.player?.isPlaying ?? false) else { return }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) { deactivateSoon() }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) { deactivateSoon() }
    func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully flag: Bool) { deactivateSoon() }

    // Short sine tones as a WAV file in memory (same tones as the website).
    static func wav(_ tones: [Double]) -> Data {
        let rate = 22050.0
        var samples: [Int16] = []
        for f in tones {
            let n = Int(rate * 0.25)
            for i in 0..<n {
                let t = Double(i) / rate
                let env = min(1, t / 0.02) * max(0, 1 - max(0, t - 0.02) / 0.2)
                samples.append(Int16(sin(2 * Double.pi * f * t) * env * 0.35 * 32767))
            }
            samples.append(contentsOf: [Int16](repeating: 0, count: Int(rate * 0.01)))
        }
        var d = Data()
        func text(_ s: String) { d.append(s.data(using: .ascii)!) }
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        text("RIFF"); u32(36 + bytes); text("WAVE")
        text("fmt "); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate) * 2); u16(2); u16(16)
        text("data"); u32(bytes)
        for s in samples { u16(UInt16(bitPattern: s)) }
        return d
    }
}
