package app.klipr.engine.render

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.opengl.GLES30
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import app.klipr.engine.core.Clip
import app.klipr.engine.core.EngineProject
import app.klipr.engine.core.TextAnimation
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.ceil
import kotlin.math.floor

/** Resolves font assets (custom fonts from the asset library, system fonts otherwise). */
class FontResolver {
    private val cache = ConcurrentHashMap<String, Typeface>()

    fun typeface(family: String, assetPath: String?, bold: Boolean, italic: Boolean): Typeface {
        val style = when {
            bold && italic -> Typeface.BOLD_ITALIC
            bold -> Typeface.BOLD
            italic -> Typeface.ITALIC
            else -> Typeface.NORMAL
        }
        val key = "$family|$assetPath|$style"
        return cache.getOrPut(key) {
            val base = assetPath?.let { p -> runCatching { Typeface.createFromFile(File(p.removePrefix("file://"))) }.getOrNull() }
                ?: Typeface.create(family, Typeface.NORMAL)
            Typeface.create(base, style)
        }
    }
}

/**
 * Rasterizes text clips with the platform text stack (StaticLayout) and composites them with
 * the KSL "layer" program. Bitmaps are cached until the text/style/reveal changes.
 * Note: glyph rasterization differs slightly between Android and iOS (font engines), so text is
 * excluded from pixel-exact golden tests.
 */
class TextLayerRenderer(private val width: Int, private val height: Int, private val fonts: FontResolver) {
    private data class Cached(val key: String, val texture: Int, val w: Int, val h: Int)

    private val cache = HashMap<String, Cached>()
    private val u = FloatArray(8)
    private val u1 = FloatArray(4)
    private var scratch: RenderTarget? = null

    fun draw(project: EngineProject, t: Double, watermark: Boolean, outFbo: Int) {
        val live = HashSet<String>()
        for (track in project.tracks) {
            if (track.type != "text" || track.hidden) continue
            for (c in track.clips) {
                if (c !is Clip.Text || t < c.start || t >= c.end) continue
                live += c.id
                drawClip(project, c, t, outFbo)
            }
        }
        if (watermark) {
            live += WATERMARK_ID
            drawWatermark(outFbo)
        }
        // Free textures of clips no longer visible (WARN-11).
        cache.keys.filter { it !in live }.forEach { cache.remove(it)?.let { c -> GlKit.deleteTexture(c.texture) } }
    }

    private fun drawClip(project: EngineProject, c: Clip.Text, t: Double, outFbo: Int) {
        val local = t - c.start
        val anim = TextAnimation.state(c.animIn, c.animOut, local, c.duration)
        val chars = if (anim.reveal >= 1.0) c.text.length else floor(c.text.length * anim.reveal).toInt()
        val visible = c.text.substring(0, chars.coerceIn(0, c.text.length))
        val st = c.style
        val key = "${visible}|$st|$width x $height"
        val cached = cache[c.id]?.takeIf { it.key == key } ?: run {
            cache.remove(c.id)?.let { GlKit.deleteTexture(it.texture) }
            val font = fonts.typeface(st.fontFamily, st.fontAssetId?.let { project.resolved.fonts[it] }, st.bold, st.italic)
            val bmp = rasterize(visible, font, st.size * height, st.color, st.align, st.outlineColor, st.outlineWidth * height,
                st.shadowColor, st.shadowBlur * st.size * height, st.shadowOffset[0] * width, st.shadowOffset[1] * height)
            val tex = GlKit.bitmapTexture(bmp)
            Cached(key, tex, bmp.width, bmp.height).also { bmp.recycle(); cache[c.id] = it }
        }
        val tr = c.transform
        val pos = tr.position.sample(local)
        val natural = naturalScale(cached.w, cached.h)
        val opacity = (tr.opacity.sample1(local) * anim.opacity).coerceIn(0.0, 1.0)
        composite(cached, pos[0] + anim.dx, pos[1] + anim.dy, natural * tr.scale.sample1(local) * anim.scale, tr.rotation.sample1(local), opacity, outFbo)
    }

    private fun drawWatermark(outFbo: Int) {
        val cached = cache[WATERMARK_ID] ?: run {
            val bmp = rasterize("Klipr", Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD), 0.035 * height, 0xB3FFFFFF.toInt(), "right",
                null, 0.0, 0x66000000, 0.01 * height, 0.0015 * width, 0.0015 * height)
            val tex = GlKit.bitmapTexture(bmp)
            Cached(WATERMARK_ID, tex, bmp.width, bmp.height).also { bmp.recycle(); cache[WATERMARK_ID] = it }
        }
        val wx = cached.w.toDouble() / width
        val hy = cached.h.toDouble() / height
        composite(cached, 0.5 - wx / 2 - 0.03, 0.5 - hy / 2 - 0.03, naturalScale(cached.w, cached.h), 0.0, 1.0, outFbo)
    }

    /** Scale that turns the layer program's contain-fit back into the bitmap's pixel size. */
    private fun naturalScale(w: Int, h: Int): Double {
        val bmpAspect = w.toDouble() / h
        val canvasAspect = width.toDouble() / height
        return if (bmpAspect > canvasAspect) w.toDouble() / width else h.toDouble() / height
    }

    private fun composite(c: Cached, x: Double, y: Double, scale: Double, rot: Double, opacity: Double, outFbo: Int) {
        if (opacity <= 0.0) return
        if (scratch == null) scratch = RenderTarget(width, height)
        val s = scratch!!
        s.bind()
        GLES30.glClearColor(0f, 0f, 0f, 0f)
        GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT)
        u[0] = width.toFloat(); u[1] = height.toFloat(); u[2] = c.w.toFloat(); u[3] = c.h.toFloat()
        u[4] = x.toFloat(); u[5] = y.toFloat(); u[6] = scale.toFloat(); u[7] = rot.toFloat()
        GlKit.program("layer").draw(intArrayOf(c.texture), intArrayOf(GLES30.GL_TEXTURE_2D), u)
        // Premultiplied source-over onto the output.
        GlKit.bindTarget(outFbo, width, height)
        GLES30.glEnable(GLES30.GL_BLEND)
        GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA)
        u1[0] = opacity.toFloat()
        GlKit.program("blit").draw(intArrayOf(s.texture), intArrayOf(GLES30.GL_TEXTURE_2D), u1)
        GLES30.glDisable(GLES30.GL_BLEND)
    }

    private fun rasterize(
        text: String, font: Typeface, sizePx: Double, color: Int, align: String,
        outlineColor: Int?, outlineWidthPx: Double, shadowColor: Int?, shadowBlurPx: Double, shadowDx: Double, shadowDy: Double,
    ): Bitmap {
        val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
            typeface = font
            textSize = sizePx.toFloat().coerceAtLeast(1f)
            this.color = color
            if (shadowColor != null) setShadowLayer(shadowBlurPx.toFloat().coerceAtLeast(0.01f), shadowDx.toFloat(), shadowDy.toFloat(), shadowColor)
        }
        val alignment = when (align) {
            "left" -> Layout.Alignment.ALIGN_NORMAL
            "right" -> Layout.Alignment.ALIGN_OPPOSITE
            else -> Layout.Alignment.ALIGN_CENTER
        }
        val maxW = (width * 0.9).toInt()
        val content = text.ifEmpty { " " }
        val measured = ceil(content.split('\n').maxOf { paint.measureText(it) }.toDouble()).toInt().coerceIn(1, maxW)
        val layout = StaticLayout.Builder.obtain(content, 0, content.length, paint, measured).setAlignment(alignment).setIncludePad(true).build()
        val pad = (outlineWidthPx + shadowBlurPx + maxOf(kotlin.math.abs(shadowDx), kotlin.math.abs(shadowDy))).toInt() + 2
        val bmp = Bitmap.createBitmap(layout.width + pad * 2, layout.height + pad * 2, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        canvas.translate(pad.toFloat(), pad.toFloat())
        if (outlineColor != null && outlineWidthPx > 0) {
            val strokePaint = TextPaint(paint).apply {
                style = Paint.Style.STROKE
                strokeWidth = (outlineWidthPx * 2).toFloat()
                strokeJoin = Paint.Join.ROUND
                this.color = outlineColor
                clearShadowLayer()
            }
            StaticLayout.Builder.obtain(content, 0, content.length, strokePaint, measured).setAlignment(alignment).setIncludePad(true).build().draw(canvas)
        }
        layout.draw(canvas)
        return bmp
    }

    fun release() {
        cache.values.forEach { GlKit.deleteTexture(it.texture) }
        cache.clear()
        scratch?.release()
        scratch = null
    }

    companion object {
        private const val WATERMARK_ID = "__watermark"
    }
}
