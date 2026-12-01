package app.klipr.engine.core

import kotlin.math.max
import kotlin.math.min

/** Port of packages/project-model/src/transition-window.ts. */
data class TransitionWindow(val cut: Double, val before: Double, val after: Double) {
    val start get() = cut - before
    val end get() = cut + after
    val length get() = before + after

    /** Progress 0..1 at timeline time t (clamped). */
    fun progress(t: Double): Double = if (length <= 0.0) 1.0 else ((t - start) / length).coerceIn(0.0, 1.0)

    companion object {
        fun of(requested: Double, cut: Double, tailHandle: Double, headHandle: Double): TransitionWindow {
            val before = min(headHandle, max(requested / 2, requested - tailHandle))
            val after = min(tailHandle, requested - before)
            return TransitionWindow(cut, max(0.0, before), max(0.0, after))
        }
    }
}
