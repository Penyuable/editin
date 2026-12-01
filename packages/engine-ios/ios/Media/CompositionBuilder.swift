import AVFoundation

/// Builds AVMutableComposition + video composition + audio mix from the shared CompositionPlan.
struct BuiltComposition {
  let asset: AVMutableComposition
  let videoComposition: AVMutableVideoComposition
  let audioMix: AVMutableAudioMix
}

enum CompositionBuilder {
  static func time(_ s: Double) -> CMTime { CMTime(seconds: s, preferredTimescale: 60_000) }

  static func url(_ uri: String) -> URL {
    URL(string: uri).flatMap { $0.scheme != nil ? $0 : nil } ?? URL(fileURLWithPath: uri)
  }

  static func build(project p: EngineProject, state: RenderState, renderSize: CGSize, fps: Int, forExport: Bool) async throws -> BuiltComposition {
    let plan = CompositionPlan.build(p)
    let comp = AVMutableComposition()
    var layers = [(PlanSequence, CMPersistentTrackID)]()
    var audioParams = [AVMutableAudioMixInputParameters]()
    var assets = [String: AVURLAsset]()
    func asset(_ m: MediaRef) -> AVURLAsset {
      let uri = (!forExport ? m.proxyUri : nil) ?? m.localUri // proxies for preview only (WARN-10)
      if let a = assets[uri] { return a }
      let a = AVURLAsset(url: url(uri), options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
      assets[uri] = a
      return a
    }

    for seq in plan.sequences {
      switch seq.kind {
      case .video:
        guard let vtrack = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else { continue }
        let atrack = seq.muted ? nil : comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
        let params = atrack.map { AVMutableAudioMixInputParameters(track: $0) }
        for item in seq.items where !item.isImage {
          guard let m = p.media[item.mediaId] else { throw EngineError(code: "E_MEDIA_MISSING", description: "missing media") }
          let a = asset(m)
          let srcRange = CMTimeRange(start: time(max(0, item.sourceIn)), end: time(item.sourceOut))
          let at = time(item.start)
          if let src = try await a.loadTracks(withMediaType: .video).first {
            try vtrack.insertTimeRange(srcRange, of: src, at: at)
            if item.speed != 1 { vtrack.scaleTimeRange(CMTimeRange(start: at, duration: srcRange.duration), toDuration: time(item.end - item.start)) }
          }
          if let atrack, m.hasAudio, let src = try await a.loadTracks(withMediaType: .audio).first {
            try atrack.insertTimeRange(srcRange, of: src, at: at)
            if item.speed != 1 { atrack.scaleTimeRange(CMTimeRange(start: at, duration: srcRange.duration), toDuration: time(item.end - item.start)) }
            if case let .video(c)? = p.clip(item.clipId) {
              applyVolume(params!, item: item, volume: c.volume, fadeIn: c.fadeIn, fadeOut: c.fadeOut, clipStart: c.start, clipEnd: c.end)
            }
          }
        }
        if let params { audioParams.append(params) }
        layers.append((seq, vtrack.trackID))
      case .audio:
        guard let atrack = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else { continue }
        let params = AVMutableAudioMixInputParameters(track: atrack)
        for item in seq.items {
          guard let m = p.media[item.mediaId], let src = try await asset(m).loadTracks(withMediaType: .audio).first,
                case let .audio(c)? = p.clip(item.clipId) else { continue }
          let srcRange = CMTimeRange(start: time(item.sourceIn), end: time(item.sourceOut))
          try atrack.insertTimeRange(srcRange, of: src, at: time(item.start))
          if item.speed != 1 { atrack.scaleTimeRange(CMTimeRange(start: time(item.start), duration: srcRange.duration), toDuration: time(item.end - item.start)) }
          applyVolume(params, item: item, volume: c.volume, fadeIn: c.fadeIn, fadeOut: c.fadeOut, clipStart: c.start, clipEnd: c.start + c.duration)
        }
        audioParams.append(params)
      }
    }
    state.layers = layers.map { (sequence: $0.0, trackID: $0.1) }

    let vc = AVMutableVideoComposition()
    vc.customVideoCompositorClass = KliprCompositor.self
    vc.renderSize = renderSize
    vc.frameDuration = CMTime(value: 1, timescale: CMTimeScale(fps))
    vc.instructions = [KliprInstruction(timeRange: CMTimeRange(start: .zero, duration: time(plan.duration)), trackIDs: layers.map { $0.1 }, state: state)]
    let mix = AVMutableAudioMix()
    mix.inputParameters = audioParams
    return BuiltComposition(asset: comp, videoComposition: vc, audioMix: mix)
  }

  /// Volume, fades and transition crossfade ramps (same envelope as GainAudioProcessor.kt).
  static func applyVolume(_ params: AVMutableAudioMixInputParameters, item: PlanClipItem, volume: Double, fadeIn: Double, fadeOut: Double, clipStart: Double, clipEnd: Double) {
    let v = Float(volume)
    var rampInEnd = clipStart
    if let w = item.incoming?.window {
      params.setVolumeRamp(fromStartVolume: 0, toEndVolume: v, timeRange: CMTimeRange(start: time(w.start), end: time(w.end)))
      rampInEnd = w.end
    }
    if fadeIn > 0 {
      params.setVolumeRamp(fromStartVolume: 0, toEndVolume: v, timeRange: CMTimeRange(start: time(max(clipStart, rampInEnd)), duration: time(fadeIn)))
    } else {
      params.setVolume(v, at: time(max(clipStart, rampInEnd)))
    }
    if fadeOut > 0 {
      params.setVolumeRamp(fromStartVolume: v, toEndVolume: 0, timeRange: CMTimeRange(start: time(clipEnd - fadeOut), duration: time(fadeOut)))
    }
    if let w = item.outgoing?.window {
      params.setVolumeRamp(fromStartVolume: v, toEndVolume: 0, timeRange: CMTimeRange(start: time(w.start), end: time(w.end)))
    }
  }
}
