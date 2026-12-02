package com.ntv.player;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import androidx.media3.exoplayer.offline.Download;
import java.util.List;

/**
 * The download notification: "downloading N items" with the overall progress, saying so while waiting for the network, tapping it returning to the app.
 *
 * <p>The foreground service {@link NtvDownloadService} (Android 13 and below) and the user-initiated data transfer job {@link NtvDownloadJob}
 * (from Android 14 on) share this one; they never exist at the same time, hence one notification id.
 */
final class DownloadNotice {
    static final int ID = 0x4e5456;
    private static final String CHANNEL = "ntv.downloads";

    private DownloadNotice() {}

    static Notification build(Context context, List<Download> downloads, int notMetRequirements) {
        channel(context);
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
                ? Texts.get("notice.waiting_network")
                : active == 1 ? Texts.get("notice.downloading.one", "count", active)
                : active > 1 ? Texts.get("notice.downloading.other", "count", active) : Texts.get("notice.preparing");
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setContentIntent(openApp(context));
        if (active > 0) builder.setProgress(100, Math.round(sum / active), unknown);
        return builder.build();
    }

    private static void channel(Context context) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        // Created or renamed every time, so the name follows the app's language
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, Texts.get("notice.downloads_channel"), NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    /** Tapping the notification opens the app (back on the current page); the playback notification uses it too. */
    static PendingIntent openApp(Context context) {
        Intent intent = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (intent == null) intent = new Intent();
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
