import Foundation

/// Same plan as CompositionPlan.kt so both platforms layer and transition identically:
/// one roll per video track, two ("A/B") when it has transitions; roll 0 above roll 1;
/// sequences ordered top layer first; transparent where a roll has no clip.
struct TransitionRole { let type: String; let window: TransitionWindow; let onTop: Bool }

struct PlanClipItem {
  let clipId: String
  let mediaId: String
  let isImage: Bool
  let start: Double
  var end: Double
  let sourceIn: Double
  var sourceOut: Double
  let speed: Double
  let incoming: TransitionRole?
  var outgoing: TransitionRole?
}

struct PlanSequence {
  enum Kind { case video, audio }
  let trackId: String
  let roll: Int
  let kind: Kind
  let muted: Bool
  let items: [PlanClipItem]
}

struct CompositionPlan {
  let sequences: [PlanSequence]
  let duration: Double

  static func build(_ p: EngineProject) -> CompositionPlan {
    let eps = 1e-6
    let duration = max(p.duration, 1.0 / Double(p.canvas.fps))
    var out = [PlanSequence]()
    for track in p.tracks.filter({ $0.type == "video" && !$0.hidden }).reversed() {
      let clips: [VideoClip] = track.clips.compactMap { if case let .video(v) = $0 { return v } else { return nil } }
      if clips.isEmpty { continue }
      var windows: [TransitionWindow?] = clips.enumerated().map { i, c in
        guard i < clips.count - 1, let w = p.transitionWindow(track, c), w.length > eps,
              p.nextAdjacent(track, .video(c))?.id == clips[i + 1].id else { return nil }
        return w
      }
      var roll = [Int](repeating: 0, count: clips.count)
      for i in 1..<max(1, clips.count) { roll[i] = windows[i - 1] != nil ? 1 - roll[i - 1] : roll[i - 1] }
      var perRoll: [[PlanClipItem]] = [[], []]
      for (i, c) in clips.enumerated() {
        var winIn = i > 0 ? windows[i - 1] : nil
        let winOut = windows[i]
        let r = roll[i]
        if var w = winIn, let prev = perRoll[r].last {
          let overlap = prev.end - (c.start - w.before)
          if overlap > eps {
            w.before = max(0, w.before - overlap)
            winIn = w
            windows[i - 1] = w
          }
        }
        let isImage = p.media[c.mediaId]?.kind == "image"
        let before = winIn?.before ?? 0
        let after = winOut?.after ?? 0
        perRoll[r].append(PlanClipItem(
          clipId: c.id, mediaId: c.mediaId, isImage: isImage, start: c.start - before, end: c.end + after,
          sourceIn: c.inS - before * c.speed, sourceOut: c.outS + after * c.speed, speed: c.speed,
          incoming: winIn.map { TransitionRole(type: clips[i - 1].transitionOut!.type, window: $0, onTop: r == 0) },
          outgoing: winOut.map { TransitionRole(type: c.transitionOut!.type, window: $0, onTop: r == 0) }))
      }
      for r in 0..<2 {
        perRoll[r] = perRoll[r].map { item in
          guard let idx = clips.firstIndex(where: { $0.id == item.clipId }), let w = windows[idx], let o = item.outgoing else { return item }
          var copy = item
          copy.outgoing = TransitionRole(type: o.type, window: w, onTop: o.onTop)
          copy.end = clips[idx].end + w.after
          copy.sourceOut = clips[idx].outS + w.after * clips[idx].speed
          return copy
        }
      }
      for r in 0..<2 where !perRoll[r].isEmpty {
        out.append(PlanSequence(trackId: track.id, roll: r, kind: .video, muted: track.muted, items: perRoll[r].sorted { $0.start < $1.start }))
      }
    }
    for track in p.tracks where track.type == "audio" && !track.muted {
      let items: [PlanClipItem] = track.clips.compactMap {
        guard case let .audio(a) = $0 else { return nil }
        return PlanClipItem(clipId: a.id, mediaId: a.mediaId, isImage: false, start: a.start, end: a.start + a.duration,
                            sourceIn: a.inS, sourceOut: a.outS, speed: a.speed, incoming: nil, outgoing: nil)
      }
      if !items.isEmpty { out.append(PlanSequence(trackId: track.id, roll: 0, kind: .audio, muted: false, items: items)) }
    }
    return CompositionPlan(sequences: out, duration: duration)
  }
}
