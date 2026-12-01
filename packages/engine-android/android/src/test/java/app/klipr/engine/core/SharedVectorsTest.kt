package app.klipr.engine.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import kotlin.math.abs

/**
 * Runs the shared vectors from packages/project-model/test-vectors against the Kotlin ports
 * (TUGAS 4.1: identical interpolation in TS, Kotlin and Swift).
 */
class SharedVectorsTest {
    private fun load(name: String): JSONObject {
        val dir = System.getProperty("klipr.vectors") ?: "../../project-model/test-vectors"
        return JSONObject(File(dir, name).readText())
    }

    private fun near(expected: Double, actual: Double, tol: Double, msg: String) {
        if (abs(expected - actual) > tol) throw AssertionError("$msg: expected $expected got $actual")
    }

    @Test
    fun easesMatch() {
        val v = load("keyframes.json")
        val tol = v.getDouble("tolerance")
        val cases = v.getJSONArray("eases")
        var n = 0
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val ease = EngineProject.parseEase(c.get("ease"))
            val samples = c.getJSONArray("samples")
            for (j in 0 until samples.length()) {
                val s = samples.getJSONObject(j)
                near(s.getDouble("y"), Interpolation.applyEase(ease, s.getDouble("u")), tol, "ease ${c.get("ease")} u=${s.getDouble("u")}")
                n++
            }
        }
        assert(n > 100)
    }

    @Test
    fun animsMatch() {
        val v = load("keyframes.json")
        val tol = v.getDouble("tolerance")
        val cases = v.getJSONArray("anims")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val anim = EngineProject.parseAnim(c.getJSONObject("anim"))
            val samples = c.getJSONArray("samples")
            for (j in 0 until samples.length()) {
                val s = samples.getJSONObject(j)
                val got = anim.sample(s.getDouble("t"))
                when (val want = s.get("v")) {
                    is Number -> near(want.toDouble(), got[0], tol, "${c.getString("name")} t=${s.getDouble("t")}")
                    is JSONArray -> for (k in 0 until want.length()) near(want.getDouble(k), got[k], tol, "${c.getString("name")}[$k]")
                }
            }
        }
    }

    @Test
    fun curvesMatch() {
        val v = load("curves.json")
        val tol = v.getDouble("tolerance")
        val cases = v.getJSONArray("curves")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val pts = c.getJSONArray("points").let { a -> (0 until a.length()).map { doubleArrayOf(a.getJSONArray(it).getDouble(0), a.getJSONArray(it).getDouble(1)) } }
            val samples = c.getJSONArray("samples")
            for (j in 0 until samples.length()) {
                val s = samples.getJSONObject(j)
                near(s.getDouble("y"), CurveTable.eval(pts, s.getDouble("x")), tol, "${c.getString("name")} x=${s.getDouble("x")}")
            }
        }
    }

    @Test
    fun transitionWindowsMatch() {
        val v = load("transitions.json")
        val cases = v.getJSONArray("cases")
        fun inf(d: Double) = if (d >= 1e9) Double.POSITIVE_INFINITY else d
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val w = TransitionWindow.of(c.getDouble("requested"), c.getDouble("cut"), inf(c.getDouble("tail")), inf(c.getDouble("head")))
            near(c.getDouble("before"), w.before, 1e-12, "before #$i")
            near(c.getDouble("after"), w.after, 1e-12, "after #$i")
        }
    }

    @Test
    fun textAnimMatches() {
        val v = load("text-anim.json")
        val cases = v.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val ai = c.getJSONObject("animIn").let { TextAnim(it.getString("type"), it.getDouble("duration")) }
            val ao = c.getJSONObject("animOut").let { TextAnim(it.getString("type"), it.getDouble("duration")) }
            val samples = c.getJSONArray("samples")
            for (j in 0 until samples.length()) {
                val s = samples.getJSONObject(j)
                val st = TextAnimation.state(ai, ao, s.getDouble("t"), c.getDouble("duration"))
                val tag = "${ai.type}/${ao.type} t=${s.getDouble("t")}"
                near(s.getDouble("opacity"), st.opacity, 1e-12, "$tag opacity")
                near(s.getDouble("dx"), st.dx, 1e-12, "$tag dx")
                near(s.getDouble("dy"), st.dy, 1e-12, "$tag dy")
                near(s.getDouble("scale"), st.scale, 1e-12, "$tag scale")
                near(s.getDouble("reveal"), st.reveal, 1e-12, "$tag reveal")
            }
        }
    }

    @Test
    fun composedCurvesAreIdentityByDefault() {
        val t = CurveTable.composedRgba(null, null, null, null)
        for (i in 0 until CurveTable.SIZE) assertEquals(i / 255.0, t[i * 4].toDouble(), 1e-6)
    }
}
