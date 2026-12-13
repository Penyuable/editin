package app.klipr.engine

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.Surface
import androidx.media3.common.AudioAttributes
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

    /** Guards [raw]/[resolved]: loads and patches arrive on IO threads and must apply in order. */
    private val docLock = Any()

    fun loadProject(projectJson: String, resolvedJson: String) {
        val json = JSONObject(projectJson)
        val project = synchronized(docLock) {
            resolved = EngineProject.parseResolved(JSONObject(resolvedJson))
            EngineProject.parse(json, resolved).also { raw = json }
        }
        main.post {
            state = EngineState(project).also { s -> prefetchLuts(s, project) }
            structureKey = null
            // A newly opened project starts at the top, paused — never at the previous
            // project's position (which showed a black frame past its end).
            doRebuild(0L, false)
        }
    }

    fun applyPatches(patchesJson: String, resolvedJson: String) {
        val project = synchronized(docLock) {
            val json = raw ?: throw IllegalStateException("no project loaded")
            val copy = JSONObject(json.toString())
            JsonPatch.apply(copy, JSONArray(patchesJson))
            resolved = EngineProject.parseResolved(JSONObject(resolvedJson))
            EngineProject.parse(copy, resolved).also { raw = copy } // validate before committing
        }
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
     * Set once the player reached STATE_ENDED. Media3 1.11's MultipleInputVideoGraph keeps the
     * compositor inputs marked as ended, so seeking or playing that player again queues frames
     * into ended inputs and fails with ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED (E_GPU). Such a
     * player is replaced by a fresh one instead of being reused.
     */
    private var playerEnded = false

    /** Set when the player reported an error (it is then IDLE and must be replaced). */
    private var playerFailed = false

    /** Last known preview position, used when a player has to be recreated. */
    private var lastPositionMs = 0L

    /** Times of automatic player recoveries; bounded so a persistent error is reported. */
    private val recoveries = ArrayDeque<Long>()

    private fun projectEndMs(): Long = ((state?.project?.duration ?: 0.0) * 1000).roundToLong()

    /**
     * The furthest position the preview may be put at: the last frame. A player positioned on
     * the project end has its compositor inputs ended, and the next frame fails with E_GPU.
     */
    private fun lastFrameMs(): Long {
        val endMs = projectEndMs()
        val fps = maxOf(1, state?.project?.canvas?.fps ?: 30)
        return maxOf(0L, endMs - 1000L / fps)
    }

    /** A player that can still be seeked/played, or null when it must be recreated. */
    private fun usablePlayer(): CompositionPlayer? = player?.takeIf { !playerEnded && !playerFailed }

    /**
     * Schedules a composition rebuild when the structure changed. Structural edits arrive in
     * bursts during trim/move drags, so they are debounced; forced rebuilds run immediately.
     */
    private fun rebuild(force: Boolean) {
        val s = state ?: return
        val p = s.project
        val key = structure(p, minOf(previewSize(p).width, previewSize(p).height))
        if (!force && key == structureKey) {
            redrawPaused()
            return
        }
        structureKey = key
        main.removeCallbacks(rebuildNow)
        if (force) main.post(rebuildNow) else main.postDelayed(rebuildNow, REBUILD_DEBOUNCE_MS)
    }

    /**
     * Replaces the preview player with a fresh one for the current project.
     * @param startMs position to start at (default: where the old player was)
     * @param playAfter whether to start playing (default: whether the old player was playing)
     */
    private fun doRebuild(startMs: Long? = null, playAfter: Boolean? = null) {
        main.removeCallbacks(rebuildNow)
        // The export borrowed the codecs; finishExport() rebuilds the preview afterwards.
        if (exportDone != null) return
        val s = state ?: return
        val p = s.project
        val size = previewSize(p)
        lastPreviewHeight = minOf(size.width, size.height)
        structureKey = structure(p, lastPreviewHeight)
        val composition = try {
            factory.build(p, CompositionPlan.build(p), s, CompositionFactory.Options(size.width, size.height, p.canvas.fps, forExport = false, watermark = false))
        } catch (e: Exception) {
            // Log the real cause: an exception without a message used to reach the UI as the
            // unhelpful "invalid project", which made device reports impossible to diagnose.
            android.util.Log.e("KliprEngine", "preview composition failed", e)
            emitError("E_PROJECT_INVALID", e.message ?: e.javaClass.simpleName, recoverable = true)
            return
        }
        // A CompositionPlayer using MultipleInputVideoGraph cannot take a second composition once
        // the first has ended (Media3 1.11 signals end-of-input twice and crashes), so every
        // structural change gets a fresh player. Releasing also frees decoders/GL (WARN-11).
        val old = player
        val endMs = projectEndMs()
        var pos = startMs ?: old?.currentPosition ?: lastPositionMs
        // Starting at (or past) the end shows nothing and leaves an already-ended player.
        if (endMs > 0 && pos >= endMs) pos = lastFrameMs()
        val wasPlaying = playAfter ?: (old?.playWhenReady == true)
        main.removeCallbacks(timeTicker)
        main.removeCallbacks(flushSeek)
        pendingSeekMs = -1L
        releasePlayer()
        playerEnded = false
        playerFailed = false
        lastPositionMs = pos
        try {
            val pl = createPlayer()
            pl.setComposition(composition, pos)
            surface?.let { pl.setVideoSurface(it, surfaceSize) }
            pl.prepare()
            if (wasPlaying) {
                pl.play()
            } else {
                // A successful rebuild clears a previous preview error in the UI.
                events.emit("onStateChange", mapOf("state" to "paused"))
            }
        } catch (e: Exception) {
            // A preview problem must never close the app: report it and keep the editor usable.
            android.util.Log.e("KliprEngine", "preview setup failed", e)
            releasePlayer()
            emitError("E_DECODER", e.message ?: "preview could not start", recoverable = true)
        }
    }

    /**
     * Detaches the current player, then releases it. Detaching first means callbacks that Media3
     * delivers during release (e.g. ERROR_CODE_TIMEOUT when a decoder is slow to stop) come from
     * a player that is no longer current and are ignored.
     */
    private fun releasePlayer() {
        val old = player ?: return
        player = null
        try {
            old.release()
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "player release failed", e)
        }
    }

    private fun createPlayer(): CompositionPlayer {
        // CompositionPlayer defaults to a single-input graph, which ignores every sequence but
        // one; multi-track layering and A/B-roll transitions need the multiple-input graph.
        val pl = CompositionPlayer.Builder(context)
            .setAudioAttributes(AudioAttributes.DEFAULT, true)
            .setVideoGraphFactory(MultipleInputVideoGraph.Factory(CompositionFactory.frameProcessorFactory()))
            .build()
        pl.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (player !== pl) return
                events.emit("onStateChange", mapOf("state" to if (isPlaying) "playing" else "paused"))
                if (isPlaying) {
                    playingSince = System.nanoTime()
                    state?.stats?.let { it.playStartedNs = playingSince; it.playStartedFrames = it.renderedFrames }
                    main.post(timeTicker)
                } else {
                    main.removeCallbacks(timeTicker)
                    // Exact resting position, so the UI's extrapolated playhead settles on it.
                    if (player === pl) emitTime(pl.currentPosition)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (player !== pl) return
                if (playbackState == Player.STATE_ENDED) {
                    playerEnded = true
                    lastPositionMs = pl.currentPosition
                    events.emit("onStateChange", mapOf("state" to "ended"))
                }
                if (playbackState == Player.STATE_READY && lastSeekStartNs != 0L) {
                    lastSeekMs = (System.nanoTime() - lastSeekStartNs) / 1e6
                    lastSeekStartNs = 0L
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (player !== pl) return
                playerFailed = true
                lastPositionMs = pl.currentPosition
                // Decoder failures differ per chipset (WARN-12): surface them, keep the app alive.
                val code = when (error.errorCode) {
                    in PlaybackException.ERROR_CODE_DECODER_INIT_FAILED..PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED -> "E_DECODER"
                    PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED -> "E_GPU"
                    in PlaybackException.ERROR_CODE_IO_UNSPECIFIED..PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE -> "E_MEDIA_MISSING"
                    else -> "E_DECODER"
                }
                android.util.Log.w("KliprEngine", "preview error $code (${error.errorCodeName})", error)
                // Transient failures (codec reclaimed in the background, a decoder briefly held by
                // another app) recover with a fresh player. A failure that repeats is reported.
                val now = android.os.SystemClock.elapsedRealtime()
                while (recoveries.isNotEmpty() && now - recoveries.first() > RECOVERY_WINDOW_MS) recoveries.removeFirst()
                if (code != "E_MEDIA_MISSING" && recoveries.size < MAX_RECOVERIES) {
                    recoveries.addLast(now)
                    main.post { if (player === pl) doRebuild(lastPositionMs, false) }
                    return
                }
                emitError(code, error.message ?: "playback error", recoverable = true)
            }
        })
        player = pl
        return pl
    }

    private fun emitTime(positionMs: Long) {
        val endMs = projectEndMs()
        val ms = if (endMs > 0) positionMs.coerceAtMost(endMs) else positionMs
        lastPositionMs = ms
        events.emit("onTimeUpdate", mapOf("time" to ms / 1000.0))
    }

    /**
     * While playing, the UI extrapolates the playhead per frame; these updates re-anchor it.
     *
     * The ticker also ends playback at the project end. Media3 1.11's CompositionPlayer with
     * MultipleInputVideoGraph only reports STATE_ENDED once every internal sequence player has
     * ended, which does not reliably happen (its position then runs past the project end and the
     * preview looks frozen). So playback is paused at the end here and the player is treated as
     * ended: the next play()/seek gets a fresh player, like after a real STATE_ENDED.
     */
    private val timeTicker = object : Runnable {
        override fun run() {
            val pl = player ?: return
            val endMs = projectEndMs()
            val pos = pl.currentPosition
            if (pl.isPlaying && endMs > 0 && pos >= endMs - END_EPSILON_MS) {
                pl.pause()
                playerEnded = true
                emitTime(endMs)
                events.emit("onStateChange", mapOf("state" to "ended"))
                return
            }
            emitTime(pos)
            if (!pl.isPlaying) return
            // Wake up right at the end instead of up to one interval after it.
            val remaining = endMs - pos
            main.postDelayed(this, if (endMs > 0 && remaining in 1 until TIME_UPDATE_MS) remaining else TIME_UPDATE_MS)
        }
    }

    // ---------------- transport ----------------

    fun play() = main.post {
        if (state == null) return@post
        val endMs = projectEndMs()
        val pl = usablePlayer()
        if (pl == null) {
            // Ended or failed player: start a fresh one (from the top when it sat at the end).
            val from = player?.currentPosition ?: lastPositionMs
            doRebuild(if (endMs > 0 && from >= endMs - END_EPSILON_MS) 0L else from, true)
            return@post
        }
        if (endMs > 0 && pl.currentPosition >= endMs - END_EPSILON_MS) pl.seekTo(0)
        pl.play()
    }

    fun pause() = main.post { player?.pause() }

    // Scrubbing sends a seek per touch move; each one flushes the decoders, so non-exact seeks
    // are throttled to one per SCRUB_SEEK_INTERVAL_MS (the latest target always wins).
    private var lastSeekIssuedNs = 0L
    private var pendingSeekMs = -1L
    private val flushSeek = Runnable {
        val ms = pendingSeekMs
        pendingSeekMs = -1L
        if (ms >= 0) issueSeek(ms)
    }

    private fun issueSeek(ms: Long) {
        lastPositionMs = ms
        val pl = usablePlayer()
        if (pl == null) {
            // Seeking an ended/failed player breaks the video graph: replace it at the target.
            if (state != null) doRebuild(ms, false)
            return
        }
        lastSeekStartNs = System.nanoTime()
        lastSeekIssuedNs = lastSeekStartNs
        pl.seekTo(ms)
    }

    fun seek(time: Double, exact: Boolean) = main.post {
        var ms = (time * 1000).roundToLong().coerceAtLeast(0)
        if (projectEndMs() > 0) ms = ms.coerceAtMost(lastFrameMs())
        lastPositionMs = ms
        if (exact) {
            main.removeCallbacks(flushSeek)
            pendingSeekMs = -1L
            issueSeek(ms)
            return@post
        }
        val sinceMs = (System.nanoTime() - lastSeekIssuedNs) / 1_000_000
        if (pendingSeekMs < 0 && sinceMs >= SCRUB_SEEK_INTERVAL_MS) {
            issueSeek(ms)
        } else {
            val first = pendingSeekMs < 0
            pendingSeekMs = ms
            if (first) main.postDelayed(flushSeek, maxOf(0L, SCRUB_SEEK_INTERVAL_MS - sinceMs))
        }
    }

    /**
     * MultipleInputVideoGraph does not support redraw, and a same-position seek may reuse the
     * already processed frame. Recreate the paused preview to apply live effect changes.
     * Debouncing keeps slider drags from repeatedly allocating decoders and GL resources.
     */
    private fun redrawPaused() {
        val pl = player ?: return
        if (pl.playWhenReady) return // includes buffering while playback is requested
        main.removeCallbacks(rebuildNow)
        main.postDelayed(rebuildNow, REBUILD_DEBOUNCE_MS)
    }

    fun setPreviewQuality(q: String) = main.post {
        quality = q
        rebuild(force = true)
    }

    /** User-requested retry after a reported preview error: a fresh player at the last position. */
    fun refreshPreview() = main.post {
        recoveries.clear()
        if (state != null) doRebuild(lastPositionMs, false)
    }

    /**
     * Apply pending visual edits (grade, effects, transform, text) to the paused preview now
     * instead of waiting for the rebuild debounce. Used while a slider or a preview gesture is
     * being dragged so the result is visible before the finger stops. Playback is not interrupted.
     */
    fun flushPreview() = main.post {
        val pl = player ?: return@post
        if (pl.playWhenReady || state == null) return@post
        rebuild(force = true)
    }

    fun setCompareSplit(clipId: String, x: Double) = main.post {
        state?.compare = if (x < 0) null else clipId to x.toFloat()
        redrawPaused()
    }

    /**
     * Leaves the editor: releases the preview player (decoders, GL) so other screens and apps get
     * the hardware codecs back. loadProject() builds a new one.
     */
    fun unload() = main.post {
        main.removeCallbacks(rebuildNow)
        main.removeCallbacks(timeTicker)
        main.removeCallbacks(flushSeek)
        pendingSeekMs = -1L
        if (exportDone != null) return@post // an export still renders from its own snapshot
        releasePlayer()
        playerEnded = false
        playerFailed = false
        state = null
        synchronized(docLock) { raw = null }
        structureKey = null
        lastPositionMs = 0L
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
        if (s == null) {
            val pl = player ?: return
            try {
                // CompositionPlayer only accepts clearing the exact surface it was given; the
                // no-arg clearVideoSurface() crashed the app whenever it went to the background.
                if (previous != null) pl.clearVideoSurface(previous)
            } catch (e: Exception) {
                android.util.Log.w("KliprEngine", "surface change failed", e)
            }
            suspendPreview()
            return
        }
        val pl = player
        if (pl == null) {
            // Back from the background (or a picker): build the preview released on surface loss.
            if (state != null && exportDone == null) doRebuild(lastPositionMs, false)
            return
        }
        try {
            pl.setVideoSurface(s, surfaceSize)
            // Same player, new or resized surface: redraw the paused frame.
            redrawPaused()
        } catch (e: Exception) {
            android.util.Log.w("KliprEngine", "surface change failed", e)
        }
    }

    /**
     * The preview surface is gone (home, another app, a picker, screen off): stop playback at once
     * and release the player. A player that kept running without a surface did not recover when
     * the surface came back (black preview, stuck buffering), and releasing gives the hardware
     * decoders and GL memory back while the app is in the background, which also makes the app a
     * less likely low-memory kill. applySurface() builds a fresh player when the surface returns.
     */
    private fun suspendPreview() {
        val pl = player ?: return
        val wasPlaying = pl.isPlaying
        val pos = pl.currentPosition
        main.removeCallbacks(rebuildNow)
        main.removeCallbacks(timeTicker)
        main.removeCallbacks(flushSeek)
        pendingSeekMs = -1L
        releasePlayer()
        playerEnded = false
        playerFailed = false
        if (wasPlaying) events.emit("onStateChange", mapOf("state" to "paused"))
        emitTime(pos)
    }

    // ---------------- export ----------------

    /** Completion callback of the running export; resolved exactly once (also on cancel). */
    private var exportDone: ((Result<Map<String, Any?>>) -> Unit)? = null

    /** Preview position to restore once the export (which borrowed the codecs) is done. */
    private var exportResumeMs = 0L

    /** Partial output of the running export; deleted when the export is cancelled. */
    private var exportTmp: File? = null

    private fun finishExport(result: Result<Map<String, Any?>>) {
        val cb = exportDone ?: return
        exportDone = null
        transformer = null
        exportTmp = null
        ExportService.stop(context)
        events.emit("onStateChange", mapOf("state" to "paused"))
        cb(result)
        lastPositionMs = exportResumeMs
        // Rebuild the preview now only if it is visible; otherwise applySurface() does it later.
        if (state != null && player == null && surface != null) doRebuild(exportResumeMs, false)
    }

    /**
     * Export needs decoders for every input plus an encoder. Many devices (notably mid-range
     * Exynos/MediaTek) only have a few hardware codec instances, so the paused preview player
     * gives its decoders back for the duration of the export.
     */
    private fun releasePreviewForExport() {
        exportResumeMs = player?.currentPosition ?: lastPositionMs
        main.removeCallbacks(rebuildNow)
        main.removeCallbacks(timeTicker)
        main.removeCallbacks(flushSeek)
        pendingSeekMs = -1L
        releasePlayer()
        playerEnded = false
        playerFailed = false
    }

    fun export(req: ExportRequest, onDone: (Result<Map<String, Any?>>) -> Unit) = main.post {
        val s = state ?: return@post onDone(Result.failure(IllegalStateException("no project loaded")))
        if (transformer != null || exportDone != null) return@post onDone(Result.failure(IllegalStateException("an export is already running")))
        if (s.project.duration <= 0.0) return@post onDone(Result.failure(IllegalStateException("the project is empty")))
        exportDone = onDone
        try {
            releasePreviewForExport()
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
        exportTmp = tmp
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
        // The muxer has stopped; the partial file is useless and only takes storage.
        exportTmp?.let { if (it.exists() && !it.delete()) android.util.Log.w("KliprExport", "partial export not deleted") }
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
        releasePlayer()
        if (Build.VERSION.SDK_INT >= 29) {
            (context.getSystemService(Context.POWER_SERVICE) as PowerManager).removeThermalStatusListener(thermalListener)
        }
    }
}

private const val REBUILD_DEBOUNCE_MS = 200L

/** Positions this close to the end count as "at the end" (play restarts from the top). */
private const val END_EPSILON_MS = 40L

/** Minimum spacing of scrub (non-exact) seeks; the final exact seek is never delayed. */
private const val SCRUB_SEEK_INTERVAL_MS = 66L

/** Playback position updates to JS; the UI interpolates between them on its own thread. */
private const val TIME_UPDATE_MS = 100L

/** At most MAX_RECOVERIES automatic player rebuilds per RECOVERY_WINDOW_MS before reporting. */
private const val MAX_RECOVERIES = 2
private const val RECOVERY_WINDOW_MS = 15_000L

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
