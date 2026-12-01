import CoreGraphics
import CoreText
import Foundation
import Metal
import MetalKit
import UIKit

/// Rasterizes text clips with Core Text and composites them with the KSL "layer" program —
/// same placement math as TextLayerRenderer.kt (glyph rasterization itself differs per platform).
final class TextRenderer {
  private let metal: KliprMetal
  private let width: Int
  private let height: Int
  private var cache = [String: (key: String, tex: MTLTexture, w: Int, h: Int)]()
  private lazy var scratch = metal.renderTarget(width, height)
  private lazy var loader = MTKTextureLoader(device: metal.device)

  init(metal: KliprMetal, width: Int, height: Int) {
    self.metal = metal
    self.width = width
    self.height = height
  }

  func draw(_ cmd: MTLCommandBuffer, project: EngineProject, t: Double, watermark: Bool, target: MTLTexture) throws {
    var live = Set<String>()
    for track in project.tracks where track.type == "text" && !track.hidden {
      for c in track.clips {
        guard case let .text(tc) = c, t >= tc.start, t < tc.start + tc.duration else { continue }
        live.insert(tc.id)
        try drawClip(cmd, project: project, clip: tc, t: t, target: target)
      }
    }
    if watermark {
      live.insert("__watermark")
      let key = "watermark\(width)x\(height)"
      let entry = try cached("__watermark", key: key) {
        render(text: "Klipr", font: UIFont.boldSystemFont(ofSize: CGFloat(0.035 * Double(height))), color: SIMD4(0.7, 0.7, 0.7, 0.7), align: "right",
               outline: nil, outlineWidth: 0, shadow: SIMD4(0, 0, 0, 0.4), shadowBlur: 0.01 * Double(height), shadowOffset: [0.0015 * Double(width), 0.0015 * Double(height)])
      }
      let wx = Double(entry.w) / Double(width), hy = Double(entry.h) / Double(height)
      try composite(cmd, entry, x: 0.5 - wx / 2 - 0.03, y: 0.5 - hy / 2 - 0.03, scale: natural(entry.w, entry.h), rot: 0, opacity: 1, target: target)
    }
    cache = cache.filter { live.contains($0.key) }
  }

  private func drawClip(_ cmd: MTLCommandBuffer, project: EngineProject, clip c: TextClip, t: Double, target: MTLTexture) throws {
    let local = t - c.start
    let anim = TextAnimState.state(inType: c.animInType, inDuration: c.animInDuration, outType: c.animOutType, outDuration: c.animOutDuration, local: local, duration: c.duration)
    let chars = anim.reveal >= 1 ? c.text.count : Int((Double(c.text.count) * anim.reveal).rounded(.down))
    let visible = String(c.text.prefix(max(0, chars)))
    let st = c.style
    let key = "\(visible)|\(st.fontFamily)|\(st.size)|\(st.color)|\(st.align)|\(st.bold)|\(st.italic)|\(String(describing: st.outlineColor))|\(st.outlineWidth)|\(width)x\(height)"
    let entry = try cached(c.id, key: key) {
      let sizePx = CGFloat(st.size * Double(height))
      var font = UIFont(name: st.fontFamily, size: sizePx) ?? UIFont.systemFont(ofSize: sizePx)
      if let assetId = st.fontAssetId, let path = project.resolved.fonts[assetId], let custom = Self.loadFont(path, size: sizePx) { font = custom }
      var traits: UIFontDescriptor.SymbolicTraits = []
      if st.bold { traits.insert(.traitBold) }
      if st.italic { traits.insert(.traitItalic) }
      if let d = font.fontDescriptor.withSymbolicTraits(traits) { font = UIFont(descriptor: d, size: sizePx) }
      return render(text: visible, font: font, color: st.color, align: st.align, outline: st.outlineColor, outlineWidth: st.outlineWidth * Double(height),
                    shadow: st.shadowColor, shadowBlur: st.shadowBlur * st.size * Double(height), shadowOffset: [st.shadowOffset[0] * Double(width), st.shadowOffset[1] * Double(height)])
    }
    let pos = c.transform.position.sample(local)
    let opacity = min(1, max(0, c.transform.opacity.sample1(local) * anim.opacity))
    try composite(cmd, entry, x: pos[0] + anim.dx, y: pos[1] + anim.dy, scale: natural(entry.w, entry.h) * c.transform.scale.sample1(local) * anim.scale,
                  rot: c.transform.rotation.sample1(local), opacity: opacity, target: target)
  }

  private func natural(_ w: Int, _ h: Int) -> Double {
    Double(w) / Double(h) > Double(width) / Double(height) ? Double(w) / Double(width) : Double(h) / Double(height)
  }

  private func cached(_ id: String, key: String, make: () -> CGImage?) throws -> (key: String, tex: MTLTexture, w: Int, h: Int) {
    if let e = cache[id], e.key == key { return e }
    guard let img = make() else { throw EngineError(code: "E_GPU", description: "text rasterization failed") }
    let tex = try loader.newTexture(cgImage: img, options: [.SRGB: false, .origin: MTKTextureLoader.Origin.topLeft])
    let e = (key: key, tex: tex, w: img.width, h: img.height)
    cache[id] = e
    return e
  }

  private func composite(_ cmd: MTLCommandBuffer, _ e: (key: String, tex: MTLTexture, w: Int, h: Int), x: Double, y: Double, scale: Double, rot: Double, opacity: Double, target: MTLTexture) throws {
    guard opacity > 0 else { return }
    try metal.draw(cmd, program: "layer", textures: [e.tex],
                   uniforms: [Float(width), Float(height), Float(e.w), Float(e.h), Float(x), Float(y), Float(scale), Float(rot)], target: scratch)
    try metal.draw(cmd, program: "blit", textures: [scratch], uniforms: [Float(opacity), 0, 0, 0], target: target, blend: true, clear: false)
  }

  private static func loadFont(_ path: String, size: CGFloat) -> UIFont? {
    let url = URL(string: path).flatMap { $0.isFileURL ? $0 : nil } ?? URL(fileURLWithPath: path)
    guard let provider = CGDataProvider(url: url as CFURL), let cg = CGFont(provider) else { return nil }
    return CTFontCreateWithGraphicsFont(cg, size, nil, nil) as UIFont
  }

  private func render(text: String, font: UIFont, color: SIMD4<Float>, align: String, outline: SIMD4<Float>?, outlineWidth: Double,
                      shadow: SIMD4<Float>?, shadowBlur: Double, shadowOffset: [Double]) -> CGImage? {
    func ui(_ c: SIMD4<Float>) -> UIColor {
      let a = CGFloat(c.w)
      return a > 0 ? UIColor(red: CGFloat(c.x) / a, green: CGFloat(c.y) / a, blue: CGFloat(c.z) / a, alpha: a) : .clear
    }
    let para = NSMutableParagraphStyle()
    para.alignment = align == "left" ? .left : (align == "right" ? .right : .center)
    var attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: ui(color), .paragraphStyle: para]
    if let s = shadow {
      let sh = NSShadow()
      sh.shadowColor = ui(s)
      sh.shadowBlurRadius = CGFloat(shadowBlur)
      sh.shadowOffset = CGSize(width: shadowOffset[0], height: shadowOffset[1])
      attrs[.shadow] = sh
    }
    let content = text.isEmpty ? " " : text
    let str = NSAttributedString(string: content, attributes: attrs)
    let maxW = CGFloat(Double(width) * 0.9)
    let bounds = str.boundingRect(with: CGSize(width: maxW, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
    let pad = CGFloat(outlineWidth + shadowBlur + max(abs(shadowOffset[0]), abs(shadowOffset[1]))) + 2
    let size = CGSize(width: ceil(bounds.width) + pad * 2, height: ceil(bounds.height) + pad * 2)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    return UIGraphicsImageRenderer(size: size, format: format).image { _ in
      let rect = CGRect(x: pad, y: pad, width: ceil(bounds.width), height: ceil(bounds.height))
      if let o = outline, outlineWidth > 0 {
        var oa = attrs
        oa[.strokeColor] = ui(o)
        oa[.strokeWidth] = NSNumber(value: Double(outlineWidth * 2 / Double(font.pointSize) * 100))
        oa.removeValue(forKey: .shadow)
        NSAttributedString(string: content, attributes: oa).draw(with: rect, options: [.usesLineFragmentOrigin], context: nil)
      }
      str.draw(with: rect, options: [.usesLineFragmentOrigin], context: nil)
    }.cgImage
  }
}
