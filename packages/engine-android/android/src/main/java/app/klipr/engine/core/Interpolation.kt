package app.klipr.engine.core

import kotlin.math.abs

/**
 * Port of packages/project-model/src/interpolate.ts (canonical). Arithmetic order is kept
 * identical so results match test-vectors/keyframes.json (TUGAS 4.1).
 */
sealed class Ease {
    object Linear : Ease()
    object Hold : Ease()
    data class Bezier(val x1: Double, val y1: Double, val x2: Double, val y2: Double) : Ease()

    companion object {
        val EASE_IN = Bezier(0.42, 0.0, 1.0, 1.0)
        val EASE_OUT = Bezier(0.0, 0.0, 0.58, 1.0)
        val EASE_IN_OUT = Bezier(0.42, 0.0, 0.58, 1.0)
    }
}

data class Keyframe(val t: Double, val v: DoubleArray, val ease: Ease)

/** `{ value }` or `{ keyframes }`; scalars are stored as 1-element arrays. */
sealed class Anim {
    data class Static(val value: DoubleArray) : Anim()
    data class Keys(val keyframes: List<Keyframe>) : Anim()

    fun sample(time: Double): DoubleArray = Interpolation.sample(this, time)

    fun sample1(time: Double): Double = sample(time)[0]

    companion object {
        fun of(v: Double): Anim = Static(doubleArrayOf(v))
    }
}

object Interpolation {
    private const val NEWTON_ITERATIONS = 8
    private const val BISECTION_ITERATIONS = 30
    private const val EPSILON = 1e-7
    private const val MIN_SLOPE = 1e-6

    fun cubicBezier(x1: Double, y1: Double, x2: Double, y2: Double, u: Double): Double {
        if (u <= 0.0) return 0.0
        if (u >= 1.0) return 1.0
        val cx = 3 * x1
        val bx = 3 * (x2 - x1) - cx
        val ax = 1 - cx - bx
        val cy = 3 * y1
        val by = 3 * (y2 - y1) - cy
        val ay = 1 - cy - by
        fun sampleX(s: Double) = ((ax * s + bx) * s + cx) * s
        fun sampleY(s: Double) = ((ay * s + by) * s + cy) * s
        fun slopeX(s: Double) = (3 * ax * s + 2 * bx) * s + cx

        var s = u
        for (i in 0 until NEWTON_ITERATIONS) {
            val x = sampleX(s) - u
            if (abs(x) < EPSILON) return sampleY(s)
            val d = slopeX(s)
            if (abs(d) < MIN_SLOPE) break
            s = s - x / d
        }
        var lo = 0.0
        var hi = 1.0
        s = u
        for (i in 0 until BISECTION_ITERATIONS) {
            val x = sampleX(s)
            if (abs(x - u) < EPSILON) break
            if (u > x) lo = s else hi = s
            s = (lo + hi) / 2
        }
        return sampleY(s)
    }

    fun applyEase(ease: Ease, u: Double): Double = when (ease) {
        Ease.Linear -> u
        Ease.Hold -> if (u >= 1.0) 1.0 else 0.0
        is Ease.Bezier -> cubicBezier(ease.x1, ease.y1, ease.x2, ease.y2, u)
    }

    fun sample(anim: Anim, time: Double): DoubleArray {
        val kfs = when (anim) {
            is Anim.Static -> return anim.value
            is Anim.Keys -> anim.keyframes
        }
        val first = kfs.first()
        val last = kfs.last()
        if (time <= first.t) return first.v
        if (time >= last.t) return last.v
        var lo = 0
        var hi = kfs.size - 1
        while (lo < hi) {
            val mid = (lo + hi + 1) shr 1
            if (kfs[mid].t <= time) lo = mid else hi = mid - 1
        }
        val a = kfs[lo]
        val b = kfs[lo + 1]
        val u = (time - a.t) / (b.t - a.t)
        val e = applyEase(a.ease, u)
        return DoubleArray(a.v.size) { i -> a.v[i] + (b.v[i] - a.v[i]) * e }
    }
}
