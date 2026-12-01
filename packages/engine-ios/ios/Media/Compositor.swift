import AVFoundation
import CoreVideo
import Metal
import UIKit

/// Shared state between the engine (main thread) and the compositor (AVFoundation render queue).
/// The compositor reads `project` every frame, so parameter edits show without rebuilding.
final class RenderState {
  private let lock = NSLock()
  private var _project: EngineProject
  private var _compare: (String, Float)?
  let luts = LutStore()
  let stats = RenderStats()
  /// Roll sequences top-first; composition track id per sequence index.
  var layers: [(sequence: PlanSequence, trackID: CMPersistentTrackID)] = []
  var watermark = false
  var countStats = true

  init(project: EngineProject) { _project = project }

  var project: EngineProject {
    get { lock.lock(); defer { lock.unlock() }; return _project }
    set { lock.lock(); _project = newValue; lock.unlock() }
  }

  var compare: (String, Float)? {
    get { lock.lock(); defer { lock.unlock() }; return _compare }
    set { lock.lock(); _compare = newValue; lock.unlock() }
  }
}

final class RenderStats {
  private let lock = NSLock()
  private var times = [CFTimeInterval]()
  private(set) var rendered: Int64 = 0
  private var totalRenderSec = 0.0
  var playStartedAt: CFTimeInterval = 0
  var playStartedFrames: Int64 = 0

  func onFrame(renderSec: Double) {
    lock.lock(); defer { lock.unlock() }
    let now = CACurrentMediaTime()
    times.append(now)
    times.removeAll { now - $0 > 1 }
    rendered += 1
    totalRenderSec += renderSec
  }

  var fps: Double { lock.lock(); defer { lock.unlock() }; let now = CACurrentMediaTime(); return Double(times.filter { now - $0 <= 1 }.count) }
  var avgFrameMs: Double { lock.lock(); defer { lock.unlock() }; return rendered == 0 ? 0 : totalRenderSec * 1000 / Double(rendered) }

  func reset() {
    lock.lock(); times.removeAll(); rendered = 0; totalRenderSec = 0; playStartedAt = 0; playStartedFrames = 0; lock.unlock()
  }
}

/// Instruction carrying the render state; one instruction spans the whole timeline.
final class KliprInstruction: NSObject, AVVideoCompositionInstructionProtocol {
  let timeRange: CMTimeRange
  let enablePostProcessing = false
  let containsTweening = true
  let requiredSourceTrackIDs: [NSValue]?
  let passthroughTrackID = kCMPersistentTrackID_Invalid
  let state: RenderState

  init(timeRange: CMTimeRange, trackIDs: [CMPersistentTrackID], state: RenderState) {
    self.timeRange = timeRange
    self.requiredSourceTrackIDs = trackIDs.isEmpty ? nil : trackIDs.map { NSNumber(value: $0) }
    self.state = state
  }
}

/// Custom compositor: runs the KSL chain per layer with Metal and composites top-first rolls
/// bottom-up (premultiplied over), then text and watermark. Frames never leave the GPU (WARN-01).
final class KliprCompositor: NSObject, AVVideoCompositing {
  let sourcePixelBufferAttributes: [String: any Sendable]? = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferMetalCompatibilityKey as String: true]
  let requiredPixelBufferAttributesForRenderContext: [String: any Sendable] = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferMetalCompatibilityKey as String: true]
  private let queue = DispatchQueue(label: "app.klipr.compositor")
  private var renderers = [String: ClipRenderer]()
  private var textRenderer: TextRenderer?
  private var accum: MTLTexture?
  private var size = (0, 0)
  private var images = [String: MTLTexture]()

  func renderContextChanged(_ newRenderContext: AVVideoCompositionRenderContext) {
    queue.sync {
      let s = newRenderContext.size
      size = (Int(s.width), Int(s.height))
      renderers.removeAll() // release GPU textures sized for the old context (WARN-11)
      textRenderer = nil
      accum = nil
    }
  }

  func startRequest(_ request: AVAsynchronousVideoCompositionRequest) {
    queue.async {
      let started = CACurrentMediaTime()
      do {
        guard let ins = request.videoCompositionInstruction as? KliprInstruction, let metal = KliprMetal.shared,
              let outPB = request.renderContext.newPixelBuffer(), let out = metal.texture(from: outPB),
              let cmd = metal.queue.makeCommandBuffer() else { throw EngineError(code: "E_GPU", description: "compositor setup failed") }
        let state = ins.state
        let project = state.project
        let (w, h) = self.size
        if self.accum == nil { self.accum = metal.renderTarget(w, h) }
        let accum = self.accum!
        let t = request.compositionTime.seconds
        try metal.draw(cmd, program: "solid", textures: [], uniforms: [project.canvas.background.x, project.canvas.background.y, project.canvas.background.z, project.canvas.background.w], target: accum)
        // Bottom-up: layers are stored top-first.
        for (seq, trackID) in state.layers.reversed() {
          guard let item = seq.items.first(where: { t >= $0.start && t < $0.end }),
                case let .video(clip)? = project.clip(item.clipId) else { continue }
          let src: MTLTexture
          if item.isImage {
            guard let tex = self.image(item.mediaId, project: project, metal: metal) else { continue }
            src = tex
          } else {
            guard let pb = request.sourceFrame(byTrackID: trackID), let tex = metal.texture(from: pb) else { continue }
            src = tex
          }
          let key = item.clipId
          let r = self.renderers[key] ?? ClipRenderer(metal: metal, width: w, height: h)
          self.renderers[key] = r
          let (layer, opacity) = try r.render(cmd, clip: clip, project: project, luts: state.luts, compare: state.compare, t: t,
                                              source: src, sourceW: src.width, sourceH: src.height, incoming: item.incoming, outgoing: item.outgoing)
          try metal.draw(cmd, program: "blit", textures: [layer], uniforms: [opacity, 0, 0, 0], target: accum, blend: true, clear: false)
        }
        if self.textRenderer == nil { self.textRenderer = TextRenderer(metal: metal, width: w, height: h) }
        try self.textRenderer!.draw(cmd, project: project, t: t, watermark: state.watermark, target: accum)
        try metal.draw(cmd, program: "blit", textures: [accum], uniforms: [1, 0, 0, 0], target: out)
        cmd.commit()
        cmd.waitUntilCompleted()
        // Drop renderers of clips that are gone.
        let liveIds = Set(state.layers.flatMap { $0.sequence.items.map { $0.clipId } })
        self.renderers = self.renderers.filter { liveIds.contains($0.key) }
        if state.countStats { state.stats.onFrame(renderSec: CACurrentMediaTime() - started) }
        request.finish(withComposedVideoFrame: outPB)
      } catch {
        request.finish(with: error)
      }
    }
  }

  func cancelAllPendingVideoCompositionRequests() {
    queue.sync {}
  }

  private func image(_ mediaId: String, project: EngineProject, metal: KliprMetal) -> MTLTexture? {
    if let t = images[mediaId] { return t }
    guard let m = project.media[mediaId] else { return nil }
    let url = URL(string: m.localUri).flatMap { $0.isFileURL ? $0 : nil } ?? URL(fileURLWithPath: m.localUri)
    let loader = MTKTextureLoaderShim(device: metal.device)
    let tex = loader.load(url)
    images[mediaId] = tex
    return tex
  }
}

import MetalKit

private struct MTKTextureLoaderShim {
  let device: MTLDevice
  func load(_ url: URL) -> MTLTexture? {
    try? MTKTextureLoader(device: device).newTexture(URL: url, options: [.SRGB: false, .origin: MTKTextureLoader.Origin.topLeft])
  }
}
