package app.klipr.engine.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CompositionPlanTest {
    private val still = Transform(Anim.Static(doubleArrayOf(0.0, 0.0)), Anim.of(1.0), Anim.of(0.0), Anim.of(1.0))
    private val neutral = Grade(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, null, null, null, null, null, null, 0.0)

    private fun video(id: String, start: Double, inS: Double, outS: Double, tr: Transition? = null, media: String = "m") =
        Clip.Video(id, start, media, inS, outS, 1.0, still, emptyList(), neutral, tr, 1.0, 0.0, 0.0)

    private fun project(vararg tracks: Track) = EngineProject(
        "prj_x", Canvas(1080, 1920, 30, 0xff000000.toInt()), tracks.toList(),
        mapOf("m" to Media("m", "video", "file:///m.mp4", null, 60.0, 1920, 1080, true)),
        Resolved(emptyMap(), emptyMap()),
    )

    @Test
    fun singleTrackWithoutTransitionsIsOneSequenceWithFillers() {
        val p = project(Track("v1", "video", false, false, listOf(video("a", 1.0, 0.0, 2.0), video("b", 5.0, 0.0, 2.0))))
        val plan = CompositionPlan.build(p)
        val seqs = plan.sequences.filter { it.kind == PlanSequence.Kind.VIDEO }
        assertEquals(1, seqs.size)
        val items = seqs[0].items
        assertTrue(items[0] is PlanItem.Filler) // 0..1
        assertTrue(items[1] is PlanItem.ClipItem)
        assertTrue(items[2] is PlanItem.Filler) // 3..5
        assertEquals(7.0, items.last().end, 1e-9) // padded to project end
        assertEquals(PlanSequence.Kind.BACKGROUND, plan.sequences.last { it.kind != PlanSequence.Kind.AUDIO }.kind)
    }

    @Test
    fun transitionsUseAlternatingRollsWithHandles() {
        val cf = Transition("crossfade", 1.0)
        val p = project(
            Track("v1", "video", false, false, listOf(
                video("a", 0.0, 10.0, 14.0, cf), // 4s, tail handle available
                video("b", 4.0, 10.0, 14.0, cf), // head + tail handles
                video("c", 8.0, 10.0, 14.0),
            )),
        )
        val seqs = CompositionPlan.build(p).sequences.filter { it.kind == PlanSequence.Kind.VIDEO }
        assertEquals(2, seqs.size)
        val roll0 = seqs[0].items.filterIsInstance<PlanItem.ClipItem>()
        val roll1 = seqs[1].items.filterIsInstance<PlanItem.ClipItem>()
        assertEquals(listOf("a", "c"), roll0.map { it.clipId })
        assertEquals(listOf("b"), roll1.map { it.clipId })
        val a = roll0[0]
        val b = roll1[0]
        // Centered window: a extends 0.5s past its end, b starts 0.5s early.
        assertEquals(4.5, a.end, 1e-9)
        assertEquals(14.5, a.sourceOut, 1e-9)
        assertEquals(3.5, b.start, 1e-9)
        assertEquals(9.5, b.sourceIn, 1e-9)
        // b (incoming) sits on the lower roll -> complement shaders.
        assertFalse(b.incoming!!.onTop)
        assertTrue(a.outgoing!!.onTop)
        // c (incoming of b->c) is on the top roll.
        assertTrue(roll0[1].incoming!!.onTop)
        // Rolls never overlap internally.
        for (s in seqs) s.items.zipWithNext().forEach { (x, y) -> assertEquals(x.end, y.start, 1e-9) }
    }

    @Test
    fun hiddenTracksAreSkippedAndTopTrackComesFirst() {
        val p = project(
            Track("v1", "video", false, false, listOf(video("a", 0.0, 0.0, 1.0))),
            Track("v2", "video", false, true, listOf(video("b", 0.0, 0.0, 1.0))),
            Track("v3", "video", false, false, listOf(video("c", 0.0, 0.0, 1.0))),
        )
        val ids = CompositionPlan.build(p).sequences.filter { it.kind == PlanSequence.Kind.VIDEO }.map { it.trackId }
        assertEquals(listOf("v3", "v1"), ids)
    }

    @Test
    fun audioSequencesArePaddedToTheProjectEnd() {
        // A 5 s music clip at 2.7 s under a 10 s video: the audio sequence must also last 10 s.
        val p = project(
            Track("v1", "video", false, false, listOf(video("a", 0.0, 0.0, 10.0))),
            Track("a1", "audio", false, false, listOf(Clip.Audio("m1", 2.7, "m", 0.0, 5.0, 1.0, 1.0, 0.0, 0.0))),
        )
        val audio = CompositionPlan.build(p).sequences.single { it.kind == PlanSequence.Kind.AUDIO }
        assertTrue(audio.items.first() is PlanItem.Gap) // 0..2.7
        assertTrue(audio.items[1] is PlanItem.ClipItem) // 2.7..7.7
        assertTrue(audio.items.last() is PlanItem.Gap) // 7.7..10
        assertEquals(10.0, audio.items.last().end, 1e-9)
        audio.items.zipWithNext().forEach { (x, y) -> assertEquals(x.end, y.start, 1e-9) }
    }

    @Test
    fun noHandlesMeansHardCut() {
        val p = project(Track("v1", "video", false, false, listOf(
            video("a", 0.0, 56.0, 60.0, Transition("crossfade", 1.0)), // ends at media end: no tail
            video("b", 4.0, 0.0, 4.0), // starts at media start: no head
        )))
        val seqs = CompositionPlan.build(p).sequences.filter { it.kind == PlanSequence.Kind.VIDEO }
        assertEquals(1, seqs.size)
    }
}
