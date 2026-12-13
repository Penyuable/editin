package app.klipr.engine.render

import android.content.Context
import android.opengl.GLES30
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BaseGlShaderProgram
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import app.klipr.engine.core.Clip
import app.klipr.engine.core.PlanItem

/**
 * Per-clip Media3 effect running the KSL chain (ClipRenderer). Frames stay on the GPU from the
 * decoder to the encoder/surface (WARN-01). Output is a canvas-sized straight-alpha layer that
 * Media3's compositor stacks (input 0 on top).
 *
 * Timestamps: Media3 adds each item's offset in its sequence before effects run, and sequences
 * mirror the timeline (fillers fill gaps), so presentationTimeUs is timeline time.
 */
@UnstableApi
class ClipEffect(
    private val item: PlanItem.ClipItem,
    private val state: EngineState,
    private val renderWidth: Int,
    private val renderHeight: Int,
) : GlEffect {
    override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram = Program()

    private inner class Program : BaseGlShaderProgram(false, 1) {
        init { GlKit.retainCurrentContext() }
        private val renderer = ClipRenderer(renderWidth, renderHeight)
        private var inW = 0
        private var inH = 0

        override fun configure(inputWidth: Int, inputHeight: Int): Size {
            inW = inputWidth
            inH = inputHeight
            return Size(renderWidth, renderHeight)
        }

        override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
            val out = GlKit.currentFramebuffer()
            try {
                val clip = state.project.clip(item.clipId) as? Clip.Video
                if (clip == null) {
                    clear(out)
                    return
                }
                renderer.render(clip, state, presentationTimeUs / 1e6, inputTexId, inW, inH, item.incoming, item.outgoing, out)
            } catch (e: Exception) {
                onError(e)
            }
        }

        override fun release() {
            try {
                renderer.release()
            } finally {
                try { super.release() } finally { GlKit.releaseContextOwner() }
            }
        }

        private fun clear(fbo: Int) {
            GlKit.bindTarget(fbo, renderWidth, renderHeight)
            GLES30.glClearColor(0f, 0f, 0f, 0f)
            GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT)
        }
    }
}

/** Fills the frame with a constant straight-alpha color (transparent fillers, canvas background). */
@UnstableApi
class SolidEffect(private val argb: Int, private val renderWidth: Int, private val renderHeight: Int) : GlEffect {
    override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram = object : BaseGlShaderProgram(false, 1) {
        override fun configure(inputWidth: Int, inputHeight: Int) = Size(renderWidth, renderHeight)

        override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
            val fbo = GlKit.currentFramebuffer()
            GlKit.bindTarget(fbo, renderWidth, renderHeight)
            val a = ((argb ushr 24) and 0xff) / 255f
            GLES30.glClearColor(((argb ushr 16) and 0xff) / 255f, ((argb ushr 8) and 0xff) / 255f, (argb and 0xff) / 255f, a)
            GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT)
        }
    }
}

/**
 * Composition-level effect: draws text layers (and the Free-tier watermark) over the
 * composited frame, and records preview frame statistics.
 */
@UnstableApi
class OverlayEffect(
    private val state: EngineState,
    private val renderWidth: Int,
    private val renderHeight: Int,
    private val watermark: Boolean,
    private val countStats: Boolean,
    private val fonts: FontResolver,
) : GlEffect {
    override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram = Program()

    private inner class Program : BaseGlShaderProgram(false, 1) {
        init { GlKit.retainCurrentContext() }
        private val text = TextLayerRenderer(renderWidth, renderHeight, fonts)

        override fun configure(inputWidth: Int, inputHeight: Int) = Size(renderWidth, renderHeight)

        override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
            val started = System.nanoTime()
            val out = GlKit.currentFramebuffer()
            try {
                GlKit.bindEmptyVao()
                GlKit.bindTarget(out, renderWidth, renderHeight)
                GlKit.program("blit").draw(intArrayOf(inputTexId), intArrayOf(GLES30.GL_TEXTURE_2D), floatArrayOf(1f, 0f, 0f, 0f))
                text.draw(state.project, presentationTimeUs / 1e6, watermark, out)
            } catch (e: Exception) {
                onError(e)
            }
            if (countStats) {
                GLES30.glFlush()
                state.stats.onFrame(System.nanoTime() - started)
            }
        }

        override fun release() {
            try {
                text.release()
            } finally {
                try { super.release() } finally { GlKit.releaseContextOwner() }
            }
        }
    }
}
