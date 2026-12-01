# Engine video — spesifikasi pipeline

Berlaku untuk Android (`packages/engine-android`) dan iOS (`packages/engine-ios`). Semua angka dan rumus di sini dijamin sama di kedua platform karena berasal dari satu sumber.

## Alur

```
JS (Zustand)  --loadProject(JSON) / applyPatches(patch Immer)-->  Engine native
                                                                   |
   CompositionPlan (rolls, filler transparan, background)  <------+
                                                                   |
   per klip:  layer (contain-fit + transform keyframe)
              -> efek (ping-pong, urutan di project)
              -> grade (WB/exposure -> tone -> kurva -> HSL -> LUT)
              -> [split before/after]
              -> peran transisi (tro/tri/trot/trib)
              -> opacity
   komposisi: track atas di atas (Media3 input 0 = atas), background warna kanvas paling bawah
   overlay:   teks + watermark (Free)
   output:    SurfaceView / MTKView (preview) atau encoder HW (export)
```

## Sumber tunggal

| Hal | Sumber acuan | Port | Uji |
|---|---|---|---|
| Interpolasi keyframe (linear, easeIn/Out/InOut, bezier, hold) | `project-model/src/interpolate.ts` | `Interpolation.kt`, `Interpolation.swift` | `test-vectors/keyframes.json` di Jest, JUnit, XCTest |
| Kurva (Fritsch–Carlson, tabel 256) | `project-model/src/curves.ts` | `CurveTable.kt`, `SharedAlgorithms.swift` | `curves.json` |
| Jendela transisi | `project-model/src/transition-window.ts` | `TransitionWindow.kt`, `SharedAlgorithms.swift` | `transitions.json` |
| Animasi teks | `project-model/src/text-anim.ts` | `TextAnim.kt`, `SharedAlgorithms.swift` | `text-anim.json` |
| Shader (grade, 20 efek, 15 transisi, layer) | `shaders/src/ksl/*.ksl` | generator → `GeneratedShaders.kt` / `.swift` | glslang + `xcrun metal` di CI; golden frame |
| Parser .cube | `shaders/src/lut.ts` | `CubeLut.kt`, `SharedAlgorithms.swift` | unit test per platform |

## Layout uniform (vec4)

- `layer`: u0 = (kanvasW, kanvasH, sumberW, sumberH), u1 = (posX, posY, skala, rotasi°)
- `grade` (13): u0 = exposure, contrast, highlights, shadows · u1 = temperature, tint, saturation, intensitas LUT · u2 = ukuran LUT, adaLUT, adaHSL, adaKurva · u3/u4 = domain min/max LUT · u5..u12 = HSL merah..magenta (h, s, l)
- `fx_*`: u0 = (1/W, 1/H, waktu lokal klip, intensitas), u1 = parameter efek sesuai urutan `registry.ts`
- `tro_*`/`tri_*`/`trot_*`/`trib_*`: u0 = (progres 0..1, aspek kanvas)

## Konvensi

- UV KSL: asal kiri-atas. GLSL membalik y di `SAMPLE`; bitmap Android dibalik saat upload.
- Semua tekstur antar-pass premultiplied; Android mengubah ke straight alpha di pass terakhir karena kompositor Media3 mem-blend `SRC_ALPHA`.
- Tekstur kurva 256×1 RGBA16F, LUT 3D RGBA16F (filter linear didukung GLES 3.0).

## Kualitas preview & panas

`auto`: sisi pendek ≤ 1080, turun ke 720 bila thermal status ≥ MODERATE (Android) / `serious` (iOS). `proxy` = 720. `full` = resolusi kanvas. Klip > 1080p memakai proxy 720p untuk preview (WARN-10); export selalu memakai file asli.

## Kesalahan & fallback

- Encoder: HEVC diminta tetapi tidak ada → H.264 (`usedFallback: true`); kegagalan encoder saat export → coba ulang sekali dengan H.264 (Android).
- Decoder: error player dikirim sebagai `E_DECODER` (dapat dipulihkan), app tidak crash (WARN-12).
- Sumber daya GL/Metal dilepas di `release()` program efek, saat klip hilang, dan saat konteks render berubah (WARN-11).
