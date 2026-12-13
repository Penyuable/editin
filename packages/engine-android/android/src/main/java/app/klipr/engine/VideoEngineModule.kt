package app.klipr.engine

import androidx.media3.common.util.UnstableApi
import app.klipr.engine.media.MediaTools
import app.klipr.engine.media.UnsupportedMediaException
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

private class EngineException(code: String, message: String, cause: Throwable? = null) : CodedException(code, message, cause)

/**
 * Expo module "VideoEngine" (TUGAS 1.1). Contract: packages/engine-js/src/index.ts.
 * Heavy work runs on Dispatchers.IO / the Media3 threads, never on the JS thread (WARN-09).
 */
@UnstableApi
class VideoEngineModule : Module() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val tools by lazy { MediaTools(appContext.reactContext!!) }

    private fun engine(): Engine {
        engine?.let { return it }
        val ctx = appContext.reactContext ?: throw EngineException("E_GPU", "no context")
        return Engine(ctx, object : EngineEvents {
            override fun emit(name: String, payload: Map<String, Any?>) = sendEvent(name, payload)
        }).also { e ->
            engine = e
            // The preview view may have attached its surface before the engine existed.
            surface?.let { (s, w, h) -> e.attachSurface(s, w, h) }
        }
    }

    private fun io(promise: Promise, code: String, block: suspend () -> Any?) {
        scope.launch {
            try {
                promise.resolve(withContext(Dispatchers.IO) { block() })
            } catch (e: Exception) {
                val c = if (e is UnsupportedMediaException) "E_UNSUPPORTED_FORMAT" else code
                promise.reject(EngineException(c, e.message ?: c, e))
            }
        }
    }

    override fun definition() = ModuleDefinition {
        Name("VideoEngine")
        Events("onProgress", "onError", "onTimeUpdate", "onStateChange")

        AsyncFunction("loadProject") { projectJson: String, resolvedJson: String, promise: Promise ->
            io(promise, "E_PROJECT_INVALID") { engine().loadProject(projectJson, resolvedJson); null }
        }
        AsyncFunction("applyPatches") { patchesJson: String, resolvedJson: String, promise: Promise ->
            io(promise, "E_PROJECT_INVALID") { engine().applyPatches(patchesJson, resolvedJson); null }
        }
        Function("unload") { engine?.unload(); Unit }
        Function("play") { engine().play(); Unit }
        Function("pause") { engine().pause(); Unit }
        Function("seek") { time: Double, exact: Boolean -> engine().seek(time, exact); Unit }
        Function("setPreviewQuality") { q: String -> engine().setPreviewQuality(q); Unit }
        Function("refreshPreview") { engine?.refreshPreview(); Unit }
        Function("flushPreview") { engine?.flushPreview(); Unit }
        Function("setCompareSplit") { clipId: String, x: Double -> engine().setCompareSplit(clipId, x); Unit }

        AsyncFunction("export") { options: Map<String, Any?>, promise: Promise ->
            val req = try {
                ExportRequest(
                    width = (options["width"] as Number).toInt(),
                    height = (options["height"] as Number).toInt(),
                    fps = (options["fps"] as? Number)?.toInt() ?: 30,
                    codec = options["codec"] as? String ?: "h264",
                    bitrate = (options["bitrate"] as? Number)?.toInt() ?: 0,
                    watermark = options["watermark"] as? Boolean ?: true,
                    outputUri = options["outputUri"] as String,
                )
            } catch (e: Exception) {
                promise.reject(EngineException("E_PROJECT_INVALID", "invalid export options", e))
                return@AsyncFunction
            }
            engine().export(req) { result ->
                result.fold(
                    { promise.resolve(it) },
                    {
                        val cancelled = it.message?.contains("cancel") == true
                        promise.reject(EngineException(if (cancelled) "E_EXPORT_CANCELLED" else "E_ENCODER", it.message ?: "export failed", it))
                    },
                )
            }
        }
        Function("cancelExport") { engine().cancelExport(); Unit }

        AsyncFunction("probeMedia") { uri: String, promise: Promise ->
            io(promise, "E_MEDIA_MISSING") {
                val m = tools.probe(uri)
                mapOf("kind" to m.kind, "duration" to m.duration, "width" to m.width, "height" to m.height, "fps" to m.fps,
                    "hasAudio" to m.hasAudio, "rotation" to m.rotation, "codec" to m.codec)
            }
        }
        AsyncFunction("hashFile") { uri: String, promise: Promise -> io(promise, "E_IO") { tools.hash(uri) } }
        AsyncFunction("copyFile") { uri: String, destPath: String, promise: Promise -> io(promise, "E_IO") { tools.copy(uri, destPath); null } }
        AsyncFunction("importFile") { uri: String, dirPath: String, ext: String, promise: Promise ->
            io(promise, "E_IO") {
                val (hash, fileUri) = tools.importInto(uri, dirPath, ext)
                mapOf("hash" to hash, "uri" to fileUri)
            }
        }
        AsyncFunction("createProxy") { uri: String, id: String, promise: Promise ->
            scope.launch {
                try {
                    promise.resolve(tools.createProxy(uri, id) { p -> sendEvent("onProgress", mapOf("kind" to "proxy", "id" to id, "progress" to p.toDouble())) })
                } catch (e: Exception) {
                    promise.reject(EngineException("E_ENCODER", e.message ?: "proxy failed", e))
                }
            }
        }
        AsyncFunction("generateThumbnails") { uri: String, count: Int, height: Int, promise: Promise ->
            io(promise, "E_DECODER") { tools.thumbnails(uri, count, height) }
        }
        AsyncFunction("importLut") { uri: String, destPath: String, promise: Promise ->
            io(promise, "E_LUT_INVALID") {
                val (title, size, path) = tools.importLut(uri, destPath)
                mapOf("title" to title, "size" to size, "path" to path)
            }
        }
        AsyncFunction("writeFileAtomic") { path: String, contents: String, promise: Promise ->
            io(promise, "E_IO") { MediaTools.writeAtomic(File(path.removePrefix("file://")), contents.toByteArray(Charsets.UTF_8)); null }
        }
        Function("getStats") { engine().stats() }
        Function("resetStats") { engine().resetStats(); Unit }
        Function("takeLastCrash") { appContext.reactContext?.let { CrashLog.take(it) } }

        View(VideoEngineView::class) {}

        OnCreate {
            appContext.reactContext?.let { CrashLog.install(it) }
        }

        OnDestroy {
            engine?.release()
            engine = null
            scope.cancel()
        }
    }

    companion object {
        @Volatile var engine: Engine? = null
            private set

        /** Last preview surface reported by VideoEngineView (kept for a late-created engine). */
        @Volatile private var surface: Triple<android.view.Surface, Int, Int>? = null

        fun setSurface(s: android.view.Surface?, width: Int, height: Int) {
            surface = s?.let { Triple(it, width, height) }
            engine?.attachSurface(s, width, height)
        }
    }
}
