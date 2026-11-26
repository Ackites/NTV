package com.ntv.player;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import androidx.media3.exoplayer.offline.Download;
import androidx.media3.exoplayer.offline.DownloadManager;
import androidx.media3.exoplayer.offline.DownloadService;
import androidx.media3.exoplayer.scheduler.Scheduler;
import java.util.List;

/**
 *
 * <p>The manager is the one from {@link Downloads#manager} with no scheduler set (without a network the downloads wait inside the service for it to return).
 */
public final class NtvDownloadService extends DownloadService {
    private static final int NOTIFICATION_ID = 0x4e5456;
    private static final String CHANNEL = "ntv.downloads";

    public NtvDownloadService() {
        super(NOTIFICATION_ID, DEFAULT_FOREGROUND_NOTIFICATION_UPDATE_INTERVAL);
    }

    @Override
    public void onCreate() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "下载", NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false);
            nm.createNotificationChannel(channel);
        }
        super.onCreate();
    }

    @Override
    protected DownloadManager getDownloadManager() {
        return Downloads.manager(this);
    }

    @Override
    protected Scheduler getScheduler() {
        return null;
    }

    @Override
    protected Notification getForegroundNotification(List<Download> downloads, int notMetRequirements) {
        int active = 0;
        float sum = 0;
        boolean unknown = false;
        for (Download d : downloads) {
            if (d.state != Download.STATE_DOWNLOADING) continue;
            active++;
            float p = d.getPercentDownloaded();
            if (p < 0) unknown = true;
            else sum += p;
        }
        String title = notMetRequirements != 0
                ? "等待网络"
                : active > 0 ? "正在下载 " + active + " 项" : "准备下载";
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setContentIntent(openApp(this));
        if (active > 0) builder.setProgress(100, Math.round(sum / active), unknown);
        return builder.build();
    }

    private static PendingIntent openApp(Context context) {
        Intent intent = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (intent == null) intent = new Intent();
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
