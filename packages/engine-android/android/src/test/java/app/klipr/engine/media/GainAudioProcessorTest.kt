package app.klipr.engine.media

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import app.klipr.engine.core.*
import app.klipr.engine.render.EngineState
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class GainAudioProcessorTest {
    private fun processor(speed: Double = 1.0, volume: Double = 1.0, fadeOut: Double = 0.0): GainAudioProcessor {
        val clip = Clip.Audio("a", 3.0, "m", 0.0, 4.0, speed, volume, 0.0, fadeOut)
        val state = EngineState(EngineProject("p", Canvas(16, 16, 30, 0),
            listOf(Track("audio", "audio", false, false, listOf(clip))), emptyMap(), Resolved(emptyMap(), emptyMap())))
        return GainAudioProcessor("a", state, 3.0, null, null, false).also {
            it.configure(AudioProcessor.AudioFormat(48000, 1, C.ENCODING_PCM_16BIT))
            it.flush()
        }
    }

    private fun sample(p: GainAudioProcessor): Short {
        val input = ByteBuffer.allocateDirect(2).order(ByteOrder.nativeOrder()).putShort(10000)
        input.flip()
        p.queueInput(input)
        assertEquals(0, input.remaining())
        return p.output.order(ByteOrder.nativeOrder()).short
    }

    @Test fun ordinaryMusicIsAudibleAndVolumeIsApplied() {
        assertEquals(5000.toShort(), sample(processor(volume = 0.5)))
    }

    @Test fun slowClipDoesNotFadeToSilenceBeforeItsEndAfterSeeking() {
        val p = processor(speed = 0.25, fadeOut = 2.0) // 16 seconds on the timeline
        p.flush(AudioProcessor.StreamMetadata.Builder().setPositionOffsetUs(8_000_000).build())
        assertEquals(10000.toShort(), sample(p))
        p.flush(AudioProcessor.StreamMetadata.Builder().setPositionOffsetUs(15_000_000).build())
        assertEquals(5000.toShort(), sample(p))
    }

    @Test fun fastClipFadesAtPresentationTime() {
        val p = processor(speed = 2.0, fadeOut = 1.0) // 2 seconds on the timeline
        p.flush(AudioProcessor.StreamMetadata.Builder().setPositionOffsetUs(1_500_000).build())
        assertEquals(5000.toShort(), sample(p))
    }
}
