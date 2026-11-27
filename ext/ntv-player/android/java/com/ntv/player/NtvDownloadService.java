package com.ntv.player;

import android.app.Notification;
import androidx.media3.exoplayer.offline.Download;
import androidx.media3.exoplayer.offline.DownloadManager;
import androidx.media3.exoplayer.offline.DownloadService;
import androidx.media3.exoplayer.scheduler.Scheduler;
import java.util.List;

/**
 * The download foreground service (of type dataSync), used only up to Android 13: it stays while a download runs and shows the progress in the notification bar.
 *
 * <p>From Android 14 on the user-initiated data transfer job is used instead ({@link NtvDownloadJob}): from Android 15 on a dataSync foreground service may run
 * at most 6 hours within 24 in the background, which would stop large downloads, while the job has no such limit. {@link Downloads#keepAlive} decides which one is used.
 *
 * <p>The manager is the one from {@link Downloads#manager} with no scheduler set (without a network the downloads wait inside the service for it to return).
 */
public final class NtvDownloadService extends DownloadService {
    public NtvDownloadService() {
        super(DownloadNotice.ID, DEFAULT_FOREGROUND_NOTIFICATION_UPDATE_INTERVAL);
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
        return DownloadNotice.build(this, downloads, notMetRequirements);
    }
}
