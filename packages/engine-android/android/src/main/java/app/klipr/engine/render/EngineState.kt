package app.klipr.engine.render

import app.klipr.engine.core.CubeLut
import app.klipr.engine.core.EngineProject
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * State shared between the engine (main thread) and the GL effects (Media3 GL threads).
 * Effects read [project] every frame, so parameter edits (grade, effect params, transforms,
 * text) show up without rebuilding the Media3 composition.
 */
class EngineState(project: EngineProject) {
    @Volatile var project: EngineProject = project

    /** Before/after split: clip id and x position (0..1), or null. */
    @Volatile var compare: Pair<String, Float>? = null

    val luts = LutCache()
    val stats = RenderStats()
}

/** Parsed LUT files, keyed by asset id + path (parse once, upload per GL context). */
class LutCache {
    private val cache = ConcurrentHashMap<String, CubeLut>()

    fun get(assetId: String, path: String?): CubeLut? {
        if (path == null) return null
        val key = "$assetId@$path"
        cache[key]?.let { return it }
        val file = File(path.removePrefix("file://"))
        if (!file.exists()) return null
        val lut = file.reader().use { CubeLut.parse(it) }
        cache[key] = lut
        return lut
    }

    fun prefetch(assetId: String, path: String) {
        runCatching { get(assetId, path) }
    }
}

/** Preview render statistics for the benchmark page (TUGAS 1.4). */
class RenderStats {
    private val frameTimes = LongArray(240)
    private var count = 0L
    private var head = 0
    @Volatile var renderedFrames = 0L
        private set
    @Volatile var totalRenderNs = 0L
        private set
    @Volatile var playStartedNs = 0L
    @Volatile var playStartedFrames = 0L

    @Synchronized
    fun onFrame(renderNs: Long) {
        val now = System.nanoTime()
        frameTimes[head] = now
        head = (head + 1) % frameTimes.size
        count++
        renderedFrames++
        totalRenderNs += renderNs
    }

    /** Frames rendered during the last second. */
    @Synchronized
    fun fps(): Double {
        val now = System.nanoTime()
        val n = minOf(count, frameTimes.size.toLong()).toInt()
        var c = 0
        for (i in 0 until n) if (now - frameTimes[i] <= 1_000_000_000L) c++
        return c.toDouble()
    }

    fun avgFrameMs(): Double = if (renderedFrames == 0L) 0.0 else totalRenderNs / 1e6 / renderedFrames

    @Synchronized
    fun reset() {
        count = 0
        head = 0
        renderedFrames = 0
        totalRenderNs = 0
        playStartedNs = 0
        playStartedFrames = 0
    }
}
