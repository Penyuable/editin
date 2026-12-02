package app.klipr.engine.media

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import app.klipr.engine.core.CubeLut
import kotlinx.coroutines.suspendCancellableCoroutine
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class MediaInfo(
    val kind: String, val duration: Double, val width: Int, val height: Int, val fps: Double,
    val hasAudio: Boolean, val rotation: Int, val codec: String,
)

/** File/media helpers. Every function here must be called off the UI/JS thread (WARN-09). */
@UnstableApi
class MediaTools(private val context: Context) {
    private fun open(uri: String): InputStream {
        val u = Uri.parse(uri)
        return if (u.scheme == null || u.scheme == "file") File(u.path ?: uri).inputStream()
        else context.contentResolver.openInputStream(u) ?: throw IllegalArgumentException("cannot open media")
    }

    fun hash(uri: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        open(uri).use { s ->
            val buf = ByteArray(1 shl 16)
            while (true) {
                val n = s.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return "sha256:" + md.digest().joinToString("") { "%02x".format(it) }
    }

    /** Stream-copy a file:// or content:// source into a local file (temp + fsync + rename). */
    fun copy(uri: String, destPath: String) {
        val target = File(Uri.parse(destPath).path ?: destPath.removePrefix("file://"))
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, ".${target.name}.tmp")
        open(uri).use { input ->
            FileOutputStream(tmp).use { out ->
                input.copyTo(out, 1 shl 16)
                out.flush()
                out.fd.sync()
            }
        }
        if (!tmp.renameTo(target)) {
            tmp.delete()
            throw java.io.IOException("cannot move imported file into place")
        }
    }

    fun probe(uri: String): MediaInfo {
        val type = context.contentResolver.getType(Uri.parse(uri)) ?: guessMime(uri)
        if (type.startsWith("image/")) {
            val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            open(uri).use { android.graphics.BitmapFactory.decodeStream(it, null, opts) }
            return MediaInfo("image", 0.0, opts.outWidth, opts.outHeight, 0.0, false, 0, opts.outMimeType ?: type)
        }
        val ex = MediaExtractor()
        try {
            ex.setDataSource(context, Uri.parse(uri), null)
            var video: MediaFormat? = null
            var audio: MediaFormat? = null
            for (i in 0 until ex.trackCount) {
                val f = ex.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
                if (mime.startsWith("video/") && video == null) video = f
                if (mime.startsWith("audio/") && audio == null) audio = f
            }
            val f = video ?: audio ?: throw IllegalArgumentException("no audio or video track")
            val durUs = if (f.containsKey(MediaFormat.KEY_DURATION)) f.getLong(MediaFormat.KEY_DURATION) else 0L
            if (video == null) return MediaInfo("audio", durUs / 1e6, 0, 0, 0.0, true, 0, f.getString(MediaFormat.KEY_MIME) ?: "")
            val rot = if (video.containsKey(MediaFormat.KEY_ROTATION)) video.getInteger(MediaFormat.KEY_ROTATION) else 0
            var w = video.getInteger(MediaFormat.KEY_WIDTH)
            var h = video.getInteger(MediaFormat.KEY_HEIGHT)
            if (rot == 90 || rot == 270) w = h.also { h = w }
            val fps = if (video.containsKey(MediaFormat.KEY_FRAME_RATE)) video.getInteger(MediaFormat.KEY_FRAME_RATE).toDouble() else 30.0
            return MediaInfo("video", durUs / 1e6, w, h, fps, audio != null, rot, video.getString(MediaFormat.KEY_MIME) ?: "")
        } finally {
            ex.release() // WARN-11
        }
    }

    private fun guessMime(uri: String): String {
        val ext = uri.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "jpg", "jpeg", "png", "webp", "heic", "heif" -> "image/$ext"
            "mp3", "m4a", "aac", "wav", "ogg" -> "audio/$ext"
            else -> "video/$ext"
        }
    }

    fun thumbnails(uri: String, count: Int, height: Int): List<String> {
        val r = MediaMetadataRetriever()
        try {
            r.setDataSource(context, Uri.parse(uri))
            val durUs = (r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L) * 1000
            val dir = File(context.cacheDir, "thumbs").apply { mkdirs() }
            val key = Integer.toHexString(uri.hashCode())
            return (0 until count).map { i ->
                val t = if (count <= 1) 0L else durUs * i / (count - 1).coerceAtLeast(1)
                val out = File(dir, "${key}_${height}_$i.jpg")
                if (!out.exists()) {
                    val frame = r.getFrameAtTime(t.coerceAtMost(maxOf(0L, durUs - 1000)), MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                        ?: throw IllegalStateException("no frame")
                    val w = (frame.width * height.toDouble() / frame.height).toInt().coerceAtLeast(1)
                    val scaled = Bitmap.createScaledBitmap(frame, w, height, true)
                    FileOutputStream(out).use { scaled.compress(Bitmap.CompressFormat.JPEG, 80, it) }
                    if (scaled !== frame) scaled.recycle()
                    frame.recycle()
                }
                Uri.fromFile(out).toString()
            }
        } finally {
            r.release()
        }
    }

    /**
     * 720p proxy for sources taller than 1080p (WARN-10), encoded with the hardware encoder.
     * Must be started on a thread with a Looper (main); progress is polled.
     */
    suspend fun createProxy(uri: String, id: String, onProgress: (Float) -> Unit): String {
        val dir = File(context.filesDir, "proxies").apply { mkdirs() }
        val out = File(dir, "$id.mp4")
        if (out.exists() && out.length() > 0) return Uri.fromFile(out).toString()
        val tmp = File(dir, "$id.tmp.mp4")
        val main = Handler(Looper.getMainLooper())
        return suspendCancellableCoroutine { cont ->
            lateinit var poll: Runnable
            val transformer = Transformer.Builder(context)
                .setVideoMimeType(MimeTypes.VIDEO_H264)
                .addListener(object : Transformer.Listener {
                    override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                        main.removeCallbacks(poll)
                        if (tmp.renameTo(out)) cont.resume(Uri.fromFile(out).toString())
                        else cont.resumeWithException(IllegalStateException("cannot finalize proxy"))
                    }

                    override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                        main.removeCallbacks(poll)
                        tmp.delete()
                        cont.resumeWithException(exportException)
                    }
                })
                .build()
            val item = EditedMediaItem.Builder(MediaItem.fromUri(uri))
                .setEffects(Effects(emptyList(), listOf(Presentation.createForHeight(720))))
                .build()
            val holder = ProgressHolder()
            poll = Runnable {
                if (transformer.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) onProgress(holder.progress / 100f)
                main.postDelayed(poll, 300)
            }
            main.post {
                transformer.start(item, tmp.absolutePath)
                main.postDelayed(poll, 300)
            }
            cont.invokeOnCancellation { main.post { transformer.cancel(); main.removeCallbacks(poll); tmp.delete() } }
        }
    }

    fun importLut(uri: String, destPath: String): Triple<String, Int, String> {
        val text = open(uri).use { it.readBytes() }
        if (text.size > 64 * 1024 * 1024) throw CubeLut.ParseException("LUT file too large")
        val lut = CubeLut.parse(text.inputStream().reader())
        val dest = File(destPath.removePrefix("file://"))
        writeAtomic(dest, text)
        return Triple(lut.title, lut.size, Uri.fromFile(dest).toString())
    }

    companion object {
        /** Write to a temp file, fsync, then rename over the target (WARN-07). */
        fun writeAtomic(target: File, bytes: ByteArray) {
            target.parentFile?.mkdirs()
            val tmp = File(target.parentFile, ".${target.name}.tmp")
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.flush()
                fos.fd.sync()
            }
            if (!tmp.renameTo(target)) {
                tmp.delete()
                throw java.io.IOException("atomic rename failed")
            }
        }
    }
}
