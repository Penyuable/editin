import CoreVideo
import Foundation
import Metal

/// Metal device, KSL pipelines (compiled at runtime from GeneratedShaders.metalSource) and
/// texture helpers. All rendering logic lives in the shared KSL source (WARN-14).
final class KliprMetal {
  static let shared: KliprMetal? = try? KliprMetal()

  let device: MTLDevice
  let queue: MTLCommandQueue
  private let library: MTLLibrary
  private var pipelines = [String: MTLRenderPipelineState]()
  private let lock = NSLock()
  private(set) var textureCache: CVMetalTextureCache?
  lazy var white: MTLTexture = solidTexture(r: 255, g: 255, b: 255, a: 255)
  lazy var emptyLut: MTLTexture = lutTexture(CubeLut(title: "", size: 2, domainMin: .zero, domainMax: .one, data: [Float](repeating: 0, count: 24)))

  init() throws {
    guard let d = MTLCreateSystemDefaultDevice(), let q = d.makeCommandQueue() else { throw EngineError(code: "E_GPU", description: "Metal unavailable") }
    device = d
    queue = q
    library = try d.makeLibrary(source: GeneratedShaders.metalSource, options: nil)
    CVMetalTextureCacheCreate(nil, nil, d, nil, &textureCache)
  }

  /// Pipeline for a KSL program; `blend` = premultiplied source-over.
  func pipeline(_ name: String, format: MTLPixelFormat = .bgra8Unorm, blend: Bool = false) throws -> MTLRenderPipelineState {
    let key = "\(name)|\(format.rawValue)|\(blend)"
    lock.lock(); defer { lock.unlock() }
    if let p = pipelines[key] { return p }
    let desc = MTLRenderPipelineDescriptor()
    desc.vertexFunction = library.makeFunction(name: "kl_vertex")
    guard let frag = library.makeFunction(name: "kl_\(name)_frag") else { throw EngineError(code: "E_GPU", description: "missing program \(name)") }
    desc.fragmentFunction = frag
    desc.colorAttachments[0].pixelFormat = format
    if blend {
      let c = desc.colorAttachments[0]!
      c.isBlendingEnabled = true
      c.rgbBlendOperation = .add
      c.alphaBlendOperation = .add
      c.sourceRGBBlendFactor = .one
      c.sourceAlphaBlendFactor = .one
      c.destinationRGBBlendFactor = .oneMinusSourceAlpha
      c.destinationAlphaBlendFactor = .oneMinusSourceAlpha
    }
    let p = try device.makeRenderPipelineState(descriptor: desc)
    pipelines[key] = p
    return p
  }

  /// Draw a fullscreen triangle with `program` into `target`.
  func draw(_ cmd: MTLCommandBuffer, program: String, textures: [MTLTexture], uniforms: [Float], target: MTLTexture,
            blend: Bool = false, clear: Bool = true) throws {
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = target
    pass.colorAttachments[0].loadAction = clear ? .clear : .load
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
    pass.colorAttachments[0].storeAction = .store
    guard let enc = cmd.makeRenderCommandEncoder(descriptor: pass) else { throw EngineError(code: "E_GPU", description: "encoder") }
    enc.setRenderPipelineState(try pipeline(program, format: target.pixelFormat, blend: blend))
    for (i, t) in textures.enumerated() { enc.setFragmentTexture(t, index: i) }
    var u = uniforms.isEmpty ? [Float](repeating: 0, count: 4) : uniforms
    enc.setFragmentBytes(&u, length: u.count * MemoryLayout<Float>.stride, index: 0)
    enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    enc.endEncoding()
  }

  func renderTarget(_ w: Int, _ h: Int, format: MTLPixelFormat = .bgra8Unorm) -> MTLTexture {
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: false)
    d.usage = [.renderTarget, .shaderRead]
    d.storageMode = .private
    return device.makeTexture(descriptor: d)!
  }

  func solidTexture(r: UInt8, g: UInt8, b: UInt8, a: UInt8) -> MTLTexture {
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm, width: 1, height: 1, mipmapped: false)
    let t = device.makeTexture(descriptor: d)!
    var px: [UInt8] = [r, g, b, a]
    t.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &px, bytesPerRow: 4)
    return t
  }

  func curveTexture(_ rgba: [Float]) -> MTLTexture {
    let n = rgba.count / 4
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: n, height: 1, mipmapped: false)
    let t = device.makeTexture(descriptor: d)!
    var half = rgba.map { Float16($0) }
    t.replace(region: MTLRegionMake2D(0, 0, n, 1), mipmapLevel: 0, withBytes: &half, bytesPerRow: n * 8)
    return t
  }

  func lutTexture(_ lut: CubeLut) -> MTLTexture {
    let n = lut.size
    let d = MTLTextureDescriptor()
    d.textureType = .type3D
    d.pixelFormat = .rgba16Float
    d.width = n; d.height = n; d.depth = n
    let t = device.makeTexture(descriptor: d)!
    var half = [Float16](repeating: 1, count: n * n * n * 4)
    for i in 0..<(n * n * n) {
      half[i * 4] = Float16(lut.data[i * 3]); half[i * 4 + 1] = Float16(lut.data[i * 3 + 1]); half[i * 4 + 2] = Float16(lut.data[i * 3 + 2])
    }
    t.replace(region: MTLRegionMake3D(0, 0, 0, n, n, n), mipmapLevel: 0, slice: 0, withBytes: &half, bytesPerRow: n * 8, bytesPerImage: n * n * 8)
    return t
  }

  /// Zero-copy wrap of a CVPixelBuffer (BGRA) as a Metal texture (frames stay on the GPU, WARN-01).
  func texture(from pb: CVPixelBuffer) -> MTLTexture? {
    guard let cache = textureCache else { return nil }
    var tex: CVMetalTexture?
    CVMetalTextureCacheCreateTextureFromImage(nil, cache, pb, nil, .bgra8Unorm, CVPixelBufferGetWidth(pb), CVPixelBufferGetHeight(pb), 0, &tex)
    return tex.flatMap(CVMetalTextureGetTexture)
  }
}

/// Parsed LUT files and their GPU textures, keyed by asset id + path.
final class LutStore {
  private var luts = [String: (CubeLut, MTLTexture)]()
  private let lock = NSLock()

  func get(_ assetId: String, path: String?, metal: KliprMetal) -> (CubeLut, MTLTexture)? {
    guard let path else { return nil }
    let key = "\(assetId)@\(path)"
    lock.lock(); defer { lock.unlock() }
    if let v = luts[key] { return v }
    let url = URL(string: path).flatMap { $0.isFileURL ? $0 : nil } ?? URL(fileURLWithPath: path)
    guard let text = try? String(contentsOf: url, encoding: .utf8), let lut = try? CubeLut.parse(text) else { return nil }
    let v = (lut, metal.lutTexture(lut))
    luts[key] = v
    return v
  }

  func removeAll() {
    lock.lock(); luts.removeAll(); lock.unlock()
  }
}
