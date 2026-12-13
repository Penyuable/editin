import ExpoModulesCore
import MetalKit

/// Expo module "VideoEngine" (TUGAS 1.1). Contract: packages/engine-js/src/index.ts.
public class VideoEngineModule: Module {
  static weak var current: VideoEngineModule?
  lazy var engine = Engine { [weak self] name, payload in self?.sendEvent(name, payload) }

  public func definition() -> ModuleDefinition {
    Name("VideoEngine")
    Events("onProgress", "onError", "onTimeUpdate", "onStateChange")

    OnCreate { VideoEngineModule.current = self }

    AsyncFunction("loadProject") { (projectJson: String, resolvedJson: String) in try self.engine.loadProject(projectJson, resolvedJson) }
    AsyncFunction("applyPatches") { (patchesJson: String, resolvedJson: String) in try self.engine.applyPatches(patchesJson, resolvedJson) }
    Function("play") { self.engine.play() }
    Function("pause") { self.engine.pause() }
    Function("seek") { (time: Double, exact: Bool) in self.engine.seek(time, exact: exact) }
    Function("setPreviewQuality") { (q: String) in self.engine.setPreviewQuality(q) }
    Function("setCompareSplit") { (clipId: String, x: Double) in self.engine.setCompareSplit(clipId, x) }

    AsyncFunction("export") { (o: [String: Any]) -> [String: Any] in
      try await self.engine.export(width: o["width"] as? Int ?? 1080, height: o["height"] as? Int ?? 1920, fps: o["fps"] as? Int ?? 30,
                                   codec: o["codec"] as? String ?? "h264", bitrate: o["bitrate"] as? Int ?? 0,
                                   watermark: o["watermark"] as? Bool ?? true, outputUri: o["outputUri"] as? String ?? "")
    }
    Function("cancelExport") { self.engine.cancelExport() }

    AsyncFunction("probeMedia") { (uri: String) -> [String: Any] in try await MediaTools.probe(uri) }
    AsyncFunction("hashFile") { (uri: String) -> String in try MediaTools.hash(uri) }
    AsyncFunction("copyFile") { (uri: String, dest: String) in
      try MediaTools.writeAtomic(CompositionBuilder.url(dest), try Data(contentsOf: CompositionBuilder.url(uri), options: .mappedIfSafe))
    }
    AsyncFunction("createProxy") { (uri: String, id: String) -> String in
      try await MediaTools.createProxy(uri, id: id) { p in self.sendEvent("onProgress", ["kind": "proxy", "id": id, "progress": p]) }
    }
    AsyncFunction("generateThumbnails") { (uri: String, count: Int, height: Int) -> [String] in try await MediaTools.thumbnails(uri, count: count, height: height) }
    AsyncFunction("importLut") { (uri: String, dest: String) -> [String: Any] in try MediaTools.importLut(uri, dest: dest) }
    AsyncFunction("writeFileAtomic") { (path: String, contents: String) in try MediaTools.writeAtomic(CompositionBuilder.url(path), Data(contents.utf8)) }
    Function("getStats") { self.engine.stats() }
    Function("resetStats") { self.engine.resetStats() }
    // iOS crashes are collected by the system / Sentry; no on-device report yet.
    Function("takeLastCrash") { () -> String? in nil }
    // Android releases its decoders here; the iOS player is kept (AVPlayer frees them itself).
    Function("unload") { self.engine.pause() }
    Function("refreshPreview") { }
    // No paused-preview redraw debounce on iOS: SwiftUI/AVPlayerLayer shows edits immediately.
    Function("flushPreview") { }

    View(VideoEngineView.self) {}

    OnDestroy { self.engine.release() }
  }
}

/// Preview view: MTKView pulling frames from the engine's AVPlayerItemVideoOutput.
public class VideoEngineView: ExpoView, MTKViewDelegate {
  private let mtk = MTKView()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    mtk.device = KliprMetal.shared?.device
    mtk.colorPixelFormat = .bgra8Unorm
    mtk.preferredFramesPerSecond = 60
    mtk.framebufferOnly = true
    mtk.delegate = self
    mtk.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    clipsToBounds = true
    addSubview(mtk)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    mtk.frame = bounds
  }

  public func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

  public func draw(in view: MTKView) {
    VideoEngineModule.current?.engine.draw(in: view)
  }
}
