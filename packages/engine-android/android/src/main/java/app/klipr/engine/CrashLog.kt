package app.klipr.engine

import android.content.Context
import android.os.Build
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/**
 * Keeps the last crash on the device so the user can see and copy it on the next launch; it is
 * never uploaded. File and content paths are redacted (WARN-16). The previous handler (system or
 * Sentry) still runs afterwards, so crash reporting behaves as before.
 */
object CrashLog {
    private const val FILE_NAME = "klipr_last_crash.txt"
    private const val MAX_CHARS = 12_000
    private val PATHS = Regex("""(file://|content://|/storage/|/sdcard/|/data/user/|/data/data/)\S*""")

    @Volatile private var installed = false

    fun install(context: Context) {
        if (installed) return
        installed = true
        val app = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                File(app.filesDir, FILE_NAME).writeText(report(app, thread, error))
            } catch (ignored: Throwable) {
                // Never let crash logging hide the original crash.
            }
            previous?.uncaughtException(thread, error)
        }
    }

    /** Returns the stored report once and deletes it. */
    fun take(context: Context): String? {
        val f = File(context.applicationContext.filesDir, FILE_NAME)
        if (!f.exists()) return null
        return try {
            f.readText()
        } catch (e: Exception) {
            null
        } finally {
            f.delete()
        }
    }

    private fun report(context: Context, thread: Thread, error: Throwable): String {
        val trace = StringWriter().also { error.printStackTrace(PrintWriter(it)) }.toString()
        val version = try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName
        } catch (e: Exception) {
            "?"
        }
        return buildString {
            append("Klipr ").append(version)
            append(" | Android ").append(Build.VERSION.RELEASE).append(" (API ").append(Build.VERSION.SDK_INT).append(')')
            append(" | ").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append('\n')
            append("thread: ").append(thread.name).append('\n')
            append(PATHS.replace(trace, "<path>"))
        }.take(MAX_CHARS)
    }
}
