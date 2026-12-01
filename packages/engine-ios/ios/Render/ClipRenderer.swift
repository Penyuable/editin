import Foundation
import Metal

/// Same per-clip chain as ClipRenderer.kt:
/// layer -> effects -> grade -> [split] -> transition role -> opacity (premultiplied output).
/// Uniform layouts are identical to Android (vec4 arrays from the KSL generator).
final class ClipRenderer {
  private let metal: KliprMetal
  private let width: Int
  private let height: Int
  private var a: MTLTexture
  private var b: MTLTexture
  private var pre: MTLTexture?
  private var curveTex: MTLTexture?
  private var curveKey: String?

  init(metal: KliprMetal, width: Int, height: Int) {
    self.metal = metal
    self.width = width
    self.height = height
    a = metal.renderTarget(width, height)
    b = metal.renderTarget(width, height)
  }

  /// Renders `clip` at timeline time `t` from `source` into an internal texture and returns it.
  func render(_ cmd: MTLCommandBuffer, clip: VideoClip, project: EngineProject, luts: LutStore, compare: (String, Float)?,
              t: Double, source: MTLTexture, sourceW: Int, sourceH: Int,
              incoming: TransitionRole?, outgoing: TransitionRole?) throws -> (MTLTexture, Float) {
    let local = t - clip.start
    var src = a
    var dst = b
    let tr = clip.transform
    let pos = tr.position.sample(local)
    try metal.draw(cmd, program: "layer", textures: [source],
                   uniforms: [Float(width), Float(height), Float(sourceW), Float(sourceH),
                              Float(pos[0]), Float(pos[1]), Float(tr.scale.sample1(local)), Float(tr.rotation.sample1(local))], target: src)

    for fx in clip.effects where fx.enabled && fx.intensity > 0 {
      guard let names = GeneratedShaders.effectParams[fx.type] else { continue }
      var u: [Float] = [1 / Float(width), 1 / Float(height), Float(local), Float(fx.intensity)]
      for i in 0..<4 { u.append(i < names.count ? Float(fx.params[names[i]]?.sample1(local) ?? 0) : 0) }
      try metal.draw(cmd, program: "fx_\(fx.type)", textures: [src], uniforms: u, target: dst)
      swap(&src, &dst)
    }

    let g = clip.grade
    let cmp = compare.flatMap { $0.0 == clip.id ? $0.1 : nil }
    if !g.isNeutral {
      if let x = cmp {
        if pre == nil { pre = metal.renderTarget(width, height) }
        try metal.draw(cmd, program: "blit", textures: [src], uniforms: [1, 0, 0, 0], target: pre!)
        _ = x
      }
      try drawGrade(cmd, g: g, project: project, luts: luts, src: src, dst: dst)
      swap(&src, &dst)
      if let x = cmp, let pre {
        try metal.draw(cmd, program: "split", textures: [src, pre], uniforms: [x, 1.5 / Float(width), 0, 0], target: dst)
        swap(&src, &dst)
      }
    }

    var role: (String, TransitionRole)?
    if let i = incoming, t < i.window.end { role = ("in", i) } else if let o = outgoing, t >= o.window.start { role = ("out", o) }
    if let (kind, r) = role {
      let name: String
      switch (kind, r.onTop) {
      case ("in", true): name = "tri_\(r.type)"
      case ("in", false): name = "trib_\(r.type)"
      case (_, true): name = "trot_\(r.type)"
      default: name = "tro_\(r.type)"
      }
      let u: [Float] = [Float(r.window.progress(t)), Float(width) / Float(height), 0, 0]
      let tex = name.hasPrefix("trot_") || name.hasPrefix("trib_") ? [src, metal.white] : [src]
      try metal.draw(cmd, program: name, textures: tex, uniforms: u, target: dst)
      swap(&src, &dst)
    }
    return (src, Float(min(1, max(0, tr.opacity.sample1(local)))))
  }

  private func drawGrade(_ cmd: MTLCommandBuffer, g: Grade, project: EngineProject, luts: LutStore, src: MTLTexture, dst: MTLTexture) throws {
    var curves = metal.white
    if g.hasCurves {
      if curveKey != g.curveKey {
        curveTex = metal.curveTexture(CurveTable.composedRGBA(master: g.master, r: g.r, g: g.g, b: g.b))
        curveKey = g.curveKey
      }
      curves = curveTex!
    }
    var lutTex = metal.emptyLut
    var lutSize: Float = 2
    var dmin = SIMD3<Float>(0, 0, 0)
    var dmax = SIMD3<Float>(1, 1, 1)
    var hasLut = false
    if let id = g.lutAssetId, let (lut, tex) = luts.get(id, path: project.resolved.luts[id], metal: metal) {
      lutTex = tex; lutSize = Float(lut.size); dmin = lut.domainMin; dmax = lut.domainMax; hasLut = true
    }
    var u = [Float](repeating: 0, count: 13 * 4)
    u[0] = Float(g.exposure); u[1] = Float(g.contrast); u[2] = Float(g.highlights); u[3] = Float(g.shadows)
    u[4] = Float(g.temperature); u[5] = Float(g.tint); u[6] = Float(g.saturation); u[7] = Float(g.lutIntensity)
    u[8] = lutSize; u[9] = hasLut ? 1 : 0; u[10] = g.hsl != nil ? 1 : 0; u[11] = g.hasCurves ? 1 : 0
    u[12] = dmin.x; u[13] = dmin.y; u[14] = dmin.z
    u[16] = dmax.x; u[17] = dmax.y; u[18] = dmax.z
    if let hsl = g.hsl {
      for (i, v) in hsl.enumerated() { u[20 + i * 4] = Float(v[0]); u[21 + i * 4] = Float(v[1]); u[22 + i * 4] = Float(v[2]) }
    }
    try metal.draw(cmd, program: "grade", textures: [src, curves, lutTex], uniforms: u, target: dst)
  }
}
