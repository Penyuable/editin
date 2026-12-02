package app.klipr.engine

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.Surface
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.MultipleInputVideoGraph
import androidx.media3.transformer.Composition
import androidx.media3.transformer.CompositionPlayer
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EncoderUtil
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import app.klipr.engine.core.Clip
import app.klipr.engine.core.CompositionPlan
import app.klipr.engine.core.EngineProject
import app.klipr.engine.core.JsonPatch
import app.klipr.engine.core.Resolved
import app.klipr.engine.media.CompositionFactory
import app.klipr.engine.render.EngineState
import app.klipr.engine.render.FontResolver
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** Events sent to JS. Payloads are small maps — never frame data (WARN-01). */
interface EngineEvents {
    fun emit(name: String, payload: Map<String, Any?>)
}

data class ExportRequest(val width: Int, val height: Int, val fps: Int, val codec: String, val bitrate: Int, val watermark: Boolean, val outputUri: String)

/**
 * Single engine instance per app process. All player/transformer calls happen on the main looper.
 * Structural edits (clip timing, media, tracks, transitions, canvas) rebuild the Media3
 * composition; parameter edits only swap [EngineState.project], which effects read per frame.
 */
@UnstableApi
class Engine(private val context: Context, private val events: EngineEvents) {
    private val main = Handler(Looper.getMainLooper())
    private val fonts = FontResolver()
    private val factory = CompositionFactory(context, fonts)

    private var raw: JSONObject? = null
    private var resolved = Resolved(emptyMap(), emptyMap())
    private var state: EngineState? = null
    private var structureKey: String? = null
    private var player: CompositionPlayer? = null
    private var surface: Surface? = null
    private var surfaceSize = Size(0, 0)
    private var quality = "auto"
    private var lastPreviewHeight = 0
    private var transformer: Transformer? = null
    private var lastSeekStartNs = 0L
    @Volatile private var lastSeekMs = 0.0
    private var playingSince = 0L

    private val thermalListener = PowerManager.OnThermalStatusChangedListener { if (quality == "auto") rebuild(force = true) }

    init {
        if (Build.VERSION.SDK_INT >= 29) {
            (context.getSystemService(Context.POWER_SERVICE) as PowerManager).addThermalStatusListener(thermalListener)
        }
    }

    // ---------------- project ----------------

    fun loadProject(projectJson: String, resolvedJson: String) {
        val json = JSONObject(projectJson)
        resolved = EngineProject.parseResolved(JSONObject(resolvedJson))
        val project = EngineProject.parse(json, resolved)
        raw = json
        main.post {
            state = EngineState(project).also { s -> prefetchLuts(s, project) }
            structureKey = null
            rebuild(force = true)
        }
    }

    fun applyPatches(patchesJson: String, resolvedJson: String) {
        val json = raw ?: throw IllegalStateException("no project loaded")
        val copy = JSONObject(json.toString())
        JsonPatch.apply(copy, JSONArray(patchesJson))
        resolved = EngineProject.parseResolved(JSONObject(resolvedJson))
        val project = EngineProject.parse(copy, resolved) // validate before committing
        raw = copy
        main.post {
            val s = state ?: return@post
            s.project = project
            prefetchLuts(s, project)
            rebuild(force = false)
        }
    }

    private fun prefetchLuts(s: EngineState, p: EngineProject) {
        Thread {
            for ((id, path) in p.resolved.luts) s.luts.prefetch(id, path)
        }.apply { name = "klipr-lut-prefetch"; priority = Thread.MIN_PRIORITY }.start()
    }

    /** Key of everything that requires a new Media3 composition. */
    private fun structure(p: EngineProject, previewHeight: Int): String = buildString {
        append(p.canvas).append(previewHeight).append(quality)
        for (t in p.tracks) {
            append('|').append(t.id).append(t.muted).append(t.hidden)
            for (c in t.clips) {
                append(';').append(c.id).append(c.start).append(c.duration)
                when (c) {
                    is Clip.Video -> append(c.mediaId).append(c.inS).append(c.outS).append(c.speed).append(c.transitionOut)
                    is Clip.Audio -> append(c.mediaId).append(c.inS).append(c.outS).append(c.speed)
                    is Clip.Text -> Unit
                }
            }
        }
        for (m in p.media.values) append('#').append(m.id).append(m.localUri).append(m.proxyUri)
    }

    private fun previewHeight(p: EngineProject): Int {
        val canvasShort = minOf(p.canvas.width, p.canvas.height)
        val hot = Build.VERSION.SDK_INT >= 29 &&
            (context.getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus >= PowerManager.THERMAL_STATUS_MODERATE
        val short = when (quality) {
            "proxy" -> 720
            "full" -> canvasShort
            else -> if (hot) 720 else minOf(1080, canvasShort)
        }
        return short
    }

    private fun previewSize(p: EngineProject): Size {
        val short = previewHeight(p)
        val c = p.canvas
        val scale = short.toDouble() / minOf(c.width, c.height)
        // Even dimensions for encoders/compositors.
        return Size(((c.width * scale).roundToInt() / 2) * 2, ((c.height * scale).roundToInt() / 2) * 2)
    }

    private val rebuildNow = Runnable { doRebuild() }

    /**
     * Schedules a composition rebuild when the structure changed. Structural edits arrive in
     * bursts during trim/move drags, so they are debounced; forced rebuilds run immediately.
     */
    private fun rebuild(force: Boolean) {
        val s = state ?: return
        val p = s.project
        val key = structure(p, minOf(previewSize(p).width, previewSize(p).height))
        if (!force && key == structureKey) return
        structureKey = key
        main.removeCallbacks(rebuildNow)
        if (force) main.post(rebuildNow) else main.postDelayed(rebuildNow, REBUILD_DEBOUNCE_MS)
    }

    private fun doRebuild() {
        val s = state ?: return
        val p = s.project
        val size = previewSize(p)
        lastPreviewHeight = minOf(size.width, size.height)
        structureKey = structure(p, lastPreviewHeight)
        val composition = try {
            factory.build(p, CompositionPlan.build(p), s, CompositionFactory.Options(size.width, size.height, p.canvas.fps, forExport = false, watermark = false))
        } catch (e: Exception) {
            emitError("E_PROJECT_INVALID", e.message ?: "invalid project", recoverable = true)
            return
        }
        // A CompositionPlayer using MultipleInputVideoGraph cannot take a second composition once
        // the first has ended (Media3 1.11 signals end-of-input twice and crashes), so every
        // structural change gets a fresh player. Releasing also frees decoders/GL (WARN-11).
        val old = player
        val pos = old?.currentPosition ?: 0L
        val wasPlaying = old?.isPlaying == true
        main.removeCallbacks(timeTicker)
        try {
            old?.release()
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "player release failed", e)
        }
        player = null
        try {
            val pl = createPlayer()
            pl.setComposition(composition, pos)
            surface?.let { pl.setVideoSurface(it, surfaceSize) }
            pl.prepare()
            if (wasPlaying) pl.play()
        } catch (e: Exception) {
            // A preview problem must never close the app: report it and keep the editor usable.
            android.util.Log.e("KliprEngine", "preview setup failed", e)
            try {
                player?.release()
            } catch (ignored: Exception) {
            }
            player = null
            emitError("E_DECODER", e.message ?: "preview could not start", recoverable = true)
        }
    }

    private fun createPlayer(): CompositionPlayer {
        // CompositionPlayer defaults to a single-input graph, which ignores every sequence but
        // one; multi-track layering and A/B-roll transitions need the multiple-input graph.
        val pl = CompositionPlayer.Builder(context)
            .setVideoGraphFactory(MultipleInputVideoGraph.Factory(CompositionFactory.frameProcessorFactory()))
            .build()
        pl.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                events.emit("onStateChange", mapOf("state" to if (isPlaying) "playing" else "paused"))
                if (isPlaying) {
                    playingSince = System.nanoTime()
                    state?.stats?.let { it.playStartedNs = playingSince; it.playStartedFrames = it.renderedFrames }
                    main.post(timeTicker)
                } else {
                    main.removeCallbacks(timeTicker)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) events.emit("onStateChange", mapOf("state" to "ended"))
                if (playbackState == Player.STATE_READY && lastSeekStartNs != 0L) {
                    lastSeekMs = (System.nanoTime() - lastSeekStartNs) / 1e6
                    lastSeekStartNs = 0L
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                // Decoder failures differ per chipset (WARN-12): surface them, keep the app alive.
                val code = when (error.errorCode) {
                    in PlaybackException.ERROR_CODE_DECODER_INIT_FAILED..PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED -> "E_DECODER"
                    PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED -> "E_GPU"
                    in PlaybackException.ERROR_CODE_IO_UNSPECIFIED..PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE -> "E_MEDIA_MISSING"
                    else -> "E_DECODER"
                }
                emitError(code, error.message ?: "playback error", recoverable = true)
            }
        })
        player = pl
        return pl
    }

    private val timeTicker = object : Runnable {
        override fun run() {
            val pl = player ?: return
            events.emit("onTimeUpdate", mapOf("time" to pl.currentPosition / 1000.0))
            if (pl.isPlaying) main.postDelayed(this, 50)
        }
    }

    // ---------------- transport ----------------

    fun play() = main.post { player?.play() }

    fun pause() = main.post { player?.pause() }

    fun seek(time: Double, exact: Boolean) = main.post {
        val pl = player ?: return@post
        lastSeekStartNs = System.nanoTime()
        pl.seekTo((time * 1000).roundToLong().coerceAtLeast(0))
        if (!exact) events.emit("onTimeUpdate", mapOf("time" to time))
    }

    fun setPreviewQuality(q: String) = main.post {
        quality = q
        rebuild(force = true)
    }

    fun setCompareSplit(clipId: String, x: Double) = main.post {
        state?.compare = if (x < 0) null else clipId to x.toFloat()
        // Redraw the current frame while paused.
        player?.let { if (!it.isPlaying) it.seekTo(it.currentPosition) }
    }

    /**
     * Called on the main thread by SurfaceHolder callbacks. Runs synchronously there: after
     * surfaceDestroyed() returns the surface is dead, so the player must let go of it before.
     */
    fun attachSurface(s: Surface?, width: Int, height: Int) {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            applySurface(s, width, height)
        } else {
            main.post { applySurface(s, width, height) }
        }
    }

    private fun applySurface(s: Surface?, width: Int, height: Int) {
        val previous = surface
        surface = s
        surfaceSize = Size(width, height)
        val pl = player ?: return
        try {
            // CompositionPlayer only accepts clearing the exact surface it was given; the no-arg
            // clearVideoSurface() crashed the app whenever it went to the background (pickers).
            if (s == null) {
                if (previous != null) pl.clearVideoSurface(previous)
            } else {
                pl.setVideoSurface(s, surfaceSize)
                // A new surface (e.g. back from a picker) starts black; redraw the paused frame.
                if (!pl.isPlaying) pl.seekTo(pl.currentPosition)
            }
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "surface change failed", e)
        }
    }

    // ---------------- export ----------------

    /** Completion callback of the running export; resolved exactly once (also on cancel). */
    private var exportDone: ((Result<Map<String, Any?>>) -> Unit)? = null

    private fun finishExport(result: Result<Map<String, Any?>>) {
        val cb = exportDone ?: return
        exportDone = null
        transformer = null
        ExportService.stop(context)
        events.emit("onStateChange", mapOf("state" to "paused"))
        cb(result)
    }

    fun export(req: ExportRequest, onDone: (Result<Map<String, Any?>>) -> Unit) = main.post {
        val s = state ?: return@post onDone(Result.failure(IllegalStateException("no project loaded")))
        if (transformer != null || exportDone != null) return@post onDone(Result.failure(IllegalStateException("an export is already running")))
        if (s.project.duration <= 0.0) return@post onDone(Result.failure(IllegalStateException("the project is empty")))
        exportDone = onDone
        try {
            player?.pause()
            // Export renders from a snapshot so edits during export cannot change the output.
            val snapshot = EngineState(s.project).also { it.compare = null }
            val wantHevc = req.codec == "hevc"
            val hevcOk = EncoderUtil.getSupportedEncoders(MimeTypes.VIDEO_H265).isNotEmpty()
            startExport(snapshot, req, if (wantHevc && hevcOk) MimeTypes.VIDEO_H265 else MimeTypes.VIDEO_H264, usedFallback = wantHevc && !hevcOk, attempt = 0)
        } catch (e: Exception) {
            // Never let an export problem take down the app: report it to JS instead.
            finishExport(Result.failure(e))
        }
    }

    private fun startExport(snapshot: EngineState, req: ExportRequest, mime: String, usedFallback: Boolean, attempt: Int) {
        val p = snapshot.project
        val composition: Composition = try {
            factory.build(p, CompositionPlan.build(p), snapshot, CompositionFactory.Options(req.width, req.height, req.fps, forExport = true, watermark = req.watermark))
        } catch (e: Exception) {
            return finishExport(Result.failure(e))
        }
        val out = File(req.outputUri.removePrefix("file://"))
        out.parentFile?.mkdirs()
        // Keep the .mp4 extension on the temp file: the muxer output must be an MP4.
        val tmp = File(out.parentFile, ".${out.nameWithoutExtension}.part.mp4")
        tmp.delete()
        val started = System.nanoTime()
        val bitrate = if (req.bitrate > 0) req.bitrate else defaultBitrate(req.width, req.height, req.fps, mime)
        val encoderFactory = DefaultEncoderFactory.Builder(context)
            .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(bitrate).build())
            .setEnableFallback(true) // let Media3 pick a supported size/bitrate on picky encoders (WARN-12)
            .build()
        lateinit var poll: Runnable
        val t = Transformer.Builder(context)
            .setVideoMimeType(mime)
            .setAudioMimeType(MimeTypes.AUDIO_AAC)
            .setEncoderFactory(encoderFactory)
            .setVideoFrameProcessorFactory(CompositionFactory.frameProcessorFactory())
            .addListener(object : Transformer.Listener {
                override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                    main.removeCallbacks(poll)
                    out.delete()
                    if (!tmp.renameTo(out)) return finishExport(Result.failure(IllegalStateException("cannot finalize export")))
                    finishExport(Result.success(mapOf(
                        "uri" to android.net.Uri.fromFile(out).toString(),
                        "durationMs" to ((System.nanoTime() - started) / 1e6).roundToLong(),
                        "codec" to if (mime == MimeTypes.VIDEO_H265) "hevc" else "h264",
                        "usedFallback" to usedFallback,
                    )))
                }

                override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                    main.removeCallbacks(poll)
                    tmp.delete()
                    // Encoder quirks (MediaTek/Exynos): retry once with H.264 before failing (WARN-12).
                    val encoderFailure = exportException.errorCode in ExportException.ERROR_CODE_ENCODER_INIT_FAILED..ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED
                    if (encoderFailure && attempt == 0 && exportDone != null) {
                        transformer = null
                        main.post {
                            try {
                                startExport(snapshot, req, MimeTypes.VIDEO_H264, usedFallback = true, attempt = 1)
                            } catch (e: Exception) {
                                finishExport(Result.failure(e))
                            }
                        }
                        return
                    }
                    finishExport(Result.failure(exportException))
                }
            })
            .build()
        transformer = t
        val holder = ProgressHolder()
        poll = Runnable {
            if (transformer !== t) return@Runnable
            if (t.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) {
                val progress = holder.progress / 100.0
                events.emit("onProgress", mapOf("kind" to "export", "id" to out.name, "progress" to progress))
                ExportService.update(context, holder.progress)
            }
            main.postDelayed(poll, 250)
        }
        ExportService.start(context)
        events.emit("onStateChange", mapOf("state" to "exporting"))
        try {
            t.start(composition, tmp.absolutePath)
        } catch (e: Exception) {
            return finishExport(Result.failure(e))
        }
        main.postDelayed(poll, 250)
    }

    fun cancelExport() = main.post {
        val t = transformer ?: return@post
        try {
            t.cancel()
        } catch (e: Exception) {
            android.util.Log.w("KliprExport", "cancel failed", e)
        }
        // Resolve the pending JS promise so the export screen does not hang.
        finishExport(Result.failure(IllegalStateException("export cancelled")))
    }

    private fun defaultBitrate(w: Int, h: Int, fps: Int, mime: String): Int {
        val bpp = if (mime == MimeTypes.VIDEO_H265) 0.06 else 0.1
        return (w.toLong() * h * fps * bpp).toInt().coerceIn(2_000_000, 60_000_000)
    }

    // ---------------- stats ----------------

    fun stats(): Map<String, Any?> {
        val s = state?.stats
        val expected = if (s != null && player?.isPlaying == true && s.playStartedNs > 0) {
            ((System.nanoTime() - s.playStartedNs) / 1e9 * (state?.project?.canvas?.fps ?: 30)).toLong()
        } else 0L
        val rendered = if (s != null) s.renderedFrames - s.playStartedFrames else 0L
        val thermal = if (Build.VERSION.SDK_INT >= 29) {
            when ((context.getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus) {
                PowerManager.THERMAL_STATUS_NONE, PowerManager.THERMAL_STATUS_LIGHT -> "nominal"
                PowerManager.THERMAL_STATUS_MODERATE -> "fair"
                PowerManager.THERMAL_STATUS_SEVERE -> "serious"
                else -> "critical"
            }
        } else "nominal"
        return mapOf(
            "fps" to (s?.fps() ?: 0.0),
            "droppedFrames" to maxOf(0L, expected - rendered),
            "renderedFrames" to (s?.renderedFrames ?: 0L),
            "memoryMb" to Debug.getPss() / 1024.0,
            "frameTimeMs" to (s?.avgFrameMs() ?: 0.0),
            "lastSeekMs" to lastSeekMs,
            "thermal" to thermal,
            "previewHeight" to lastPreviewHeight,
            "device" to "${Build.MANUFACTURER} ${Build.MODEL} (${socModel()})",
        )
    }

    fun resetStats() {
        state?.stats?.reset()
    }

    private fun emitError(code: String, message: String, recoverable: Boolean) {
        events.emit("onError", mapOf("code" to code, "message" to message, "recoverable" to recoverable))
    }

    /** Release player, transformer and listeners (WARN-11). */
    fun release() = main.post {
        main.removeCallbacks(timeTicker)
        main.removeCallbacks(rebuildNow)
        try {
            transformer?.cancel()
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "transformer cancel failed", e)
        }
        transformer = null
        try {
            player?.release()
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "player release failed", e)
        }
        player = null
        if (Build.VERSION.SDK_INT >= 29) {
            (context.getSystemService(Context.POWER_SERVICE) as PowerManager).removeThermalStatusListener(thermalListener)
        }
    }
}

private const val REBUILD_DEBOUNCE_MS = 200L

private fun socModel(): String = if (Build.VERSION.SDK_INT >= 31) Build.SOC_MODEL else Build.HARDWARE

/** Keeps the process in the foreground during export and shows progress (F-13). */
object ExportService {
    @Volatile private var running = false

    fun start(context: Context) {
        try {
            val i = Intent(context, ExportForegroundService::class.java)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i) else context.startService(i)
            running = true
        } catch (e: Exception) {
            // e.g. ForegroundServiceStartNotAllowedException: export continues without notification.
            android.util.Log.w("KliprExport", "cannot start export service", e)
        }
    }

    fun update(context: Context, percent: Int) {
        if (!running) return
        try {
            ExportForegroundService.updateProgress(context, percent)
        } catch (e: Exception) {
            android.util.Log.w("KliprExport", "progress notification failed", e)
        }
    }

    /**
     * Stops via an intent the service handles AFTER its startForeground() call, instead of
     * stopService(), which crashes the app when it races ahead of startForeground().
     */
    fun stop(context: Context) {
        if (!running) return
        running = false
        try {
            context.startService(Intent(context, ExportForegroundService::class.java).setAction(ExportForegroundService.ACTION_STOP))
        } catch (e: Exception) {
            try {
                context.stopService(Intent(context, ExportForegroundService::class.java))
            } catch (ignored: Exception) {
            }
        }
    }
}
