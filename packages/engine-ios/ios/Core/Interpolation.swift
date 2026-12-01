import Foundation

/// Port of packages/project-model/src/interpolate.ts (canonical). Arithmetic order is kept
/// identical so results match test-vectors/keyframes.json (TUGAS 4.1).
enum Ease: Equatable {
  case linear
  case hold
  case bezier(Double, Double, Double, Double)

  static let easeIn = Ease.bezier(0.42, 0, 1, 1)
  static let easeOut = Ease.bezier(0, 0, 0.58, 1)
  static let easeInOut = Ease.bezier(0.42, 0, 0.58, 1)
}

struct Keyframe {
  let t: Double
  let v: [Double]
  let ease: Ease
}

/// `{ value }` or `{ keyframes }`; scalars are 1-element arrays.
enum Anim {
  case value([Double])
  case keys([Keyframe])

  func sample(_ time: Double) -> [Double] { Interpolation.sample(self, time) }
  func sample1(_ time: Double) -> Double { sample(time)[0] }
}

enum Interpolation {
  private static let newtonIterations = 8
  private static let bisectionIterations = 30
  private static let epsilon = 1e-7
  private static let minSlope = 1e-6

  static func cubicBezier(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double, _ u: Double) -> Double {
    if u <= 0 { return 0 }
    if u >= 1 { return 1 }
    let cx = 3 * x1
    let bx = 3 * (x2 - x1) - cx
    let ax = 1 - cx - bx
    let cy = 3 * y1
    let by = 3 * (y2 - y1) - cy
    let ay = 1 - cy - by
    func sampleX(_ s: Double) -> Double { ((ax * s + bx) * s + cx) * s }
    func sampleY(_ s: Double) -> Double { ((ay * s + by) * s + cy) * s }
    func slopeX(_ s: Double) -> Double { (3 * ax * s + 2 * bx) * s + cx }

    var s = u
    for _ in 0..<newtonIterations {
      let x = sampleX(s) - u
      if abs(x) < epsilon { return sampleY(s) }
      let d = slopeX(s)
      if abs(d) < minSlope { break }
      s = s - x / d
    }
    var lo = 0.0
    var hi = 1.0
    s = u
    for _ in 0..<bisectionIterations {
      let x = sampleX(s)
      if abs(x - u) < epsilon { break }
      if u > x { lo = s } else { hi = s }
      s = (lo + hi) / 2
    }
    return sampleY(s)
  }

  static func applyEase(_ ease: Ease, _ u: Double) -> Double {
    switch ease {
    case .linear: return u
    case .hold: return u >= 1 ? 1 : 0
    case let .bezier(x1, y1, x2, y2): return cubicBezier(x1, y1, x2, y2, u)
    }
  }

  static func sample(_ anim: Anim, _ time: Double) -> [Double] {
    guard case let .keys(kfs) = anim else {
      if case let .value(v) = anim { return v }
      return [0]
    }
    let first = kfs[0]
    let last = kfs[kfs.count - 1]
    if time <= first.t { return first.v }
    if time >= last.t { return last.v }
    var lo = 0
    var hi = kfs.count - 1
    while lo < hi {
      let mid = (lo + hi + 1) >> 1
      if kfs[mid].t <= time { lo = mid } else { hi = mid - 1 }
    }
    let a = kfs[lo]
    let b = kfs[lo + 1]
    let u = (time - a.t) / (b.t - a.t)
    let e = applyEase(a.ease, u)
    return zip(a.v, b.v).map { $0 + ($1 - $0) * e }
  }
}
