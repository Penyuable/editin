import AVFoundation
import MetalKit
import UIKit

/// iOS engine: AVPlayer + custom compositor for preview (pulled into an MTKView),
/// AVAssetExportSession with the same composition for export (same pipeline, PRD section 6).
final class Engine: NSObject {
  typealias Emit = (String, [String: Any]) -> Void

  private let emit: Emit
  private var raw: [String: Any]?
  private var resolved = Resolved()
  private(set) var state: RenderState?
  private var structureKey: String?
  private let player = AVPlayer()
  private var output: AVPlayerItemVideoOutput?
  private var timeObserver: Any?
  private var quality = "auto"
  private var exportSession: AVAssetExportSession?
  private var previewHeight = 0
  private var lastSeekStart: CFTimeInterval = 0
  private(set) var lastSeekMs = 0.0
  weak var view: MTKView?

  init(emit: @escaping Emit) {
    self.emit = emit
    super.init()
    player.automaticallyWaitsToMinimizeStalling = false
    timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 20), queue: .main) { [weak self] t in
      guard let self, self.player.rate != 0 else { return }
      self.emit("onTimeUpdate", ["time": t.seconds])
    }
    NotificationCenter.default.addObserver(self, selector: #selector(thermalChanged), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
  }

  deinit {
    if let o = timeObserver { player.removeTimeObserver(o) }
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func thermalChanged() {
    DispatchQueue.main.async { if self.quality == "auto" { self.rebuild(force: true) } }
  }

  // MARK: project

  func loadProject(_ projectJson: String, _ resolvedJson: String) throws {
    guard let json = try JSONSerialization.jsonObject(with: Data(projectJson.utf8)) as? [String: Any] else { throw EngineError(code: "E_PROJECT_INVALID", description: "not an object") }
    resolved = EngineProject.parseResolved(try JSONSerialization.jsonObject(with: Data(resolvedJson.utf8)) as? [String: Any])
    let project = try EngineProject(json: json, resolved: resolved)
    raw = json
    DispatchQueue.main.async {
      self.state = RenderState(project: project)
      self.structureKey = nil
      self.rebuild(force: true)
    }
  }

  func applyPatches(_ patchesJson: String, _ resolvedJson: String) throws {
    guard var json = raw else { throw EngineError(code: "E_PROJECT_INVALID", description: "no project loaded") }
    guard let patches = try JSONSerialization.jsonObject(with: Data(patchesJson.utf8)) as? [[String: Any]] else { throw EngineError(code: "E_PROJECT_INVALID", description: "bad patches") }
    try JsonPatch.apply(&json, patches)
    resolved = EngineProject.parseResolved(try JSONSerialization.jsonObject(with: Data(resolvedJson.utf8)) as? [String: Any])
    let project = try EngineProject(json: json, resolved: resolved)
    raw = json
    DispatchQueue.main.async {
      self.state?.project = project
      self.rebuild(force: false)
    }
  }

  private func structure(_ p: EngineProject) -> String {
    var s = "\(p.canvas.width)x\(p.canvas.height)@\(p.canvas.fps)|\(quality)|\(previewHeight)"
    for t in p.tracks {
      s += "|\(t.id)\(t.muted)\(t.hidden)"
      for c in t.clips {
        s += ";\(c.id)\(c.start)\(c.duration)"
        if case let .video(v) = c { s += "\(v.mediaId)\(v.inS)\(v.outS)\(v.speed)\(v.transitionOut.map { "\($0.type)\($0.duration)" } ?? "")" }
        if case let .audio(a) = c { s += "\(a.mediaId)\(a.inS)\(a.outS)\(a.speed)\(a.volume)\(a.fadeIn)\(a.fadeOut)" }
      }
    }
    for m in p.media.values.sorted(by: { $0.id < $1.id }) { s += "#\(m.id)\(m.localUri)\(m.proxyUri ?? "")" }
    return s
  }

  private func previewSize(_ p: EngineProject) -> CGSize {
    let canvasShort = min(p.canvas.width, p.canvas.height)
    let hot = ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue
    let short: Int
    switch quality {
    case "proxy": short = 720
    case "full": short = canvasShort
    default: short = hot ? 720 : min(1080, canvasShort)
    }
    previewHeight = short
    let scale = Double(short) / Double(canvasShort)
    return CGSize(width: (Int(Double(p.canvas.width) * scale) / 2) * 2, height: (Int(Double(p.canvas.height) * scale) / 2) * 2)
  }

  private func rebuild(force: Bool) {
    guard let s = state else { return }
    let p = s.project
    let size = previewSize(p)
    // Audio volumes are baked into the AVAudioMix, so they are part of the key on iOS.
    let key = structure(p) + p.tracks.flatMap { $0.clips }.map { c -> String in
      if case let .video(v) = c { return "\(v.volume)\(v.fadeIn)\(v.fadeOut)" }
      return ""
    }.joined()
    if !force && key == structureKey { refreshFrame(); return }
    structureKey = key
    let wasPlaying = player.rate != 0
    let pos = player.currentTime()
    Task { @MainActor in
      do {
        let built = try await CompositionBuilder.build(project: p, state: s, renderSize: size, fps: p.canvas.fps, forExport: false)
        let item = AVPlayerItem(asset: built.asset)
        item.videoComposition = built.videoComposition
        item.audioMix = built.audioMix
        let out = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferMetalCompatibilityKey as String: true])
        item.add(out)
        self.output = out
        self.player.replaceCurrentItem(with: item)
        await self.player.seek(to: pos, toleranceBefore: .zero, toleranceAfter: .zero)
        if wasPlaying {
          self.player.play()
        } else {
          // A successful rebuild clears a previous preview error in the UI.
          self.emit("onStateChange", ["state": "paused"])
        }
      } catch {
        self.emit("onError", ["code": (error as? EngineError)?.code ?? "E_PROJECT_INVALID", "message": "\(error)", "recoverable": true])
      }
    }
  }

  /// Re-render the current frame while paused (parameter edits).
  private func refreshFrame() {
    guard player.rate == 0, let item = player.currentItem else { return }
    let t = item.currentTime()
    item.videoComposition = item.videoComposition?.mutableCopy() as? AVVideoComposition
    player.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero)
  }

  // MARK: transport

  func play() { DispatchQueue.main.async { self.state?.stats.playStartedAt = CACurrentMediaTime(); self.state?.stats.playStartedFrames = self.state?.stats.rendered ?? 0; self.player.play(); self.emit("onStateChange", ["state": "playing"]) } }
  func pause() { DispatchQueue.main.async { self.player.pause(); self.emit("onStateChange", ["state": "paused"]) } }

  func seek(_ t: Double, exact: Bool) {
    DispatchQueue.main.async {
      self.lastSeekStart = CACurrentMediaTime()
      let tol = exact ? CMTime.zero : CMTime(value: 1, timescale: 10)
      self.player.seek(to: CompositionBuilder.time(max(0, t)), toleranceBefore: tol, toleranceAfter: tol) { _ in
        self.lastSeekMs = (CACurrentMediaTime() - self.lastSeekStart) * 1000
      }
      if !exact { self.emit("onTimeUpdate", ["time": t]) }
    }
  }

  func setPreviewQuality(_ q: String) { DispatchQueue.main.async { self.quality = q; self.rebuild(force: true) } }

  func setCompareSplit(_ clipId: String, _ x: Double) {
    DispatchQueue.main.async {
      self.state?.compare = x < 0 ? nil : (clipId, Float(x))
      self.refreshFrame()
    }
  }

  // MARK: display (MTKView pull)

  func draw(in view: MTKView) {
    guard let out = output, let metal = KliprMetal.shared, let drawable = view.currentDrawable else { return }
    let t = out.itemTime(forHostTime: CACurrentMediaTime())
    guard out.hasNewPixelBuffer(forItemTime: t), let pb = out.copyPixelBuffer(forItemTime: t, itemTimeForDisplay: nil),
          let tex = metal.texture(from: pb), let cmd = metal.queue.makeCommandBuffer() else { return }
    // Aspect-fit: draw into the drawable with a viewport matching the frame aspect.
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = drawable.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0.055, green: 0.059, blue: 0.071, alpha: 1)
    pass.colorAttachments[0].storeAction = .store
    guard let enc = cmd.makeRenderCommandEncoder(descriptor: pass), let pipe = try? metal.pipeline("blit", format: drawable.texture.pixelFormat) else { return }
    let dw = Double(drawable.texture.width), dh = Double(drawable.texture.height)
    let fa = Double(tex.width) / Double(tex.height)
    let (vw, vh) = dw / dh > fa ? (dh * fa, dh) : (dw, dw / fa)
    enc.setViewport(MTLViewport(originX: (dw - vw) / 2, originY: (dh - vh) / 2, width: vw, height: vh, znear: 0, zfar: 1))
    enc.setRenderPipelineState(pipe)
    enc.setFragmentTexture(tex, index: 0)
    var u: [Float] = [1, 0, 0, 0]
    enc.setFragmentBytes(&u, length: 16, index: 0)
    enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    enc.endEncoding()
    cmd.present(drawable)
    cmd.commit()
  }

  // MARK: export

  func export(width: Int, height: Int, fps: Int, codec: String, bitrate: Int, watermark: Bool, outputUri: String) async throws -> [String: Any] {
    guard let s = state else { throw EngineError(code: "E_PROJECT_INVALID", description: "no project loaded") }
    await MainActor.run { player.pause() }
    let snapshot = RenderState(project: s.project)
    snapshot.watermark = watermark
    snapshot.countStats = false
    let built = try await CompositionBuilder.build(project: snapshot.project, state: snapshot, renderSize: CGSize(width: width, height: height), fps: fps, forExport: true)
    let hevcOK = AVAssetExportSession.allExportPresets().contains(AVAssetExportPresetHEVCHighestQuality)
    let useHevc = codec == "hevc" && hevcOK
    // Note: AVAssetExportSession picks the bitrate from the preset; an explicit bitrate needs the
    // AVAssetWriter path (open item in docs/engine.md).
    guard let session = AVAssetExportSession(asset: built.asset, presetName: useHevc ? AVAssetExportPresetHEVCHighestQuality : AVAssetExportPresetHighestQuality) else {
      throw EngineError(code: "E_ENCODER", description: "export session unavailable")
    }
    let url = CompositionBuilder.url(outputUri)
    let tmp = url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).part.mp4")
    try? FileManager.default.removeItem(at: tmp)
    session.outputURL = tmp
    session.outputFileType = .mp4
    session.videoComposition = built.videoComposition
    session.audioMix = built.audioMix
    session.shouldOptimizeForNetworkUse = true
    exportSession = session
    let started = CACurrentMediaTime()
    let bg = await UIApplication.shared.beginBackgroundTask(withName: "klipr-export")
    emit("onStateChange", ["state": "exporting"])
    let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
      self?.emit("onProgress", ["kind": "export", "id": url.lastPathComponent, "progress": Double(session.progress)])
    }
    RunLoop.main.add(timer, forMode: .common)
    await session.export()
    timer.invalidate()
    await UIApplication.shared.endBackgroundTask(bg)
    exportSession = nil
    emit("onStateChange", ["state": "paused"])
    switch session.status {
    case .completed:
      try? FileManager.default.removeItem(at: url)
      try FileManager.default.moveItem(at: tmp, to: url)
      return ["uri": url.absoluteString, "durationMs": Int((CACurrentMediaTime() - started) * 1000), "codec": useHevc ? "hevc" : "h264", "usedFallback": codec == "hevc" && !useHevc]
    case .cancelled:
      throw EngineError(code: "E_EXPORT_CANCELLED", description: "export cancelled")
    default:
      throw EngineError(code: "E_ENCODER", description: session.error?.localizedDescription ?? "export failed")
    }
  }

  func cancelExport() { exportSession?.cancelExport() }

  // MARK: stats

  func stats() -> [String: Any] {
    let st = state?.stats
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
    let kr = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: 1) { task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count) } }
    let memMb = kr == KERN_SUCCESS ? Double(info.resident_size) / 1_048_576 : 0
    let expected = (st?.playStartedAt ?? 0) > 0 && player.rate != 0 ? Int64((CACurrentMediaTime() - st!.playStartedAt) * Double(state?.project.canvas.fps ?? 30)) : 0
    let rendered = (st?.rendered ?? 0) - (st?.playStartedFrames ?? 0)
    let thermal: String
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: thermal = "nominal"
    case .fair: thermal = "fair"
    case .serious: thermal = "serious"
    default: thermal = "critical"
    }
    var sys = utsname()
    uname(&sys)
    let model = withUnsafeBytes(of: &sys.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
    return ["fps": st?.fps ?? 0, "droppedFrames": max(0, expected - rendered), "renderedFrames": st?.rendered ?? 0, "memoryMb": memMb,
            "frameTimeMs": st?.avgFrameMs ?? 0, "lastSeekMs": lastSeekMs, "thermal": thermal, "previewHeight": previewHeight, "device": "Apple \(model)"]
  }

  func resetStats() { state?.stats.reset() }

  func release() {
    player.replaceCurrentItem(with: nil)
    exportSession?.cancelExport()
    state?.luts.removeAll()
  }
}
