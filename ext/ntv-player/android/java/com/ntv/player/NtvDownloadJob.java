package com.ntv.player;

import android.app.NotificationManager;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.media3.exoplayer.offline.DownloadManager;

/**
 * The user-initiated data transfer job (from Android 14 on): it has the system keep the process alive while there is download work, free of the dataSync foreground service's 6 hour limit.
 *
 * <ul>
 *   <li>The downloads themselves are still done by {@link Downloads#manager} and the job only keeps the process alive and shows the notification (the progress refreshed every second);
 *   <li>it can only be scheduled while the app is visible ({@link #schedule}, called by {@link Downloads#keepAlive});
 *   <li>it requires a network: the system stops the job when the network goes ({@link #onStopJob} asks for a reschedule) and starts it again once the network is back;
 *   <li>the job survives the system reclaiming the process: the system starts it again with {@link #onStartJob} and the downloads carry on once the manager is set up;
 *   <li>with no work left (for a few seconds in a row) the job ends and the notification goes away with it.
 * </ul>
 */
public final class NtvDownloadJob extends JobService {
    private static final String TAG = "ntv.downloads";
    private static final int JOB_ID = 0x4e5401;
    private static final long TICK_MS = 1000;
    /** The job ends only after this many checks in a row find no work: a freshly added download takes a while to appear in the manager. */
    private static final int IDLE_TICKS = 3;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable tick = this::tick;
    private JobParameters params;
    private int idle;

    /** Schedules the job (doing nothing when one is scheduled or running). Called on the main thread only, while the app is visible. */
    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null || scheduler.getPendingJob(JOB_ID) != null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, NtvDownloadJob.class))
                .setUserInitiated(true)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .build();
        try {
            if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) Log.w(TAG, "scheduling the download job failed");
        } catch (RuntimeException e) {
            Log.w(TAG, "scheduling the download job failed", e);
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        this.params = params;
        idle = 0;
        DownloadManager m = Downloads.manager(this);
        // The notification has to be given at once, with tick refreshing it afterwards
        setNotification(params, DownloadNotice.ID,
                DownloadNotice.build(this, m.getCurrentDownloads(), m.getNotMetRequirements()),
                JOB_END_NOTIFICATION_POLICY_REMOVE);
        main.post(tick);
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        main.removeCallbacks(tick);
        this.params = null;
        // When the system stopped it (no network, system load) the job is rescheduled if there is still work
        return Downloads.hasWork(Downloads.manager(this));
    }

    private void tick() {
        JobParameters p = params;
        if (p == null) return;
        DownloadManager m = Downloads.manager(this);
        // A manager still reading the database shows no downloads, so this does not count as idle yet
        if (!m.isInitialized() || Downloads.hasWork(m)) {
            idle = 0;
        } else if (++idle >= IDLE_TICKS) {
            params = null;
            jobFinished(p, false);
            return;
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.notify(DownloadNotice.ID, DownloadNotice.build(this, m.getCurrentDownloads(), m.getNotMetRequirements()));
        main.postDelayed(tick, TICK_MS);
    }
}
