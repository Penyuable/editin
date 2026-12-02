package app.klipr.engine

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Foreground service shown while exporting so the export keeps running in the background with
 * a progress notification (F-13). The export itself runs in the engine; this only keeps the
 * process alive and visible.
 */
class ExportForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Always enter the foreground first: a service started with startForegroundService() that
        // stops without calling startForeground() crashes the whole app (exports that finish or
        // fail quickly used to hit this).
        try {
            val n = build(this, 0)
            if (Build.VERSION.SDK_INT >= 35) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING)
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, n)
            }
        } catch (e: Exception) {
            // Not allowed (e.g. started from background): the export still runs, just without
            // the notification.
            android.util.Log.w("KliprExport", "startForeground failed", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        const val ACTION_STOP = "app.klipr.engine.action.STOP_EXPORT_SERVICE"
        private const val CHANNEL = "klipr_export"
        private const val NOTIFICATION_ID = 4107

        private fun build(context: Context, percent: Int): Notification {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, context.getString(R.string.klipr_export_channel), NotificationManager.IMPORTANCE_LOW))
            }
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val pi = launch?.let {
                android.app.PendingIntent.getActivity(context, 0, it, android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT)
            }
            return Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle(context.getString(R.string.klipr_export_title))
                .setContentText("$percent%")
                .setProgress(100, percent, percent == 0)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setContentIntent(pi)
                .build()
        }

        fun updateProgress(context: Context, percent: Int) {
            context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, build(context, percent))
        }
    }
}
