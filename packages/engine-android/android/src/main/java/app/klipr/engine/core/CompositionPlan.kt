package app.klipr.engine.core

/**
 * Maps the project timeline onto Media3 sequences (pure logic, unit-tested).
 *
 * - Each visible video track becomes 1 sequence, or 2 ("A/B rolls") when it has transitions,
 *   so the outgoing and incoming clip overlap in time inside the transition window.
 * - Media3 fills sequence gaps with opaque black, so gaps are filled with transparent filler
 *   items instead, and every video sequence is padded to the project duration.
 * - Audio sequences are padded to the project duration with silence too: with an audio sequence
 *   that ends before the video, Media3 1.11's CompositionPlayer never reaches STATE_ENDED (its
 *   position runs past the project end and playback looks frozen).
 * - Media3's compositor draws input 0 on top, so sequences are ordered top layer first; the
 *   background (canvas color) sequence is last.
 * - Within a track, roll 0 is above roll 1. When the incoming clip of a transition sits on the
 *   bottom roll, its role is marked onTop=false and the shaders use the coverage-complement
 *   variants (see transitions.ksl / ClipEffect).
 */
data class TransitionRole(val type: String, val window: TransitionWindow, val onTop: Boolean)

sealed class PlanItem {
    abstract val start: Double
    abstract val end: Double
    val duration get() = end - start

    data class ClipItem(
        val clipId: String,
        val mediaId: String,
        val isImage: Boolean,
        override val start: Double,
        override val end: Double,
        /** Source range in seconds (ignored for images). */
        val sourceIn: Double,
        val sourceOut: Double,
        val speed: Double,
        val incoming: TransitionRole?,
        val outgoing: TransitionRole?,
    ) : PlanItem()

    data class Filler(override val start: Double, override val end: Double) : PlanItem()

    data class Gap(override val start: Double, override val end: Double) : PlanItem()
}

data class PlanSequence(val trackId: String, val roll: Int, val kind: Kind, val muted: Boolean, val items: List<PlanItem>) {
    enum class Kind { VIDEO, AUDIO, BACKGROUND }
}

data class CompositionPlan(val sequences: List<PlanSequence>, val duration: Double) {
    companion object {
        private const val EPS = 1e-6

        fun build(p: EngineProject): CompositionPlan {
            val duration = maxOf(p.duration, 1.0 / p.canvas.fps)
            val out = mutableListOf<PlanSequence>()
            // Tracks are stored bottom -> top (v1, v2, v3); Media3 wants top first.
            for (track in p.tracks.filter { it.type == "video" && !it.hidden }.asReversed()) {
                out += videoTrack(p, track, duration)
            }
            out += PlanSequence("background", 0, PlanSequence.Kind.BACKGROUND, true, listOf(PlanItem.Filler(0.0, duration)))
            for (track in p.tracks.filter { it.type == "audio" && !it.muted }) {
                val clips = track.clips.filterIsInstance<Clip.Audio>()
                if (clips.isEmpty()) continue
                val items = mutableListOf<PlanItem>()
                var cursor = 0.0
                for (c in clips) {
                    if (c.start > cursor + EPS) items += PlanItem.Gap(cursor, c.start)
                    items += PlanItem.ClipItem(c.id, c.mediaId, false, c.start, c.end, c.inS, c.outS, c.speed, null, null)
                    cursor = c.end
                }
                if (duration > cursor + EPS) items += PlanItem.Gap(cursor, duration)
                out += PlanSequence(track.id, 0, PlanSequence.Kind.AUDIO, false, items)
            }
            return CompositionPlan(out, duration)
        }

        private fun videoTrack(p: EngineProject, track: Track, duration: Double): List<PlanSequence> {
            val clips = track.clips.filterIsInstance<Clip.Video>()
            if (clips.isEmpty()) return emptyList()
            // Transition window between clip i and i+1 (null = hard cut).
            val windows = clips.mapIndexed { i, c ->
                if (i == clips.size - 1) null else p.transitionWindow(track, c)?.takeIf { it.length > EPS && p.nextAdjacent(track, c)?.id == clips[i + 1].id }
            }.toMutableList()
            val roll = IntArray(clips.size)
            for (i in 1 until clips.size) roll[i] = if (windows[i - 1] != null) 1 - roll[i - 1] else roll[i - 1]

            val perRoll = arrayOf(mutableListOf<PlanItem.ClipItem>(), mutableListOf())
            for ((i, c) in clips.withIndex()) {
                var winIn = if (i > 0) windows[i - 1] else null
                val winOut = windows[i]
                val r = roll[i]
                val prevOnRoll = perRoll[r].lastOrNull()
                // Keep items on one roll from overlapping (tight back-to-back transitions).
                if (winIn != null && prevOnRoll != null) {
                    val overlap = prevOnRoll.end - (c.start - winIn.before)
                    if (overlap > EPS) {
                        winIn = winIn.copy(before = maxOf(0.0, winIn.before - overlap))
                        windows[i - 1] = winIn
                    }
                }
                val media = p.media[c.mediaId] ?: throw EngineProjectException("missing media ${c.mediaId}")
                val before = winIn?.before ?: 0.0
                val after = winOut?.after ?: 0.0
                perRoll[r] += PlanItem.ClipItem(
                    clipId = c.id, mediaId = c.mediaId, isImage = media.kind == "image",
                    start = c.start - before, end = c.end + after,
                    sourceIn = c.inS - before * c.speed, sourceOut = c.outS + after * c.speed, speed = c.speed,
                    incoming = winIn?.let { TransitionRole(clips[i - 1].transitionOut!!.type, it, onTop = r == 0) },
                    outgoing = winOut?.let { TransitionRole(c.transitionOut!!.type, it, onTop = r == 0) },
                )
            }
            // The outgoing role of clip i-1 must see the (possibly adjusted) window too.
            for (r in 0..1) {
                perRoll[r].replaceAll { item ->
                    val idx = clips.indexOfFirst { it.id == item.clipId }
                    val w = windows.getOrNull(idx)
                    if (item.outgoing != null && w != null) item.copy(outgoing = item.outgoing.copy(window = w), end = clips[idx].end + w.after,
                        sourceOut = clips[idx].outS + w.after * clips[idx].speed) else item
                }
            }
            return (0..1).filter { perRoll[it].isNotEmpty() }.map { r ->
                PlanSequence(track.id, r, PlanSequence.Kind.VIDEO, track.muted, withFillers(perRoll[r].sortedBy { it.start }, duration))
            }
        }

        private fun withFillers(items: List<PlanItem.ClipItem>, duration: Double): List<PlanItem> {
            val out = mutableListOf<PlanItem>()
            var cursor = 0.0
            for (it in items) {
                if (it.start > cursor + EPS) out += PlanItem.Filler(cursor, it.start)
                out += it
                cursor = it.end
            }
            if (duration > cursor + EPS) out += PlanItem.Filler(cursor, duration)
            return out
        }
    }
}
