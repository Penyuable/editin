package app.klipr.engine.render

import android.opengl.GLES30
import app.klipr.engine.core.Clip
import app.klipr.engine.core.CurveTable
import app.klipr.engine.core.Grade
import app.klipr.engine.core.TransitionRole
import app.klipr.engine.gl.GeneratedShaders

/**
 * Runs one clip's KSL chain on the GL thread:
 *   layer (fit + transform) -> effects (ping-pong) -> grade -> [before/after split]
 *   -> transition role -> straight-alpha output with opacity.
 * Order follows PRD section 6 step 3. Owns its GL resources; call [release] on the same thread.
 */
class ClipRenderer(private val width: Int, private val height: Int) {
    private var a: RenderTarget? = null
    private var b: RenderTarget? = null
    private var pre: RenderTarget? = null
    private var white = 0
    private var emptyLut = 0
    private var curveTex = 0
    private var curveKey: String? = null
    private val lutTextures = HashMap<String, Int>()
    private val tex2 = intArrayOf(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_2D)
    private val tex1 = intArrayOf(GLES30.GL_TEXTURE_2D)
    private val gradeTargets = intArrayOf(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_3D)
    private val u2 = FloatArray(8)
    private val u1 = FloatArray(4)
    private val gradeU = FloatArray(13 * 4)

    private fun ensure() {
        if (a != null) return
        a = RenderTarget(width, height)
        b = RenderTarget(width, height)
        white = GlKit.whiteTexture()
        emptyLut = GlKit.emptyLut()
    }

    /**
     * @param t timeline time (s); clip-local time = t - clip.start
     * @param outputFbo framebuffer to write the final straight-alpha image to
     */
    fun render(
        clip: Clip.Video,
        state: EngineState,
        t: Double,
        inputTex: Int,
        inputW: Int,
        inputH: Int,
        incoming: TransitionRole?,
        outgoing: TransitionRole?,
        outputFbo: Int,
    ) {
        ensure()
        GlKit.bindEmptyVao()
        val local = t - clip.start
        var src = a!!
        var dst = b!!

        // 1. layer: contain-fit + clip transform
        val tr = clip.transform
        val pos = tr.position.sample(local)
        u2[0] = width.toFloat(); u2[1] = height.toFloat(); u2[2] = inputW.toFloat(); u2[3] = inputH.toFloat()
        u2[4] = pos[0].toFloat(); u2[5] = pos[1].toFloat(); u2[6] = tr.scale.sample1(local).toFloat(); u2[7] = tr.rotation.sample1(local).toFloat()
        src.bind()
        GlKit.program("layer").draw(intArrayOf(inputTex), tex1, u2)

        // 2. effects
        for (fx in clip.effects) {
            if (!fx.enabled || fx.intensity <= 0.0) continue
            val names = GeneratedShaders.EFFECT_PARAMS[fx.type] ?: continue
            u2[0] = 1f / width; u2[1] = 1f / height; u2[2] = local.toFloat(); u2[3] = fx.intensity.toFloat()
            for (i in 0 until 4) u2[4 + i] = names.getOrNull(i)?.let { fx.params[it]?.sample1(local)?.toFloat() } ?: 0f
            dst.bind()
            GlKit.program("fx_${fx.type}").draw(intArrayOf(src.texture), tex1, u2)
            val tmp = src; src = dst; dst = tmp
        }

        // 3. grade (+ optional before/after split)
        val g = clip.grade
        val compare = state.compare?.takeIf { it.first == clip.id }
        if (!g.isNeutral) {
            if (compare != null) {
                if (pre == null) pre = RenderTarget(width, height)
                pre!!.bind()
                u1[0] = 1f; u1[1] = 0f; u1[2] = 0f; u1[3] = 0f
                GlKit.program("blit").draw(intArrayOf(src.texture), tex1, u1)
            }
            dst.bind()
            drawGrade(g, state, src.texture)
            val tmp = src; src = dst; dst = tmp
            if (compare != null) {
                dst.bind()
                u1[0] = compare.second; u1[1] = 1.5f / width; u1[2] = 0f; u1[3] = 0f
                GlKit.program("split").draw(intArrayOf(src.texture, pre!!.texture), tex2, u1)
                val tmp2 = src; src = dst; dst = tmp2
            }
        }

        // 4. transition role
        val role = when {
            incoming != null && t < incoming.window.end -> "in" to incoming
            outgoing != null && t >= outgoing.window.start -> "out" to outgoing
            else -> null
        }
        if (role != null) {
            val (kind, r) = role
            val name = when {
                kind == "in" && r.onTop -> "tri_${r.type}"
                kind == "in" -> "trib_${r.type}"
                r.onTop -> "trot_${r.type}"
                else -> "tro_${r.type}"
            }
            u1[0] = r.window.progress(t).toFloat(); u1[1] = width.toFloat() / height; u1[2] = 0f; u1[3] = 0f
            dst.bind()
            val p = GlKit.program(name)
            if (name.startsWith("trot_") || name.startsWith("trib_")) p.draw(intArrayOf(src.texture, white), tex2, u1)
            else p.draw(intArrayOf(src.texture), tex1, u1)
            val tmp = src; src = dst; dst = tmp
        }

        // 5. opacity + straight alpha into Media3's output framebuffer
        GlKit.bindTarget(outputFbo, width, height)
        u1[0] = tr.opacity.sample1(local).toFloat().coerceIn(0f, 1f); u1[1] = 0f; u1[2] = 0f; u1[3] = 0f
        GlKit.program("blit_unpremul").draw(intArrayOf(src.texture), tex1, u1)
    }

    private fun drawGrade(g: Grade, state: EngineState, srcTex: Int) {
        val curves = if (g.hasCurves) curveTexture(g) else white
        var lutTex = emptyLut
        var lutSize = 2f
        var dmin = floatArrayOf(0f, 0f, 0f)
        var dmax = floatArrayOf(1f, 1f, 1f)
        val lutId = g.lutAssetId
        if (lutId != null) {
            val lut = state.luts.get(lutId, state.project.resolved.luts[lutId])
            if (lut != null) {
                lutTex = lutTextures.getOrPut(lutId) { GlKit.lutTexture(lut) }
                lutSize = lut.size.toFloat()
                dmin = lut.domainMin
                dmax = lut.domainMax
            }
        }
        val hasLut = lutTex != emptyLut
        val u = gradeU
        u.fill(0f)
        u[0] = g.exposure.toFloat(); u[1] = g.contrast.toFloat(); u[2] = g.highlights.toFloat(); u[3] = g.shadows.toFloat()
        u[4] = g.temperature.toFloat(); u[5] = g.tint.toFloat(); u[6] = g.saturation.toFloat(); u[7] = g.lutIntensity.toFloat()
        u[8] = lutSize; u[9] = if (hasLut) 1f else 0f; u[10] = if (g.hsl != null) 1f else 0f; u[11] = if (g.hasCurves) 1f else 0f
        u[12] = dmin[0]; u[13] = dmin[1]; u[14] = dmin[2]
        u[16] = dmax[0]; u[17] = dmax[1]; u[18] = dmax[2]
        g.hsl?.forEachIndexed { i, v ->
            u[20 + i * 4] = v[0].toFloat(); u[21 + i * 4] = v[1].toFloat(); u[22 + i * 4] = v[2].toFloat()
        }
        GlKit.program("grade").draw(intArrayOf(srcTex, curves, lutTex), gradeTargets, u)
    }

    private fun curveTexture(g: Grade): Int {
        val key = g.curveKey
        if (key != curveKey) {
            GlKit.deleteTexture(curveTex)
            curveTex = GlKit.curveTexture(CurveTable.composedRgba(g.master, g.r, g.g, g.b))
            curveKey = key
        }
        return curveTex
    }

    /** Release all GL objects (WARN-11). Must run on the owning GL thread. */
    fun release() {
        a?.release(); b?.release(); pre?.release()
        a = null; b = null; pre = null
        GlKit.deleteTexture(white); GlKit.deleteTexture(emptyLut); GlKit.deleteTexture(curveTex)
        lutTextures.values.forEach { GlKit.deleteTexture(it) }
        lutTextures.clear()
        white = 0; emptyLut = 0; curveTex = 0; curveKey = null
    }
}
