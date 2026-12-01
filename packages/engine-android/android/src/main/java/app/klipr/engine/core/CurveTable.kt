package app.klipr.engine.core

import kotlin.math.sqrt

/** Port of packages/project-model/src/curves.ts (monotone cubic, Fritsch–Carlson). */
object CurveTable {
    const val SIZE = 256

    fun eval(points: List<DoubleArray>, x: Double): Double {
        val n = points.size
        val xs = DoubleArray(n) { points[it][0] }
        val ys = DoubleArray(n) { points[it][1] }
        if (x <= xs[0]) return clamp01(ys[0])
        if (x >= xs[n - 1]) return clamp01(ys[n - 1])
        val m = tangents(xs, ys)
        var k = 0
        while (k < n - 2 && x >= xs[k + 1]) k++
        val h = xs[k + 1] - xs[k]
        val t = (x - xs[k]) / h
        val t2 = t * t
        val t3 = t2 * t
        val h00 = 2 * t3 - 3 * t2 + 1
        val h10 = t3 - 2 * t2 + t
        val h01 = -2 * t3 + 3 * t2
        val h11 = t3 - t2
        return clamp01(h00 * ys[k] + h10 * h * m[k] + h01 * ys[k + 1] + h11 * h * m[k + 1])
    }

    private fun tangents(xs: DoubleArray, ys: DoubleArray): DoubleArray {
        val n = xs.size
        val d = DoubleArray(n - 1) { (ys[it + 1] - ys[it]) / (xs[it + 1] - xs[it]) }
        val m = DoubleArray(n)
        m[0] = d[0]
        m[n - 1] = d[n - 2]
        for (k in 1 until n - 1) {
            val a = d[k - 1]
            val b = d[k]
            m[k] = if (a * b > 0) (a + b) / 2 else 0.0
        }
        for (k in 0 until n - 1) {
            val dk = d[k]
            if (dk == 0.0) {
                m[k] = 0.0
                m[k + 1] = 0.0
                continue
            }
            val alpha = m[k] / dk
            val beta = m[k + 1] / dk
            val s = alpha * alpha + beta * beta
            if (s > 9) {
                val tau = 3 / sqrt(s)
                m[k] = tau * alpha * dk
                m[k + 1] = tau * beta * dk
            }
        }
        return m
    }

    /** Bake a curve; null = identity. */
    fun table(points: List<DoubleArray>?): FloatArray {
        val pts = points ?: listOf(doubleArrayOf(0.0, 0.0), doubleArrayOf(1.0, 1.0))
        return FloatArray(SIZE) { eval(pts, it / (SIZE - 1).toDouble()).toFloat() }
    }

    /**
     * Per-channel tables composed with master (channel ∘ master), interleaved RGBA, as uploaded
     * to the 256x1 curve texture. Mirrors composedCurveTables() in the shaders reference.
     */
    fun composedRgba(master: List<DoubleArray>?, r: List<DoubleArray>?, g: List<DoubleArray>?, b: List<DoubleArray>?): FloatArray {
        val mt = table(master)
        val ch = arrayOf(table(r), table(g), table(b))
        val out = FloatArray(SIZE * 4)
        for (i in 0 until SIZE) {
            for (c in 0 until 3) out[i * 4 + c] = sampleTable(ch[c], mt[i].toDouble()).toFloat()
            out[i * 4 + 3] = 1f
        }
        return out
    }

    fun sampleTable(t: FloatArray, x: Double): Double {
        val p = x.coerceIn(0.0, 1.0) * (t.size - 1)
        val i = p.toInt()
        val f = p - i
        val a = t[i].toDouble()
        val b = t[minOf(i + 1, t.size - 1)].toDouble()
        return a + (b - a) * f
    }

    private fun clamp01(v: Double) = if (v < 0) 0.0 else if (v > 1) 1.0 else v
}
