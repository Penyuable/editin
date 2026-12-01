import Foundation

/// Port of packages/project-model/src/curves.ts (monotone cubic, Fritsch–Carlson).
enum CurveTable {
  static let size = 256

  static func eval(_ points: [[Double]], _ x: Double) -> Double {
    let n = points.count
    let xs = points.map { $0[0] }
    let ys = points.map { $0[1] }
    if x <= xs[0] { return clamp01(ys[0]) }
    if x >= xs[n - 1] { return clamp01(ys[n - 1]) }
    let m = tangents(xs, ys)
    var k = 0
    while k < n - 2 && x >= xs[k + 1] { k += 1 }
    let h = xs[k + 1] - xs[k]
    let t = (x - xs[k]) / h
    let t2 = t * t
    let t3 = t2 * t
    let h00 = 2 * t3 - 3 * t2 + 1
    let h10 = t3 - 2 * t2 + t
    let h01 = -2 * t3 + 3 * t2
    let h11 = t3 - t2
    return clamp01(h00 * ys[k] + h10 * h * m[k] + h01 * ys[k + 1] + h11 * h * m[k + 1])
  }

  private static func tangents(_ xs: [Double], _ ys: [Double]) -> [Double] {
    let n = xs.count
    var d = [Double]()
    for k in 0..<(n - 1) { d.append((ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k])) }
    var m = [Double](repeating: 0, count: n)
    m[0] = d[0]
    m[n - 1] = d[n - 2]
    if n > 2 {
      for k in 1..<(n - 1) {
        let a = d[k - 1]
        let b = d[k]
        m[k] = a * b > 0 ? (a + b) / 2 : 0
      }
    }
    for k in 0..<(n - 1) {
      let dk = d[k]
      if dk == 0 {
        m[k] = 0
        m[k + 1] = 0
        continue
      }
      let alpha = m[k] / dk
      let beta = m[k + 1] / dk
      let s = alpha * alpha + beta * beta
      if s > 9 {
        let tau = 3 / s.squareRoot()
        m[k] = tau * alpha * dk
        m[k + 1] = tau * beta * dk
      }
    }
    return m
  }

  static func table(_ points: [[Double]]?) -> [Float] {
    let pts = points ?? [[0, 0], [1, 1]]
    return (0..<size).map { Float(eval(pts, Double($0) / Double(size - 1))) }
  }

  /// channel ∘ master, interleaved RGBA (mirrors composedCurveTables in the shaders reference).
  static func composedRGBA(master: [[Double]]?, r: [[Double]]?, g: [[Double]]?, b: [[Double]]?) -> [Float] {
    let mt = table(master)
    let ch = [table(r), table(g), table(b)]
    var out = [Float](repeating: 1, count: size * 4)
    for i in 0..<size {
      for c in 0..<3 { out[i * 4 + c] = Float(sampleTable(ch[c], Double(mt[i]))) }
    }
    return out
  }

  static func sampleTable(_ t: [Float], _ x: Double) -> Double {
    let p = min(1, max(0, x)) * Double(t.count - 1)
    let i = Int(p)
    let f = p - Double(i)
    let a = Double(t[i])
    let b = Double(t[min(i + 1, t.count - 1)])
    return a + (b - a) * f
  }

  private static func clamp01(_ v: Double) -> Double { v < 0 ? 0 : (v > 1 ? 1 : v) }
}

/// Port of packages/project-model/src/transition-window.ts.
struct TransitionWindow: Equatable {
  let cut: Double
  var before: Double
  let after: Double
  var start: Double { cut - before }
  var end: Double { cut + after }
  var length: Double { before + after }

  func progress(_ t: Double) -> Double { length <= 0 ? 1 : min(1, max(0, (t - start) / length)) }

  static func of(requested: Double, cut: Double, tail: Double, head: Double) -> TransitionWindow {
    let before = min(head, max(requested / 2, requested - tail))
    let after = min(tail, requested - before)
    return TransitionWindow(cut: cut, before: max(0, before), after: max(0, after))
  }
}

/// Port of packages/project-model/src/text-anim.ts.
struct TextAnimState: Equatable {
  var opacity = 1.0
  var dx = 0.0
  var dy = 0.0
  var scale = 1.0
  var reveal = 1.0

  private static let slide = 0.1

  private static func apply(_ type: String, _ p: Double, _ s: inout TextAnimState) {
    let q = 1 - p
    switch type {
    case "fade": s.opacity *= p
    case "slideUp": s.dy += q * slide; s.opacity *= p
    case "slideDown": s.dy -= q * slide; s.opacity *= p
    case "slideLeft": s.dx += q * slide; s.opacity *= p
    case "slideRight": s.dx -= q * slide; s.opacity *= p
    case "zoom": s.scale *= 0.5 + 0.5 * p; s.opacity *= p
    case "typewriter": s.reveal = min(s.reveal, p)
    default: break
    }
  }

  static func state(inType: String, inDuration: Double, outType: String, outDuration: Double, local: Double, duration: Double) -> TextAnimState {
    var s = TextAnimState()
    if inDuration > 0 && local < inDuration { apply(inType, max(0, local / inDuration), &s) }
    let remaining = duration - local
    if outDuration > 0 && remaining < outDuration { apply(outType, max(0, remaining / outDuration), &s) }
    return s
  }
}

/// Port of packages/shaders/src/lut.ts. Red changes fastest in `data`.
struct CubeLut {
  let title: String
  let size: Int
  let domainMin: SIMD3<Float>
  let domainMax: SIMD3<Float>
  let data: [Float]

  struct ParseError: Error, CustomStringConvertible { let description: String }

  static func parse(_ text: String) throws -> CubeLut {
    var title = ""
    var size = 0
    var dmin = SIMD3<Float>(0, 0, 0)
    var dmax = SIMD3<Float>(1, 1, 1)
    var data: [Float]? = nil
    var n = 0
    var lineNo = 0
    func triple(_ s: Substring) throws -> [Float] {
      let parts = s.split(whereSeparator: { $0 == " " || $0 == "\t" })
      guard parts.count == 3 else { throw ParseError(description: "line \(lineNo): expected 3 numbers") }
      return try parts.map { p in
        guard let f = Float(p), f.isFinite else { throw ParseError(description: "line \(lineNo): invalid number") }
        return f
      }
    }
    for rawLine in text.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
      lineNo += 1
      let raw = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
      if raw.isEmpty || raw.hasPrefix("#") { continue }
      let head = raw.split(whereSeparator: { $0 == " " || $0 == "\t" }).first.map(String.init) ?? ""
      let isKeyword = head.range(of: "^[A-Z_0-9]+$", options: .regularExpression) != nil && !(head.first.map { $0.isNumber || $0 == "-" || $0 == "+" || $0 == "." } ?? false)
      if isKeyword {
        let rest = raw.dropFirst(head.count).trimmingCharacters(in: .whitespaces)
        switch head {
        case "TITLE": title = rest.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        case "LUT_3D_SIZE":
          guard let s = Int(rest), s >= 2, s <= 65 else { throw ParseError(description: "line \(lineNo): unsupported LUT_3D_SIZE \(rest)") }
          size = s
          data = [Float](repeating: 0, count: s * s * s * 3)
        case "LUT_1D_SIZE": throw ParseError(description: "line \(lineNo): 1D LUTs are not supported")
        case "DOMAIN_MIN": let v = try triple(Substring(rest)); dmin = SIMD3(v[0], v[1], v[2])
        case "DOMAIN_MAX": let v = try triple(Substring(rest)); dmax = SIMD3(v[0], v[1], v[2])
        case "LUT_3D_INPUT_RANGE":
          let p = rest.split(separator: " ").compactMap { Float($0) }
          guard p.count == 2 else { throw ParseError(description: "line \(lineNo): bad LUT_3D_INPUT_RANGE") }
          dmin = SIMD3(repeating: p[0]); dmax = SIMD3(repeating: p[1])
        default: break
        }
        continue
      }
      guard data != nil else { throw ParseError(description: "line \(lineNo): data before LUT_3D_SIZE") }
      guard n < size * size * size else { throw ParseError(description: "line \(lineNo): too many data lines") }
      let v = try triple(Substring(raw))
      data![n * 3] = v[0]; data![n * 3 + 1] = v[1]; data![n * 3 + 2] = v[2]
      n += 1
    }
    guard let d = data else { throw ParseError(description: "missing LUT_3D_SIZE") }
    guard n == size * size * size else { throw ParseError(description: "expected \(size * size * size) entries, got \(n)") }
    guard dmax.x > dmin.x, dmax.y > dmin.y, dmax.z > dmin.z else { throw ParseError(description: "DOMAIN_MAX must be greater than DOMAIN_MIN") }
    return CubeLut(title: title, size: size, domainMin: dmin, domainMax: dmax, data: d)
  }
}
