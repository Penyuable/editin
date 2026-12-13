package app.klipr.engine.media

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.OverlaySettings
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.SpeedProvider
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.StaticOverlaySettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import app.klipr.engine.core.Clip
import app.klipr.engine.core.CompositionPlan
import app.klipr.engine.core.EngineProject
import app.klipr.engine.core.PlanItem
import app.klipr.engine.core.PlanSequence
import app.klipr.engine.render.ClipEffect
import app.klipr.engine.render.EngineState
import app.klipr.engine.render.FontResolver
import app.klipr.engine.render.OverlayEffect
import app.klipr.engine.render.SolidEffect
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max
import kotlin.math.roundToLong

/** Builds the Media3 [Composition] for preview (proxies, preview size) or export (originals). */
@UnstableApi
class CompositionFactory(private val context: Context, private val fonts: FontResolver) {
    data class Options(val width: Int, val height: Int, val fps: Int, val forExport: Boolean, val watermark: Boolean)

    /** 2x2 transparent PNG used for filler and background items. */
    private val clearImage: Uri by lazy {
        val f = File(context.cacheDir, "klipr_clear.png")
        if (!f.exists()) {
            val bmp = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
            FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
            bmp.recycle()
        }
        Uri.fromFile(f)
    }

    fun build(project: EngineProject, plan: CompositionPlan, state: EngineState, o: Options): Composition {
        val sequences = plan.sequences.map { seq ->
            when (seq.kind) {
                PlanSequence.Kind.VIDEO -> videoSequence(project, seq, state, o)
                PlanSequence.Kind.BACKGROUND -> EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_VIDEO))
                    .addItem(filler(seq.items.first().duration, project.canvas.background, o)).build()
                PlanSequence.Kind.AUDIO -> audioSequence(project, seq, state)
            }
        }
        val settings = object : VideoCompositorSettings {
            override fun getOutputSize(inputSizes: List<Size>) = Size(o.width, o.height)
            override fun getOverlaySettings(inputId: Int, presentationTimeUs: Long): OverlaySettings = StaticOverlaySettings.Builder().build()
        }
        val overlay: Effect = OverlayEffect(state, o.width, o.height, o.watermark, countStats = !o.forExport, fonts = fonts)
        val b = Composition.Builder(sequences).setEffects(Effects(emptyList(), listOf(overlay)))
        // Media3's single-input graph (one video sequence, e.g. an empty project) rejects custom
        // compositor settings; every item already renders at the output size, so DEFAULT is fine.
        val videoSequences = plan.sequences.count { it.kind != PlanSequence.Kind.AUDIO }
        if (videoSequences >= 2) b.setVideoCompositorSettings(settings)
        return b.build()
    }

    companion object {
        /**
         * Frame processor shared by preview and export: SDR input stays in its original
         * (Rec.709 gamma) encoding so KSL grading sees the same values on both platforms (D11).
         */
        fun frameProcessorFactory(): androidx.media3.effect.DefaultVideoFrameProcessor.Factory =
            androidx.media3.effect.DefaultVideoFrameProcessor.Factory.Builder()
                .setSdrWorkingColorSpace(androidx.media3.effect.DefaultVideoFrameProcessor.WORKING_COLOR_SPACE_ORIGINAL)
                .build()
    }

    private fun videoSequence(project: EngineProject, seq: PlanSequence, state: EngineState, o: Options): EditedMediaItemSequence {
        val hasAudio = !seq.muted && seq.items.any { it is PlanItem.ClipItem && !it.isImage && project.media[it.mediaId]?.hasAudio == true }
        val types = if (hasAudio) setOf(C.TRACK_TYPE_VIDEO, C.TRACK_TYPE_AUDIO) else setOf(C.TRACK_TYPE_VIDEO)
        // A sequence built with explicit track types already computes its forceAudioTrack flag from
        // them; experimentalSetForceAudioTrack() is only legal on a sequence built without types and
        // throws IllegalStateException (no message) on this one, which used to stop every preview
        // that contained an audible video clip with "E_PROJECT_INVALID: invalid project".
        val b = EditedMediaItemSequence.Builder(types)
        for (item in seq.items) {
            when (item) {
                is PlanItem.Filler -> b.addItem(filler(item.duration, 0x00000000, o))
                is PlanItem.Gap -> b.addItem(filler(item.duration, 0x00000000, o))
                is PlanItem.ClipItem -> b.addItem(videoItem(project, item, state, o, removeAudio = !hasAudio))
            }
        }
        return b.build()
    }

    private fun videoItem(project: EngineProject, item: PlanItem.ClipItem, state: EngineState, o: Options, removeAudio: Boolean): EditedMediaItem {
        val media = project.media[item.mediaId] ?: error("missing media ${item.mediaId}")
        // Proxies for preview only; originals for export (WARN-10).
        val uri = if (!o.forExport && media.proxyUri != null) media.proxyUri else media.localUri
        val effects = listOf<Effect>(ClipEffect(item, state, o.width, o.height))
        if (item.isImage) {
            val ms = max(1L, (item.duration * 1000).roundToLong())
            val mi = MediaItem.Builder().setUri(uri).setImageDurationMs(ms).build()
            return EditedMediaItem.Builder(mi).setDurationUs(ms * 1000).setFrameRate(o.fps).setEffects(Effects(emptyList(), effects)).build()
        }
        val startUs = (max(0.0, item.sourceIn) * 1e6).roundToLong()
        val endUs = (item.sourceOut * 1e6).roundToLong()
        val clipping = MediaItem.ClippingConfiguration.Builder()
            .setStartPositionUs(startUs)
            .setEndPositionUs(endUs)
            .build()
        val mi = MediaItem.Builder().setUri(uri).setClippingConfiguration(clipping).build()
        val audio = mutableListOf<AudioProcessor>()
        if (!removeAudio) {
            audio += GainAudioProcessor(
                item.clipId, state, item.start,
                rampIn = item.incoming?.window?.let { it.start..it.end },
                rampOut = item.outgoing?.window?.let { it.start..it.end },
                forceMute = !media.hasAudio,
            )
        }
        val b = EditedMediaItem.Builder(mi)
            // CompositionPlayer needs the ORIGINAL media duration upfront (it cannot probe files);
            // presentation duration is derived from it, the clipping and the speed.
            .setDurationUs(sourceDurationUs(media.duration, endUs))
            .setEffects(Effects(audio, effects))
            .setRemoveAudio(removeAudio || !media.hasAudio)
            .setFrameRate(o.fps)
        if (item.speed != 1.0) b.setSpeed(constantSpeed(item.speed.toFloat()))
        return b.build()
    }

    private fun audioSequence(project: EngineProject, seq: PlanSequence, state: EngineState): EditedMediaItemSequence {
        val b = EditedMediaItemSequence.Builder(setOf(C.TRACK_TYPE_AUDIO))
        for (item in seq.items) {
            when (item) {
                is PlanItem.Gap, is PlanItem.Filler -> b.addGap(max(1L, (item.duration * 1e6).roundToLong()))
                is PlanItem.ClipItem -> {
                    val media = project.media[item.mediaId] ?: error("missing media ${item.mediaId}")
                    val clip = project.clip(item.clipId) as? Clip.Audio
                    val endUs = (item.sourceOut * 1e6).roundToLong()
                    val clipping = MediaItem.ClippingConfiguration.Builder()
                        .setStartPositionUs((max(0.0, item.sourceIn) * 1e6).roundToLong())
                        .setEndPositionUs(endUs).build()
                    val mi = MediaItem.Builder().setUri(media.localUri).setClippingConfiguration(clipping).build()
                    val gain = GainAudioProcessor(item.clipId, state, item.start, null, null, forceMute = clip == null)
                    val eb = EditedMediaItem.Builder(mi)
                        .setDurationUs(sourceDurationUs(media.duration, endUs))
                        .setRemoveVideo(true)
                        .setEffects(Effects(listOf(gain), emptyList()))
                    if (item.speed != 1.0) eb.setSpeed(constantSpeed(item.speed.toFloat()))
                    b.addItem(eb.build())
                }
            }
        }
        return b.build()
    }

    private fun filler(durationSec: Double, argb: Int, o: Options): EditedMediaItem {
        val ms = max(1L, (durationSec * 1000).roundToLong())
        val mi = MediaItem.Builder().setUri(clearImage).setImageDurationMs(ms).build()
        return EditedMediaItem.Builder(mi).setDurationUs(ms * 1000).setFrameRate(o.fps)
            .setEffects(Effects(emptyList(), listOf(SolidEffect(argb, o.width, o.height)))).build()
    }

    /** Original media duration in µs, never shorter than the clip end (float rounding). */
    private fun sourceDurationUs(mediaDurationSec: Double, clipEndUs: Long): Long =
        max(max(1L, (mediaDurationSec * 1e6).roundToLong()), clipEndUs)

    private fun constantSpeed(speed: Float) = object : SpeedProvider {
        override fun getSpeed(timeUs: Long) = speed
        override fun getNextSpeedChangeTimeUs(timeUs: Long) = C.TIME_UNSET
    }
}
