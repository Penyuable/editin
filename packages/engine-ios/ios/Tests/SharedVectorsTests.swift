import Metal
import UIKit
import XCTest
@testable import VideoEngine

/// Same shared vectors as the TS (Jest) and Kotlin (JUnit) suites (TUGAS 4.1).
final class SharedVectorsTests: XCTestCase {
  private func load(_ name: String) throws -> [String: Any] {
    let bundle = Bundle(for: Self.self)
    let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "json"))
    return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
  }

  func testEasesAndAnims() throws {
    let v = try load("keyframes")
    let tol = (v["tolerance"] as! NSNumber).doubleValue
    for c in v["eases"] as! [[String: Any]] {
      let ease = try EngineProject.ease(c["ease"])
      for s in c["samples"] as! [[String: NSNumber]] {
        XCTAssertEqual(Interpolation.applyEase(ease, s["u"]!.doubleValue), s["y"]!.doubleValue, accuracy: tol)
      }
    }
    for c in v["anims"] as! [[String: Any]] {
      let anim = try EngineProject.anim(c["anim"]!)
      for s in c["samples"] as! [[String: Any]] {
        let got = anim.sample((s["t"] as! NSNumber).doubleValue)
        let want = try EngineProject.values(s["v"])
        for (g, w) in zip(got, want) { XCTAssertEqual(g, w, accuracy: tol) }
      }
    }
  }

  func testCurves() throws {
    let v = try load("curves")
    for c in v["curves"] as! [[String: Any]] {
      let pts = (c["points"] as! [[NSNumber]]).map { $0.map { $0.doubleValue } }
      for s in c["samples"] as! [[String: NSNumber]] {
        XCTAssertEqual(CurveTable.eval(pts, s["x"]!.doubleValue), s["y"]!.doubleValue, accuracy: 1e-9)
      }
    }
  }

  func testTransitionWindows() throws {
    let v = try load("transitions")
    func inf(_ d: Double) -> Double { d >= 1e9 ? .infinity : d }
    for c in v["cases"] as! [[String: NSNumber]] {
      let w = TransitionWindow.of(requested: c["requested"]!.doubleValue, cut: c["cut"]!.doubleValue, tail: inf(c["tail"]!.doubleValue), head: inf(c["head"]!.doubleValue))
      XCTAssertEqual(w.before, c["before"]!.doubleValue, accuracy: 1e-12)
      XCTAssertEqual(w.after, c["after"]!.doubleValue, accuracy: 1e-12)
    }
  }

  func testTextAnim() throws {
    let v = try load("text-anim")
    for c in v["cases"] as! [[String: Any]] {
      let i = c["animIn"] as! [String: Any], o = c["animOut"] as! [String: Any]
      for s in c["samples"] as! [[String: NSNumber]] {
        let st = TextAnimState.state(inType: i["type"] as! String, inDuration: (i["duration"] as! NSNumber).doubleValue,
                                     outType: o["type"] as! String, outDuration: (o["duration"] as! NSNumber).doubleValue,
                                     local: s["t"]!.doubleValue, duration: (c["duration"] as! NSNumber).doubleValue)
        XCTAssertEqual(st.opacity, s["opacity"]!.doubleValue, accuracy: 1e-12)
        XCTAssertEqual(st.dx, s["dx"]!.doubleValue, accuracy: 1e-12)
        XCTAssertEqual(st.dy, s["dy"]!.doubleValue, accuracy: 1e-12)
        XCTAssertEqual(st.scale, s["scale"]!.doubleValue, accuracy: 1e-12)
        XCTAssertEqual(st.reveal, s["reveal"]!.doubleValue, accuracy: 1e-12)
      }
    }
  }

  /// Golden frames: the grade program on Metal must match the CPU reference (WARN-14).
  func testGradingGoldenFrames() throws {
    let metal = try XCTUnwrap(KliprMetal.shared)
    let bundle = Bundle(for: Self.self)
    let cases = try load("cases")
    let tol = cases["tolerance"] as! [String: NSNumber]
    let perChannel = tol["perChannel"]!.intValue
    let maxBad = tol["maxBadFraction"]!.doubleValue
    let loader = MTKTextureLoaderLite(device: metal.device)
    let src = try loader.load(try XCTUnwrap(bundle.url(forResource: "source", withExtension: "png")))
    let lutText = try String(contentsOf: try XCTUnwrap(bundle.url(forResource: "test_lut_17", withExtension: "cube")), encoding: .utf8)
    let lut = try CubeLut.parse(lutText)
    let lutTex = metal.lutTexture(lut)
    let w = src.width, h = src.height
    let target = metal.renderTarget(w, h, format: .rgba8Unorm)
    var failures = [String]()
    for c in cases["cases"] as! [[String: Any]] {
      let name = c["name"] as! String
      let g = try EngineProject.grade(c["grade"] as! [String: Any])
      let useLut = c["lut"] as! Bool
      var u = [Float](repeating: 0, count: 52)
      u[0] = Float(g.exposure); u[1] = Float(g.contrast); u[2] = Float(g.highlights); u[3] = Float(g.shadows)
      u[4] = Float(g.temperature); u[5] = Float(g.tint); u[6] = Float(g.saturation); u[7] = Float(g.lutIntensity)
      u[8] = Float(lut.size); u[9] = useLut ? 1 : 0; u[10] = g.hsl != nil ? 1 : 0; u[11] = g.hasCurves ? 1 : 0
      u[16] = 1; u[17] = 1; u[18] = 1
      for (i, v) in (g.hsl ?? []).enumerated() { u[20 + i * 4] = Float(v[0]); u[21 + i * 4] = Float(v[1]); u[22 + i * 4] = Float(v[2]) }
      let curves = metal.curveTexture(CurveTable.composedRGBA(master: g.master, r: g.r, g: g.g, b: g.b))
      let cmd = try XCTUnwrap(metal.queue.makeCommandBuffer())
      try metal.draw(cmd, program: "grade", textures: [src, curves, useLut ? lutTex : metal.emptyLut], uniforms: u, target: target)
      let readable = metal.device.makeBuffer(length: w * h * 4)!
      let blit = cmd.makeBlitCommandEncoder()!
      blit.copy(from: target, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(), sourceSize: MTLSize(width: w, height: h, depth: 1),
                to: readable, destinationOffset: 0, destinationBytesPerRow: w * 4, destinationBytesPerImage: w * h * 4)
      blit.endEncoding()
      cmd.commit()
      cmd.waitUntilCompleted()
      let want = try loader.rgba(try XCTUnwrap(bundle.url(forResource: name, withExtension: "png")))
      let got = readable.contents().bindMemory(to: UInt8.self, capacity: w * h * 4)
      var bad = 0
      for p in 0..<(w * h) {
        var d = 0
        for k in 0..<4 { d = max(d, abs(Int(got[p * 4 + k]) - Int(want[p * 4 + k]))) }
        if d > perChannel { bad += 1 }
      }
      if Double(bad) / Double(w * h) > maxBad { failures.append("\(name): \(bad) bad pixels") }
    }
    XCTAssertTrue(failures.isEmpty, failures.joined(separator: "\n"))
  }
}

import MetalKit

private struct MTKTextureLoaderLite {
  let device: MTLDevice
  func load(_ url: URL) throws -> MTLTexture {
    try MTKTextureLoader(device: device).newTexture(URL: url, options: [.SRGB: false, .origin: MTKTextureLoader.Origin.topLeft])
  }

  /// Decodes a PNG into straight RGBA8 bytes (row 0 = top).
  func rgba(_ url: URL) throws -> [UInt8] {
    let img = try XCTUnwrap(UIImage(contentsOfFile: url.path)?.cgImage)
    let w = img.width, h = img.height
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return buf
  }
}
