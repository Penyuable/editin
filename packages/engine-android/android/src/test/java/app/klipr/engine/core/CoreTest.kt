package app.klipr.engine.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

class CoreTest {
    private val fixture: JSONObject by lazy {
        val dir = System.getProperty("klipr.vectors") ?: "../../project-model/test-vectors"
        JSONObject(File(File(dir).parentFile, "test/fixtures/v1-prd-example.json").readText())
    }

    @Test
    fun parsesPrdExample() {
        val p = EngineProject.parse(fixture, Resolved(mapOf("lut_teal_orange" to "/x.cube"), emptyMap()))
        val c = p.clip("clp_1") as Clip.Video
        assertEquals(5.6, c.duration, 1e-9)
        assertEquals(0.2, c.grade.exposure, 0.0)
        assertEquals("lut_teal_orange", c.grade.lutAssetId)
        assertEquals(1.15, c.transform.scale.sample1(5.0), 1e-12)
        assertTrue(c.grade.hsl!![1][2] == 0.05)
        assertEquals(0xff000000.toInt(), p.canvas.background)
    }

    @Test
    fun rejectsUnknownSchemaVersion() {
        val bad = JSONObject(fixture.toString()).put("schemaVersion", 99)
        try {
            EngineProject.parse(bad, Resolved(emptyMap(), emptyMap()))
            fail("expected failure")
        } catch (e: EngineProjectException) {
            assertTrue(e.message!!.contains("schemaVersion"))
        }
    }

    @Test
    fun appliesImmerStylePatches() {
        val doc = JSONObject(fixture.toString())
        val patches = JSONArray(
            """[
              {"op":"replace","path":["tracks",0,"clips",0,"grade","exposure"],"value":1.5},
              {"op":"add","path":["tracks",0,"clips",0,"effects",0],"value":{"id":"fx_new","type":"blur","enabled":true,"intensity":1,"params":{"radius":{"value":0.5}}}},
              {"op":"remove","path":["tracks",0,"clips",0,"transitionOut"]},
              {"op":"replace","path":["name"],"value":"Renamed"}
            ]""",
        )
        JsonPatch.apply(doc, patches)
        val p = EngineProject.parse(doc, Resolved(emptyMap(), emptyMap()))
        val c = p.clip("clp_1") as Clip.Video
        assertEquals(1.5, c.grade.exposure, 0.0)
        assertEquals(listOf("fx_new", "fx_1"), c.effects.map { it.id })
        assertNull(c.transitionOut)
        assertEquals("Renamed", doc.getString("name"))
    }

    @Test
    fun arrayLengthPatchTruncates() {
        val doc = JSONObject("""{"a":[1,2,3,4]}""")
        JsonPatch.apply(doc, JSONArray("""[{"op":"replace","path":["a","length"],"value":2}]"""))
        assertEquals(2, doc.getJSONArray("a").length())
    }

    @Test
    fun parsesCubeFiles() {
        val text = "TITLE \"t\"\nLUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n" +
            "0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n"
        val lut = CubeLut.parse(text.reader())
        assertEquals(2, lut.size)
        assertEquals("t", lut.title)
        assertEquals(1f, lut.data[3], 0f) // second entry red = 1 (red fastest)
        for (bad in listOf("LUT_1D_SIZE 4", "0 0 0", "LUT_3D_SIZE 2\n0 0 0", "LUT_3D_SIZE 99", "LUT_3D_SIZE 2\n0 0 x")) {
            try {
                CubeLut.parse(bad.reader())
                fail("accepted: $bad")
            } catch (_: CubeLut.ParseException) {
            }
        }
    }

    @Test
    fun parsesGoldenLut() {
        val dir = System.getProperty("klipr.vectors") ?: "../../project-model/test-vectors"
        val f = File(File(dir).parentFile.parentFile, "shaders/goldens/test_lut_17.cube")
        val lut = f.reader().use { CubeLut.parse(it) }
        assertEquals(17, lut.size)
        assertEquals(17 * 17 * 17 * 3, lut.data.size)
    }
}
