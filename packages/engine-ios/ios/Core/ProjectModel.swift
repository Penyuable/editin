import Foundation

/// Typed view of the project JSON (schemaVersion 1). Mirrors ProjectModel.kt.
struct EngineError: Error, CustomStringConvertible {
  let code: String
  let description: String
}

struct Canvas { let width: Int; let height: Int; let fps: Int; let background: SIMD4<Float> /* premultiplied RGBA */ }

struct MediaRef { let id: String; let kind: String; let localUri: String; let proxyUri: String?; let duration: Double; let width: Int; let height: Int; let hasAudio: Bool }

struct ClipTransform { let position: Anim; let scale: Anim; let rotation: Anim; let opacity: Anim }

struct ClipEffect { let id: String; let type: String; let enabled: Bool; let intensity: Double; let params: [String: Anim] }

struct ClipTransition { let type: String; let duration: Double }

struct Grade {
  var exposure = 0.0, contrast = 0.0, highlights = 0.0, shadows = 0.0, temperature = 0.0, tint = 0.0, saturation = 0.0
  var master: [[Double]]?, r: [[Double]]?, g: [[Double]]?, b: [[Double]]?
  var hsl: [[Double]]? // 8 x (h,s,l)
  var lutAssetId: String?
  var lutIntensity = 0.0

  static let hslColors = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"]
  var hasCurves: Bool { master != nil || r != nil || g != nil || b != nil }
  var isNeutral: Bool {
    exposure == 0 && contrast == 0 && highlights == 0 && shadows == 0 && temperature == 0 && tint == 0 && saturation == 0 &&
      !hasCurves && hsl == nil && lutAssetId == nil
  }
  var curveKey: String { [master, r, g, b].map { c in c.map { $0.map { "\($0[0]),\($0[1])" }.joined(separator: ";") } ?? "-" }.joined(separator: "|") }
}

struct TextStyle {
  let fontFamily: String; let fontAssetId: String?; let size: Double; let color: SIMD4<Float>; let align: String
  let bold: Bool; let italic: Bool; let outlineColor: SIMD4<Float>?; let outlineWidth: Double
  let shadowColor: SIMD4<Float>?; let shadowBlur: Double; let shadowOffset: [Double]
}

enum Clip {
  case video(VideoClip)
  case audio(AudioClip)
  case text(TextClip)

  var id: String { switch self { case let .video(c): return c.id; case let .audio(c): return c.id; case let .text(c): return c.id } }
  var start: Double { switch self { case let .video(c): return c.start; case let .audio(c): return c.start; case let .text(c): return c.start } }
  var duration: Double { switch self { case let .video(c): return c.duration; case let .audio(c): return c.duration; case let .text(c): return c.duration } }
  var end: Double { start + duration }
}

struct VideoClip {
  let id: String; let start: Double; let mediaId: String; let inS: Double; let outS: Double; let speed: Double
  let transform: ClipTransform; let effects: [ClipEffect]; let grade: Grade; let transitionOut: ClipTransition?
  let volume: Double; let fadeIn: Double; let fadeOut: Double
  var duration: Double { (outS - inS) / speed }
  var end: Double { start + duration }
}

struct AudioClip {
  let id: String; let start: Double; let mediaId: String; let inS: Double; let outS: Double; let speed: Double
  let volume: Double; let fadeIn: Double; let fadeOut: Double
  var duration: Double { (outS - inS) / speed }
}

struct TextClip {
  let id: String; let start: Double; let duration: Double; let text: String; let style: TextStyle
  let transform: ClipTransform; let animInType: String; let animInDuration: Double; let animOutType: String; let animOutDuration: Double
}

struct Track { let id: String; let type: String; let muted: Bool; let hidden: Bool; let clips: [Clip] }

struct Resolved { var luts: [String: String] = [:]; var fonts: [String: String] = [:] }

struct EngineProject {
  let id: String
  let canvas: Canvas
  let tracks: [Track]
  let media: [String: MediaRef]
  let resolved: Resolved
  private let index: [String: (Int, Clip)]

  var duration: Double { tracks.flatMap { $0.clips }.map { $0.end }.max() ?? 0 }

  func clip(_ id: String) -> Clip? { index[id]?.1 }

  func nextAdjacent(_ track: Track, _ clip: Clip) -> Clip? {
    let half = 0.5 / Double(canvas.fps)
    return track.clips.first { $0.id != clip.id && abs($0.start - clip.end) < half }
  }

  func transitionWindow(_ track: Track, _ clip: VideoClip) -> TransitionWindow? {
    guard let tr = clip.transitionOut, case let .video(next)? = nextAdjacent(track, .video(clip)),
          let ma = media[clip.mediaId], let mb = media[next.mediaId] else { return nil }
    let tail = ma.kind == "image" ? Double.infinity : max(0, (ma.duration - clip.outS) / clip.speed)
    let head = mb.kind == "image" ? Double.infinity : max(0, next.inS / next.speed)
    return TransitionWindow.of(requested: tr.duration, cut: clip.end, tail: tail, head: head)
  }

  init(json: [String: Any], resolved: Resolved) throws {
    guard (json["schemaVersion"] as? Int) == 1 else { throw EngineError(code: "E_PROJECT_INVALID", description: "unsupported schemaVersion") }
    guard let id = json["id"] as? String, let c = json["canvas"] as? [String: Any] else { throw EngineError(code: "E_PROJECT_INVALID", description: "missing fields") }
    self.id = id
    canvas = Canvas(width: c["width"] as? Int ?? 1080, height: c["height"] as? Int ?? 1920, fps: c["fps"] as? Int ?? 30,
                    background: try Self.color(c["background"] as? String ?? "#000000ff"))
    var media = [String: MediaRef]()
    for m in json["media"] as? [[String: Any]] ?? [] {
      let mid = m["id"] as? String ?? ""
      media[mid] = MediaRef(id: mid, kind: m["kind"] as? String ?? "video", localUri: m["localUri"] as? String ?? "",
                            proxyUri: m["proxyUri"] as? String, duration: Self.num(m["duration"]), width: m["width"] as? Int ?? 0,
                            height: m["height"] as? Int ?? 0, hasAudio: m["hasAudio"] as? Bool ?? false)
    }
    self.media = media
    self.resolved = resolved
    var tracks = [Track]()
    var index = [String: (Int, Clip)]()
    for (ti, t) in (json["tracks"] as? [[String: Any]] ?? []).enumerated() {
      let clips = try (t["clips"] as? [[String: Any]] ?? []).map(Self.parseClip).sorted { $0.start < $1.start }
      for c in clips { index[c.id] = (ti, c) }
      tracks.append(Track(id: t["id"] as? String ?? "", type: t["type"] as? String ?? "video", muted: t["muted"] as? Bool ?? false,
                          hidden: t["hidden"] as? Bool ?? false, clips: clips))
    }
    self.tracks = tracks
    self.index = index
  }

  static func num(_ v: Any?) -> Double { (v as? NSNumber)?.doubleValue ?? 0 }

  static func parseClip(_ o: [String: Any]) throws -> Clip {
    let id = o["id"] as? String ?? ""
    let start = num(o["start"])
    switch o["kind"] as? String {
    case "video":
      let g = o["grade"] as? [String: Any] ?? [:]
      return .video(VideoClip(
        id: id, start: start, mediaId: o["mediaId"] as? String ?? "", inS: num(o["in"]), outS: num(o["out"]), speed: num(o["speed"]),
        transform: try transform(o["transform"]), effects: try (o["effects"] as? [[String: Any]] ?? []).map { e in
          ClipEffect(id: e["id"] as? String ?? "", type: e["type"] as? String ?? "", enabled: e["enabled"] as? Bool ?? true,
                     intensity: (e["intensity"] as? NSNumber)?.doubleValue ?? 1,
                     params: try (e["params"] as? [String: Any] ?? [:]).mapValues { try anim($0) })
        }, grade: try grade(g),
        transitionOut: (o["transitionOut"] as? [String: Any]).map { ClipTransition(type: $0["type"] as? String ?? "crossfade", duration: num($0["duration"])) },
        volume: (o["volume"] as? NSNumber)?.doubleValue ?? 1, fadeIn: num(o["fadeIn"]), fadeOut: num(o["fadeOut"])))
    case "audio":
      return .audio(AudioClip(id: id, start: start, mediaId: o["mediaId"] as? String ?? "", inS: num(o["in"]), outS: num(o["out"]),
                              speed: num(o["speed"]), volume: (o["volume"] as? NSNumber)?.doubleValue ?? 1, fadeIn: num(o["fadeIn"]), fadeOut: num(o["fadeOut"])))
    case "text":
      let s = o["style"] as? [String: Any] ?? [:]
      let outline = s["outline"] as? [String: Any]
      let shadow = s["shadow"] as? [String: Any]
      let ai = o["animIn"] as? [String: Any] ?? [:]
      let ao = o["animOut"] as? [String: Any] ?? [:]
      return .text(TextClip(
        id: id, start: start, duration: num(o["duration"]), text: o["text"] as? String ?? "",
        style: TextStyle(fontFamily: s["fontFamily"] as? String ?? "Helvetica", fontAssetId: s["fontAssetId"] as? String, size: num(s["size"]),
                         color: try color(s["color"] as? String ?? "#ffffffff"), align: s["align"] as? String ?? "center",
                         bold: s["bold"] as? Bool ?? false, italic: s["italic"] as? Bool ?? false,
                         outlineColor: try outline.map { try color($0["color"] as? String ?? "#000000ff") }, outlineWidth: num(outline?["width"]),
                         shadowColor: try shadow.map { try color($0["color"] as? String ?? "#000000ff") }, shadowBlur: num(shadow?["blur"]),
                         shadowOffset: (shadow?["offset"] as? [NSNumber])?.map { $0.doubleValue } ?? [0, 0]),
        transform: try transform(o["transform"]), animInType: ai["type"] as? String ?? "none", animInDuration: num(ai["duration"]),
        animOutType: ao["type"] as? String ?? "none", animOutDuration: num(ao["duration"])))
    default:
      throw EngineError(code: "E_PROJECT_INVALID", description: "unknown clip kind")
    }
  }

  static func transform(_ v: Any?) throws -> ClipTransform {
    let t = v as? [String: Any] ?? [:]
    return ClipTransform(position: try anim(t["position"] ?? ["value": [0, 0]]), scale: try anim(t["scale"] ?? ["value": 1]),
                         rotation: try anim(t["rotation"] ?? ["value": 0]), opacity: try anim(t["opacity"] ?? ["value": 1]))
  }

  static func values(_ v: Any?) throws -> [Double] {
    if let n = v as? NSNumber { return [n.doubleValue] }
    if let a = v as? [NSNumber] { return a.map { $0.doubleValue } }
    throw EngineError(code: "E_PROJECT_INVALID", description: "bad animatable value")
  }

  static func anim(_ v: Any) throws -> Anim {
    guard let o = v as? [String: Any] else { throw EngineError(code: "E_PROJECT_INVALID", description: "bad animatable") }
    if let value = o["value"] { return .value(try values(value)) }
    let kfs = try (o["keyframes"] as? [[String: Any]] ?? []).map { k in Keyframe(t: num(k["t"]), v: try values(k["v"]), ease: try ease(k["ease"])) }
    guard !kfs.isEmpty else { throw EngineError(code: "E_PROJECT_INVALID", description: "empty keyframes") }
    return .keys(kfs)
  }

  static func ease(_ e: Any?) throws -> Ease {
    if e == nil || e is NSNull { return .linear }
    if let s = e as? String {
      switch s {
      case "linear": return .linear
      case "hold": return .hold
      case "easeIn": return .easeIn
      case "easeOut": return .easeOut
      case "easeInOut": return .easeInOut
      default: throw EngineError(code: "E_PROJECT_INVALID", description: "unknown ease \(s)")
      }
    }
    if let o = e as? [String: Any], let b = o["bezier"] as? [NSNumber], b.count == 4 {
      return .bezier(b[0].doubleValue, b[1].doubleValue, b[2].doubleValue, b[3].doubleValue)
    }
    throw EngineError(code: "E_PROJECT_INVALID", description: "bad ease")
  }

  static func grade(_ o: [String: Any]) throws -> Grade {
    var g = Grade()
    g.exposure = num(o["exposure"]); g.contrast = num(o["contrast"]); g.highlights = num(o["highlights"]); g.shadows = num(o["shadows"])
    g.temperature = num(o["temperature"]); g.tint = num(o["tint"]); g.saturation = num(o["saturation"])
    let curves = o["curves"] as? [String: Any] ?? [:]
    func curve(_ k: String) -> [[Double]]? { (curves[k] as? [[NSNumber]])?.map { $0.map { $0.doubleValue } } }
    g.master = curve("master"); g.r = curve("r"); g.g = curve("g"); g.b = curve("b")
    if let hsl = o["hsl"] as? [String: [String: Any]], !hsl.isEmpty {
      g.hsl = Grade.hslColors.map { k in hsl[k].map { [num($0["h"]), num($0["s"]), num($0["l"])] } ?? [0, 0, 0] }
    }
    if let lut = o["lut"] as? [String: Any] {
      g.lutAssetId = lut["assetId"] as? String
      g.lutIntensity = (lut["intensity"] as? NSNumber)?.doubleValue ?? 1
    }
    return g
  }

  /// #RRGGBBAA -> premultiplied RGBA floats.
  static func color(_ s: String) throws -> SIMD4<Float> {
    let hex = s.hasPrefix("#") ? String(s.dropFirst()) : s
    guard hex.count == 8, let v = UInt32(hex, radix: 16) else { throw EngineError(code: "E_PROJECT_INVALID", description: "bad color \(s)") }
    let r = Float((v >> 24) & 0xff) / 255, g = Float((v >> 16) & 0xff) / 255, b = Float((v >> 8) & 0xff) / 255, a = Float(v & 0xff) / 255
    return SIMD4(r * a, g * a, b * a, a)
  }

  static func parseResolved(_ json: [String: Any]?) -> Resolved {
    Resolved(luts: json?["luts"] as? [String: String] ?? [:], fonts: json?["fonts"] as? [String: String] ?? [:])
  }
}

/// Applies @klipr/engine-js patches (Immer add/replace/remove) to a JSON tree.
enum JsonPatch {
  static func apply(_ root: inout [String: Any], _ patches: [[String: Any]]) throws {
    for p in patches {
      guard let op = p["op"] as? String, let path = p["path"] as? [Any], !path.isEmpty else {
        throw EngineError(code: "E_PROJECT_INVALID", description: "bad patch")
      }
      var node: Any = root
      try set(&node, path[...], op: op, value: p["value"])
      root = node as? [String: Any] ?? root
    }
  }

  private static func set(_ node: inout Any, _ path: ArraySlice<Any>, op: String, value: Any?) throws {
    let key = path.first!
    let rest = path.dropFirst()
    if var dict = node as? [String: Any] {
      let k = "\(key)"
      if rest.isEmpty {
        if op == "remove" { dict.removeValue(forKey: k) } else { dict[k] = value ?? NSNull() }
      } else {
        guard var child = dict[k] else { throw EngineError(code: "E_PROJECT_INVALID", description: "missing key \(k)") }
        try set(&child, rest, op: op, value: value)
        dict[k] = child
      }
      node = dict
    } else if var arr = node as? [Any] {
      if "\(key)" == "length", rest.isEmpty, op == "replace", let n = (value as? NSNumber)?.intValue {
        arr = Array(arr.prefix(n))
        node = arr
        return
      }
      guard let i = (key as? NSNumber)?.intValue ?? Int("\(key)") else { throw EngineError(code: "E_PROJECT_INVALID", description: "bad index") }
      if rest.isEmpty {
        switch op {
        case "add": arr.insert(value ?? NSNull(), at: i)
        case "replace": arr[i] = value ?? NSNull()
        case "remove": arr.remove(at: i)
        default: throw EngineError(code: "E_PROJECT_INVALID", description: "unsupported op")
        }
      } else {
        var child = arr[i]
        try set(&child, rest, op: op, value: value)
        arr[i] = child
      }
      node = arr
    } else {
      throw EngineError(code: "E_PROJECT_INVALID", description: "cannot descend into scalar")
    }
  }
}
