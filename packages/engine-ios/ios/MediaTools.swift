import AVFoundation
import CryptoKit
import UIKit

/// File/media helpers; always called from background tasks (WARN-09).
enum MediaTools {
  static func hash(_ uri: String) throws -> String {
    let h = try FileHandle(forReadingFrom: CompositionBuilder.url(uri))
    defer { try? h.close() }
    var hasher = SHA256()
    while let chunk = try h.read(upToCount: 1 << 16), !chunk.isEmpty { hasher.update(data: chunk) }
    return "sha256:" + hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  static func probe(_ uri: String) async throws -> [String: Any] {
    let url = CompositionBuilder.url(uri)
    if let img = UIImage(contentsOfFile: url.path), img.cgImage != nil {
      return ["kind": "image", "duration": 0, "width": Int(img.size.width * img.scale), "height": Int(img.size.height * img.scale), "fps": 0, "hasAudio": false, "rotation": 0, "codec": "image"]
    }
    let asset = AVURLAsset(url: url)
    let duration = try await asset.load(.duration).seconds
    let audio = try await asset.loadTracks(withMediaType: .audio)
    guard let v = try await asset.loadTracks(withMediaType: .video).first else {
      return ["kind": "audio", "duration": duration, "width": 0, "height": 0, "fps": 0, "hasAudio": !audio.isEmpty, "rotation": 0, "codec": "audio"]
    }
    let (size, transform, fps) = try await v.load(.naturalSize, .preferredTransform, .nominalFrameRate)
    let r = size.applying(transform)
    let angle = Int((atan2(transform.b, transform.a) * 180 / .pi).rounded())
    return ["kind": "video", "duration": duration, "width": Int(abs(r.width)), "height": Int(abs(r.height)), "fps": Double(fps),
            "hasAudio": !audio.isEmpty, "rotation": (angle + 360) % 360, "codec": "video"]
  }

  static func thumbnails(_ uri: String, count: Int, height: Int) async throws -> [String] {
    let asset = AVURLAsset(url: CompositionBuilder.url(uri))
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: height * 4, height: height)
    let duration = try await asset.load(.duration).seconds
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thumbs", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var out = [String]()
    for i in 0..<count {
      let t = count <= 1 ? 0 : duration * Double(i) / Double(count - 1)
      let file = dir.appendingPathComponent("\(abs(uri.hashValue))_\(height)_\(i).jpg")
      if !FileManager.default.fileExists(atPath: file.path) {
        let (img, _) = try await gen.image(at: CMTime(seconds: min(t, max(0, duration - 0.05)), preferredTimescale: 600))
        try UIImage(cgImage: img).jpegData(compressionQuality: 0.8)?.write(to: file)
      }
      out.append(file.absoluteString)
    }
    return out
  }

  /// 720p proxy (WARN-10) via the hardware encoder.
  static func createProxy(_ uri: String, id: String, progress: @escaping (Double) -> Void) async throws -> String {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("proxies", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let out = dir.appendingPathComponent("\(id).mp4")
    if FileManager.default.fileExists(atPath: out.path) { return out.absoluteString }
    let asset = AVURLAsset(url: CompositionBuilder.url(uri))
    guard let s = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset1280x720) else { throw EngineError(code: "E_ENCODER", description: "proxy unavailable") }
    let tmp = dir.appendingPathComponent("\(id).tmp.mp4")
    try? FileManager.default.removeItem(at: tmp)
    s.outputURL = tmp
    s.outputFileType = .mp4
    let timer = Timer(timeInterval: 0.3, repeats: true) { _ in progress(Double(s.progress)) }
    RunLoop.main.add(timer, forMode: .common)
    await s.export()
    timer.invalidate()
    guard s.status == .completed else { throw EngineError(code: "E_ENCODER", description: s.error?.localizedDescription ?? "proxy failed") }
    try FileManager.default.moveItem(at: tmp, to: out)
    return out.absoluteString
  }

  static func importLut(_ uri: String, dest: String) throws -> [String: Any] {
    let data = try Data(contentsOf: CompositionBuilder.url(uri))
    guard data.count < 64 << 20, let text = String(data: data, encoding: .utf8) else { throw EngineError(code: "E_LUT_INVALID", description: "unreadable LUT") }
    let lut: CubeLut
    do { lut = try CubeLut.parse(text) } catch { throw EngineError(code: "E_LUT_INVALID", description: "\(error)") }
    let target = CompositionBuilder.url(dest)
    try writeAtomic(target, data)
    return ["title": lut.title, "size": lut.size, "path": target.absoluteString]
  }

  /// temp file + fsync + rename (WARN-07).
  static func writeAtomic(_ target: URL, _ data: Data) throws {
    let dir = target.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let tmp = dir.appendingPathComponent(".\(target.lastPathComponent).tmp")
    FileManager.default.createFile(atPath: tmp.path, contents: nil)
    let h = try FileHandle(forWritingTo: tmp)
    try h.write(contentsOf: data)
    try h.synchronize()
    try h.close()
    if rename(tmp.path, target.path) != 0 { throw EngineError(code: "E_IO", description: "atomic rename failed") }
  }
}
