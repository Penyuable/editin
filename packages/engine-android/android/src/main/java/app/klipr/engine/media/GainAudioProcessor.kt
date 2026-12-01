package app.klipr.engine.media

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import app.klipr.engine.core.Clip
import app.klipr.engine.render.EngineState
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Per-clip volume, fade in/out and an automatic crossfade inside transition windows.
 * Volume/fades are read live from [EngineState] (no composition rebuild on slider drags).
 *
 * Position tracking assumes processors see source-rate audio before Media3's speed change, so
 * elapsed source seconds are divided by speed to get timeline seconds (exact at speed 1).
 */
@UnstableApi
class GainAudioProcessor(
    private val clipId: String,
    private val state: EngineState,
    /** Timeline time of the item's first sample (clip.start - transition pre-roll). */
    private val itemStart: Double,
    private val speed: Double,
    /** Crossfade ramps (timeline seconds) for transition windows; null when none. */
    private val rampIn: ClosedFloatingPointRange<Double>?,
    private val rampOut: ClosedFloatingPointRange<Double>?,
    private val forceMute: Boolean,
) : BaseAudioProcessor() {
    private var framesSinceFlush = 0L
    private var positionOffsetSec = 0.0

    override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT) {
            throw AudioProcessor.UnhandledAudioFormatException(inputAudioFormat)
        }
        return inputAudioFormat
    }

    override fun onFlush(streamMetadata: AudioProcessor.StreamMetadata) {
        framesSinceFlush = 0
        positionOffsetSec = streamMetadata.positionOffsetUs / 1e6
    }

    override fun onReset() {
        framesSinceFlush = 0
        positionOffsetSec = 0.0
    }

    private fun gainAt(timelineT: Double): Float {
        if (forceMute) return 0f
        val clip = state.project.clip(clipId) ?: return 0f
        val (volume, fadeIn, fadeOut) = when (clip) {
            is Clip.Video -> Triple(clip.volume, clip.fadeIn, clip.fadeOut)
            is Clip.Audio -> Triple(clip.volume, clip.fadeIn, clip.fadeOut)
            else -> return 0f
        }
        val local = timelineT - clip.start
        var g = volume
        if (fadeIn > 0 && local < fadeIn) g *= (local / fadeIn).coerceIn(0.0, 1.0)
        val rem = clip.duration - local
        if (fadeOut > 0 && rem < fadeOut) g *= (rem / fadeOut).coerceIn(0.0, 1.0)
        rampIn?.let { r -> if (timelineT < r.endInclusive) g *= ((timelineT - r.start) / (r.endInclusive - r.start)).coerceIn(0.0, 1.0) }
        rampOut?.let { r -> if (timelineT > r.start) g *= ((r.endInclusive - timelineT) / (r.endInclusive - r.start)).coerceIn(0.0, 1.0) }
        return g.toFloat()
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val remaining = inputBuffer.remaining()
        if (remaining == 0) return
        val fmt = inputAudioFormat
        val bytesPerFrame = fmt.bytesPerFrame
        val frames = remaining / bytesPerFrame
        val sourceElapsed = positionOffsetSec + framesSinceFlush.toDouble() / fmt.sampleRate
        // One gain per buffer (buffers are ~10-20 ms): smooth enough for fades and cheap.
        val gain = gainAt(itemStart + sourceElapsed / speed)
        val out = replaceOutputBuffer(remaining).order(ByteOrder.nativeOrder())
        val input = inputBuffer.order(ByteOrder.nativeOrder())
        if (fmt.encoding == C.ENCODING_PCM_16BIT) {
            while (input.hasRemaining()) {
                val v = (input.short * gain).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
                out.putShort(v.toShort())
            }
        } else {
            while (input.hasRemaining()) out.putFloat(input.float * gain)
        }
        out.flip()
        framesSinceFlush += frames
    }
}
