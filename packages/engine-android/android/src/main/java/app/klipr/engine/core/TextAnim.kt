package app.klipr.engine.core

import kotlin.math.max
import kotlin.math.min

/** Port of packages/project-model/src/text-anim.ts. */
data class TextAnimState(var opacity: Double = 1.0, var dx: Double = 0.0, var dy: Double = 0.0, var scale: Double = 1.0, var reveal: Double = 1.0)

object TextAnimation {
    private const val SLIDE = 0.1

    private fun apply(type: String, p: Double, s: TextAnimState) {
        val q = 1 - p
        when (type) {
            "fade" -> s.opacity *= p
            "slideUp" -> { s.dy += q * SLIDE; s.opacity *= p }
            "slideDown" -> { s.dy -= q * SLIDE; s.opacity *= p }
            "slideLeft" -> { s.dx += q * SLIDE; s.opacity *= p }
            "slideRight" -> { s.dx -= q * SLIDE; s.opacity *= p }
            "zoom" -> { s.scale *= 0.5 + 0.5 * p; s.opacity *= p }
            "typewriter" -> s.reveal = min(s.reveal, p)
            else -> Unit
        }
    }

    fun state(animIn: TextAnim, animOut: TextAnim, local: Double, duration: Double): TextAnimState {
        val s = TextAnimState()
        if (animIn.duration > 0 && local < animIn.duration) apply(animIn.type, max(0.0, local / animIn.duration), s)
        val remaining = duration - local
        if (animOut.duration > 0 && remaining < animOut.duration) apply(animOut.type, max(0.0, remaining / animOut.duration), s)
        return s
    }
}
