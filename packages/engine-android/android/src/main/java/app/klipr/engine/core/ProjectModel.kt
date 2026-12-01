package app.klipr.engine.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * Typed, immutable view of the project JSON (schemaVersion 1, see packages/project-model/src/schema.ts).
 * The engine keeps the raw JSON tree for patching and re-parses into this model after each change.
 */
class EngineProjectException(message: String) : Exception(message)

data class Canvas(val width: Int, val height: Int, val fps: Int, val background: Int)

data class Media(
    val id: String,
    val kind: String,
    val localUri: String,
    val proxyUri: String?,
    val duration: Double,
    val width: Int,
    val height: Int,
    val hasAudio: Boolean,
)

data class Transform(val position: Anim, val scale: Anim, val rotation: Anim, val opacity: Anim)

data class Effect(val id: String, val type: String, val enabled: Boolean, val intensity: Double, val params: Map<String, Anim>)

data class Transition(val type: String, val duration: Double)

data class Grade(
    val exposure: Double,
    val contrast: Double,
    val highlights: Double,
    val shadows: Double,
    val temperature: Double,
    val tint: Double,
    val saturation: Double,
    val master: List<DoubleArray>?,
    val r: List<DoubleArray>?,
    val g: List<DoubleArray>?,
    val b: List<DoubleArray>?,
    /** h,s,l per band in HSL_COLORS order; null when no band is set. */
    val hsl: Array<DoubleArray>?,
    val lutAssetId: String?,
    val lutIntensity: Double,
) {
    val hasCurves get() = master != null || r != null || g != null || b != null
    val isNeutral
        get() = exposure == 0.0 && contrast == 0.0 && highlights == 0.0 && shadows == 0.0 && temperature == 0.0 &&
            tint == 0.0 && saturation == 0.0 && !hasCurves && hsl == null && lutAssetId == null

    /** Stable key of the curve inputs (for texture caching). */
    val curveKey: String
        get() = listOf(master, r, g, b).joinToString("|") { c -> c?.joinToString(";") { "${it[0]},${it[1]}" } ?: "-" }

    companion object {
        val HSL_COLORS = listOf("red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta")
    }
}

data class TextStyle(
    val fontFamily: String,
    val fontAssetId: String?,
    val size: Double,
    val color: Int,
    val align: String,
    val bold: Boolean,
    val italic: Boolean,
    val outlineColor: Int?,
    val outlineWidth: Double,
    val shadowColor: Int?,
    val shadowBlur: Double,
    val shadowOffset: DoubleArray,
)

data class TextAnim(val type: String, val duration: Double)

sealed class Clip {
    abstract val id: String
    abstract val start: Double
    abstract val duration: Double
    val end get() = start + duration

    data class Video(
        override val id: String,
        override val start: Double,
        val mediaId: String,
        val inS: Double,
        val outS: Double,
        val speed: Double,
        val transform: Transform,
        val effects: List<Effect>,
        val grade: Grade,
        val transitionOut: Transition?,
        val volume: Double,
        val fadeIn: Double,
        val fadeOut: Double,
    ) : Clip() {
        override val duration get() = (outS - inS) / speed
    }

    data class Audio(
        override val id: String,
        override val start: Double,
        val mediaId: String,
        val inS: Double,
        val outS: Double,
        val speed: Double,
        val volume: Double,
        val fadeIn: Double,
        val fadeOut: Double,
    ) : Clip() {
        override val duration get() = (outS - inS) / speed
    }

    data class Text(
        override val id: String,
        override val start: Double,
        override val duration: Double,
        val text: String,
        val style: TextStyle,
        val transform: Transform,
        val animIn: TextAnim,
        val animOut: TextAnim,
    ) : Clip()
}

data class Track(val id: String, val type: String, val muted: Boolean, val hidden: Boolean, val clips: List<Clip>)

data class Resolved(val luts: Map<String, String>, val fonts: Map<String, String>)

data class EngineProject(val id: String, val canvas: Canvas, val tracks: List<Track>, val media: Map<String, Media>, val resolved: Resolved) {
    val duration: Double get() = tracks.flatMap { it.clips }.maxOfOrNull { it.end } ?: 0.0

    private val clipIndex: Map<String, Pair<Track, Clip>> by lazy {
        buildMap { for (t in tracks) for (c in t.clips) put(c.id, t to c) }
    }

    fun clip(id: String): Clip? = clipIndex[id]?.second

    fun trackOf(clipId: String): Track? = clipIndex[clipId]?.first

    /** Next clip on the same track that starts at this clip's end (within half a frame). */
    fun nextAdjacent(track: Track, clip: Clip): Clip? {
        val half = 0.5 / canvas.fps
        return track.clips.firstOrNull { it.id != clip.id && kotlin.math.abs(it.start - clip.end) < half }
    }

    fun previousAdjacent(track: Track, clip: Clip): Clip? {
        val half = 0.5 / canvas.fps
        return track.clips.firstOrNull { it.id != clip.id && kotlin.math.abs(it.end - clip.start) < half }
    }

    /** Transition window of [clip]'s transitionOut (mirrors transitionWindow() in timeline.ts). */
    fun transitionWindow(track: Track, clip: Clip.Video): TransitionWindow? {
        val tr = clip.transitionOut ?: return null
        val next = nextAdjacent(track, clip) as? Clip.Video ?: return null
        val ma = media[clip.mediaId] ?: return null
        val mb = media[next.mediaId] ?: return null
        val tail = if (ma.kind == "image") Double.POSITIVE_INFINITY else maxOf(0.0, (ma.duration - clip.outS) / clip.speed)
        val head = if (mb.kind == "image") Double.POSITIVE_INFINITY else maxOf(0.0, next.inS / next.speed)
        return TransitionWindow.of(tr.duration, clip.end, tail, head)
    }

    companion object {
        fun parse(json: JSONObject, resolved: Resolved): EngineProject {
            val version = json.optInt("schemaVersion", -1)
            if (version != 1) throw EngineProjectException("unsupported schemaVersion $version")
            val c = json.getJSONObject("canvas")
            val canvas = Canvas(c.getInt("width"), c.getInt("height"), c.getInt("fps"), parseColor(c.optString("background", "#000000ff")))
            val media = buildMap {
                val arr = json.getJSONArray("media")
                for (i in 0 until arr.length()) {
                    val m = arr.getJSONObject(i)
                    put(
                        m.getString("id"),
                        Media(
                            m.getString("id"), m.getString("kind"), m.getString("localUri"),
                            if (m.has("proxyUri") && !m.isNull("proxyUri")) m.getString("proxyUri") else null,
                            m.optDouble("duration", 0.0), m.optInt("width"), m.optInt("height"), m.optBoolean("hasAudio"),
                        ),
                    )
                }
            }
            val tracks = json.getJSONArray("tracks").objects().map { t ->
                val type = t.getString("type")
                Track(
                    t.getString("id"), type, t.optBoolean("muted"), t.optBoolean("hidden"),
                    t.getJSONArray("clips").objects().map { parseClip(it) }.sortedBy { it.start },
                )
            }
            return EngineProject(json.getString("id"), canvas, tracks, media, resolved)
        }

        fun parseResolved(json: JSONObject?): Resolved {
            fun map(key: String): Map<String, String> {
                val o = json?.optJSONObject(key) ?: return emptyMap()
                return o.keys().asSequence().associateWith { o.getString(it) }
            }
            return Resolved(map("luts"), map("fonts"))
        }

        private fun parseClip(o: JSONObject): Clip = when (val kind = o.getString("kind")) {
            "video" -> Clip.Video(
                o.getString("id"), o.getDouble("start"), o.getString("mediaId"), o.getDouble("in"), o.getDouble("out"),
                o.getDouble("speed"), parseTransform(o.getJSONObject("transform")),
                o.getJSONArray("effects").objects().map { parseEffect(it) }, parseGrade(o.getJSONObject("grade")),
                o.optJSONObject("transitionOut")?.let { Transition(it.getString("type"), it.getDouble("duration")) },
                o.optDouble("volume", 1.0), o.optDouble("fadeIn", 0.0), o.optDouble("fadeOut", 0.0),
            )
            "audio" -> Clip.Audio(
                o.getString("id"), o.getDouble("start"), o.getString("mediaId"), o.getDouble("in"), o.getDouble("out"),
                o.getDouble("speed"), o.optDouble("volume", 1.0), o.optDouble("fadeIn", 0.0), o.optDouble("fadeOut", 0.0),
            )
            "text" -> {
                val s = o.getJSONObject("style")
                val outline = s.optJSONObject("outline")
                val shadow = s.optJSONObject("shadow")
                Clip.Text(
                    o.getString("id"), o.getDouble("start"), o.getDouble("duration"), o.getString("text"),
                    TextStyle(
                        s.getString("fontFamily"), s.optString("fontAssetId").ifEmpty { null }, s.getDouble("size"),
                        parseColor(s.getString("color")), s.optString("align", "center"), s.optBoolean("bold"), s.optBoolean("italic"),
                        outline?.let { parseColor(it.getString("color")) }, outline?.optDouble("width", 0.0) ?: 0.0,
                        shadow?.let { parseColor(it.getString("color")) }, shadow?.optDouble("blur", 0.0) ?: 0.0,
                        shadow?.optJSONArray("offset")?.let { doubleArrayOf(it.getDouble(0), it.getDouble(1)) } ?: doubleArrayOf(0.0, 0.0),
                    ),
                    parseTransform(o.getJSONObject("transform")),
                    o.getJSONObject("animIn").let { TextAnim(it.getString("type"), it.getDouble("duration")) },
                    o.getJSONObject("animOut").let { TextAnim(it.getString("type"), it.getDouble("duration")) },
                )
            }
            else -> throw EngineProjectException("unknown clip kind $kind")
        }

        private fun parseTransform(o: JSONObject) = Transform(
            parseAnim(o.getJSONObject("position")), parseAnim(o.getJSONObject("scale")),
            parseAnim(o.getJSONObject("rotation")), parseAnim(o.getJSONObject("opacity")),
        )

        private fun parseEffect(o: JSONObject): Effect {
            val p = o.getJSONObject("params")
            return Effect(
                o.getString("id"), o.getString("type"), o.optBoolean("enabled", true), o.optDouble("intensity", 1.0),
                p.keys().asSequence().associateWith { parseAnim(p.getJSONObject(it)) },
            )
        }

        private fun parseGrade(o: JSONObject): Grade {
            val curves = o.optJSONObject("curves") ?: JSONObject()
            fun curve(k: String): List<DoubleArray>? = curves.optJSONArray(k)?.let { a ->
                (0 until a.length()).map { i -> a.getJSONArray(i).let { doubleArrayOf(it.getDouble(0), it.getDouble(1)) } }
            }
            val hslObj = o.optJSONObject("hsl") ?: JSONObject()
            val hsl = if (hslObj.length() == 0) null else Array(8) { i ->
                hslObj.optJSONObject(Grade.HSL_COLORS[i])?.let { doubleArrayOf(it.getDouble("h"), it.getDouble("s"), it.getDouble("l")) }
                    ?: doubleArrayOf(0.0, 0.0, 0.0)
            }
            val lut = o.optJSONObject("lut")
            return Grade(
                o.optDouble("exposure", 0.0), o.optDouble("contrast", 0.0), o.optDouble("highlights", 0.0),
                o.optDouble("shadows", 0.0), o.optDouble("temperature", 0.0), o.optDouble("tint", 0.0),
                o.optDouble("saturation", 0.0), curve("master"), curve("r"), curve("g"), curve("b"), hsl,
                lut?.getString("assetId"), lut?.optDouble("intensity", 1.0) ?: 0.0,
            )
        }

        fun parseAnim(o: JSONObject): Anim {
            if (o.has("value")) return Anim.Static(values(o.get("value")))
            val kfs = o.getJSONArray("keyframes").objects().map { k ->
                Keyframe(k.getDouble("t"), values(k.get("v")), parseEase(k.opt("ease")))
            }
            if (kfs.isEmpty()) throw EngineProjectException("empty keyframes")
            return Anim.Keys(kfs)
        }

        private fun values(v: Any): DoubleArray = when (v) {
            is Number -> doubleArrayOf(v.toDouble())
            is JSONArray -> DoubleArray(v.length()) { v.getDouble(it) }
            else -> throw EngineProjectException("bad animatable value")
        }

        fun parseEase(e: Any?): Ease = when (e) {
            null, JSONObject.NULL, "linear" -> Ease.Linear
            "hold" -> Ease.Hold
            "easeIn" -> Ease.EASE_IN
            "easeOut" -> Ease.EASE_OUT
            "easeInOut" -> Ease.EASE_IN_OUT
            is JSONObject -> e.getJSONArray("bezier").let { Ease.Bezier(it.getDouble(0), it.getDouble(1), it.getDouble(2), it.getDouble(3)) }
            else -> throw EngineProjectException("unknown ease $e")
        }

        /** #RRGGBBAA -> ARGB int. */
        fun parseColor(s: String): Int {
            val hex = s.removePrefix("#")
            if (hex.length != 8) throw EngineProjectException("bad color $s")
            val rgba = hex.toLong(16)
            val r = (rgba shr 24) and 0xff
            val g = (rgba shr 16) and 0xff
            val b = (rgba shr 8) and 0xff
            val a = rgba and 0xff
            return ((a shl 24) or (r shl 16) or (g shl 8) or b).toInt()
        }
    }
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
