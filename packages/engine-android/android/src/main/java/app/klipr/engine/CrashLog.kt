package app.klipr.engine

import android.app.ActivityManager
import android.app.ApplicationExitInfo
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
    private const val PREFS = "klipr_crashlog"
    private const val KEY_LAST_EXIT = "last_exit_ts"
    private const val FIRST_RUN_LOOKBACK_MS = 3L * 24 * 60 * 60 * 1000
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

    /**
     * Returns the report of the last abnormal end once: a Java crash caught by [install], and/or
     * what Android recorded for the previous process (native crash, ANR, low-memory kill), which
     * the Java handler cannot see.
     */
    fun take(context: Context): String? {
        val app = context.applicationContext
        val f = File(app.filesDir, FILE_NAME)
        val javaReport = if (!f.exists()) null else try {
            f.readText()
        } catch (e: Exception) {
            null
        } finally {
            f.delete()
        }
        val exit = if (Build.VERSION.SDK_INT < 30) null else try {
            lastAbnormalExit(app, skipJavaCrash = javaReport != null)
        } catch (e: Exception) {
            null
        }
        return listOfNotNull(javaReport, exit).joinToString("\n\n").ifEmpty { null }
    }

    @androidx.annotation.RequiresApi(30)
    private fun lastAbnormalExit(context: Context, skipJavaCrash: Boolean): String? {
        if (Build.VERSION.SDK_INT < 30) return null
        val am = context.getSystemService(ActivityManager::class.java) ?: return null
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val seen = prefs.getLong(KEY_LAST_EXIT, 0L)
        val exits = am.getHistoricalProcessExitReasons(context.packageName, 0, 8)
        val newest = exits.maxOfOrNull { it.timestamp } ?: return null
        prefs.edit().putLong(KEY_LAST_EXIT, maxOf(seen, newest)).apply()
        // First run with this check: only report exits from the last few days.
        val since = if (seen > 0) seen else System.currentTimeMillis() - FIRST_RUN_LOOKBACK_MS
        val e = exits.filter { it.timestamp > since }.sortedByDescending { it.timestamp }.firstOrNull { reportable(it, skipJavaCrash) } ?: return null
        return buildString {
            append("Previous exit: ").append(reasonName(e.reason))
            append(" | importance ").append(e.importance)
            append(" | pss ").append(e.pss / 1024).append(" MB, rss ").append(e.rss / 1024).append(" MB")
            append(" | ").append(java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(java.util.Date(e.timestamp)))
            e.description?.let { append('\n').append(PATHS.replace(it, "<path>")) }
            if (e.reason == ApplicationExitInfo.REASON_ANR) anrMainThread(e)?.let { append("\n").append(it) }
        }.take(MAX_CHARS)
    }

    @androidx.annotation.RequiresApi(30)
    private fun reportable(e: ApplicationExitInfo, skipJavaCrash: Boolean): Boolean = when (e.reason) {
        ApplicationExitInfo.REASON_CRASH -> !skipJavaCrash
        ApplicationExitInfo.REASON_CRASH_NATIVE, ApplicationExitInfo.REASON_ANR,
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE, ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> true
        // Being killed for memory in the background is normal; while visible it is a problem.
        ApplicationExitInfo.REASON_LOW_MEMORY -> e.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
        else -> false
    }

    @androidx.annotation.RequiresApi(30)
    private fun reasonName(reason: Int): String = when (reason) {
        ApplicationExitInfo.REASON_CRASH -> "CRASH (Java)"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
        ApplicationExitInfo.REASON_ANR -> "ANR (app not responding)"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY (killed by the system)"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "INITIALIZATION_FAILURE"
        else -> "reason $reason"
    }

    /** The "main" thread section of an ANR trace (plain text), first lines only. */
    @androidx.annotation.RequiresApi(30)
    private fun anrMainThread(e: ApplicationExitInfo): String? {
        val lines = e.traceInputStream?.bufferedReader()?.use { r -> r.lineSequence().take(4000).toList() } ?: return null
        val start = lines.indexOfFirst { it.startsWith("\"main\"") }
        if (start < 0) return null
        return PATHS.replace(lines.drop(start).take(40).joinToString("\n"), "<path>")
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
