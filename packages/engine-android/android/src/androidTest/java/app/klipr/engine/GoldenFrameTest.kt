package app.klipr.engine

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES30
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import app.klipr.engine.gl.GeneratedShaders
import app.klipr.engine.core.CubeLut
import app.klipr.engine.core.CurveTable
import app.klipr.engine.core.EngineProject
import app.klipr.engine.core.Grade
import app.klipr.engine.render.GlKit
import app.klipr.engine.render.RenderTarget
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Golden-frame test (TUGAS 4.4 DoD): renders every grading case of packages/shaders/goldens
 * on the device GPU with the generated GLSL and compares against the CPU-reference PNGs.
 * The iOS counterpart (GoldenFrameTests.swift) checks the same files, so both platforms are
 * held to one reference (WARN-14). Must run on physical devices for meaningful results.
 */
@RunWith(AndroidJUnit4::class)
class GoldenFrameTest {
    private lateinit var display: EGLDisplay
    private lateinit var context: EGLContext
    private lateinit var surface: EGLSurface
    private val assets get() = InstrumentationRegistry.getInstrumentation().context.assets

    @Before
    fun setUp() {
        display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        val v = IntArray(2)
        EGL14.eglInitialize(display, v, 0, v, 1)
        val attrs = intArrayOf(EGL14.EGL_RENDERABLE_TYPE, 0x40 /* EGL_OPENGL_ES3_BIT */, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
            EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8, EGL14.EGL_NONE)
        val configs = arrayOfNulls<EGLConfig>(1)
        val n = IntArray(1)
        EGL14.eglChooseConfig(display, attrs, 0, configs, 0, 1, n, 0)
        context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 3, EGL14.EGL_NONE), 0)
        surface = EGL14.eglCreatePbufferSurface(display, configs[0], intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0)
        EGL14.eglMakeCurrent(display, surface, surface, context)
    }

    @After
    fun tearDown() {
        GlKit.releaseCurrentContext()
        EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
        EGL14.eglDestroySurface(display, surface)
        EGL14.eglDestroyContext(display, context)
        EGL14.eglTerminate(display)
    }

    @Test
    fun sharedProgramsAreReleasedWithTheirLastOwner() {
        GlKit.retainCurrentContext()
        GlKit.retainCurrentContext()
        val first = GlKit.program("blit")
        GlKit.releaseContextOwner()
        org.junit.Assert.assertSame(first, GlKit.program("blit"))
        GlKit.releaseContextOwner()
        org.junit.Assert.assertFalse(GLES30.glIsProgram(first.id))
        GlKit.retainCurrentContext()
        org.junit.Assert.assertNotSame(first, GlKit.program("blit"))
        GlKit.releaseContextOwner()
    }

    @Test
    fun everyEffectCompilesAndDraws() {
        val input = GlKit.whiteTexture()
        val target = RenderTarget(16, 16)
        try {
            for (type in GeneratedShaders.EFFECT_PARAMS.keys) {
                target.bind()
                GlKit.program("fx_$type").draw(intArrayOf(input), intArrayOf(GLES30.GL_TEXTURE_2D),
                    floatArrayOf(1f / 16, 1f / 16, 0.5f, 1f, 0.5f, 0.5f, 0f, 0f))
                GlKit.check("effect $type")
            }
        } finally {
            target.release()
            GlKit.deleteTexture(input)
        }
    }

    private fun png(name: String): Bitmap = assets.open(name).use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inPremultiplied = true; inScaled = false })!! }

    @Test
    fun gradingMatchesReference() {
        val cases = JSONObject(assets.open("cases.json").bufferedReader().readText())
        val tol = cases.getJSONObject("tolerance")
        val perChannel = tol.getInt("perChannel")
        val maxBad = tol.getDouble("maxBadFraction")
        val src = png("source.png")
        val w = src.width
        val h = src.height
        val srcTex = GlKit.bitmapTexture(src)
        val lut = assets.open("test_lut_17.cube").reader().use { CubeLut.parse(it) }
        val lutTex = GlKit.lutTexture(lut)
        val emptyLut = GlKit.emptyLut()
        val target = RenderTarget(w, h)
        GlKit.bindEmptyVao()
        val failures = mutableListOf<String>()
        val arr = cases.getJSONArray("cases")
        for (i in 0 until arr.length()) {
            val c = arr.getJSONObject(i)
            val name = c.getString("name")
            val g = parseGrade(c.getJSONObject("grade"))
            val curves = GlKit.curveTexture(CurveTable.composedRgba(g.master, g.r, g.g, g.b))
            val useLut = c.getBoolean("lut")
            val u = FloatArray(13 * 4)
            u[0] = g.exposure.toFloat(); u[1] = g.contrast.toFloat(); u[2] = g.highlights.toFloat(); u[3] = g.shadows.toFloat()
            u[4] = g.temperature.toFloat(); u[5] = g.tint.toFloat(); u[6] = g.saturation.toFloat(); u[7] = g.lutIntensity.toFloat()
            u[8] = lut.size.toFloat(); u[9] = if (useLut) 1f else 0f; u[10] = if (g.hsl != null) 1f else 0f; u[11] = if (g.hasCurves) 1f else 0f
            u[16] = 1f; u[17] = 1f; u[18] = 1f
            g.hsl?.forEachIndexed { k, v -> u[20 + k * 4] = v[0].toFloat(); u[21 + k * 4] = v[1].toFloat(); u[22 + k * 4] = v[2].toFloat() }
            target.bind()
            GlKit.program("grade").draw(intArrayOf(srcTex, curves, if (useLut) lutTex else emptyLut),
                intArrayOf(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_3D), u)
            val got = readTopDown(w, h)
            val want = png("$name.png")
            var bad = 0
            var maxDelta = 0
            for (y in 0 until h) for (x in 0 until w) {
                val p = want.getPixel(x, y)
                val q = got[y * w + x]
                var d = 0
                for (shift in intArrayOf(16, 8, 0, 24)) d = maxOf(d, kotlin.math.abs(((p ushr shift) and 0xff) - ((q ushr shift) and 0xff)))
                maxDelta = maxOf(maxDelta, d)
                if (d > perChannel) bad++
            }
            val frac = bad.toDouble() / (w * h)
            if (frac > maxBad) failures += "$name: ${"%.4f".format(frac)} of pixels off by > $perChannel (max $maxDelta)"
            GlKit.deleteTexture(curves)
        }
        target.release()
        GlKit.deleteTexture(srcTex); GlKit.deleteTexture(lutTex); GlKit.deleteTexture(emptyLut)
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }

    /** Reads the target as ARGB ints with row 0 = top of the image. */
    private fun readTopDown(w: Int, h: Int): IntArray {
        val buf = ByteBuffer.allocateDirect(w * h * 4).order(ByteOrder.nativeOrder())
        GLES30.glReadPixels(0, 0, w, h, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, buf)
        val out = IntArray(w * h)
        for (y in 0 until h) for (x in 0 until w) {
            val i = ((h - 1 - y) * w + x) * 4 // GL row 0 = bottom
            val r = buf.get(i).toInt() and 0xff
            val g = buf.get(i + 1).toInt() and 0xff
            val b = buf.get(i + 2).toInt() and 0xff
            val a = buf.get(i + 3).toInt() and 0xff
            out[y * w + x] = (a shl 24) or (r shl 16) or (g shl 8) or b
        }
        return out
    }

    private fun parseGrade(o: JSONObject): Grade {
        // Reuse the engine parser through a minimal clip wrapper.
        val clip = JSONObject().put("id", "c").put("kind", "video").put("start", 0).put("mediaId", "m").put("in", 0).put("out", 1)
            .put("speed", 1).put("effects", org.json.JSONArray()).put("grade", o)
            .put("transform", JSONObject("""{"position":{"value":[0,0]},"scale":{"value":1},"rotation":{"value":0},"opacity":{"value":1}}"""))
        val project = JSONObject().put("schemaVersion", 1).put("id", "prj_GOLDEN00000").put("name", "g")
            .put("canvas", JSONObject("""{"width":16,"height":16,"fps":30,"background":"#000000ff"}"""))
            .put("media", org.json.JSONArray().put(JSONObject("""{"id":"m","kind":"video","localUri":"x","duration":1,"width":1,"height":1,"hasAudio":false}""")))
            .put("tracks", org.json.JSONArray().put(JSONObject().put("id", "v").put("type", "video").put("clips", org.json.JSONArray().put(clip))))
        return (EngineProject.parse(project, EngineProject.parseResolved(null)).clip("c") as app.klipr.engine.core.Clip.Video).grade
    }
}
