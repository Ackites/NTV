package com.ntv.player;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * The foreground service for background playback and casting (of type mediaPlayback): it stays while the playback page has something playing and carries a media notification (controllable from the notification bar and the lock screen)
 * so the process is not frozen in the background or with the screen off.
 *
 * <ul>
 *   <li>There is only one session at a time ({@link PlaybackSession}, that is the current playback page); {@link #show} is called when the playback page opens,
 *       while the app is visible and a foreground service may be started;
 *   <li>it stays in the foreground while paused, so resuming from the notification or the headphones does not need a foreground service started from the background (which is not allowed since Android 12);
 *       only leaving the playback page ({@link #hide}) stops it;
 *   <li>swiping the task away stops it (stopWithTask) and local playback pauses with it;
 *   <li>from Android 13 on the media notification's buttons are drawn by the system from the session's state while earlier versions use the ones here ({@code ACTION_*}, sent back to this service).
 * </ul>
 *
 * Every static method is called on the main thread.
 */
public final class NtvPlaybackService extends Service {
    private static final String TAG = "ntv.playback";
    private static final int NOTIFICATION_ID = 0x4e5450;
    private static final String CHANNEL = "ntv.playback";
    /** ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK. */
    private static final int TYPE_MEDIA_PLAYBACK = 0x00000002;

    static final String ACTION_PLAY_PAUSE = "com.ntv.player.PLAY_PAUSE";
    static final String ACTION_REWIND = "com.ntv.player.REWIND";
    static final String ACTION_FORWARD = "com.ntv.player.FORWARD";
    static final String ACTION_NEXT = "com.ntv.player.NEXT";

    /** The current session and service instance (main thread). */
    private static PlaybackSession active;
    private static NtvPlaybackService instance;

    /** The last notification's content: the notification is only posted again when it changes (the progress is extrapolated by the session itself). */
    private String shown;
    private NotificationManager notifications;

    /** Makes `session` the current session, starting the service when needed. */
    static void show(Context context, PlaybackSession session) {
        active = session;
        if (instance != null) {
            instance.refresh();
            return;
        }
        try {
            context.startForegroundService(new Intent(context, NtvPlaybackService.class));
        } catch (RuntimeException e) {
            // Starting while not in the foreground is not allowed (since Android 12): no background playback this time, while foreground playback is unaffected
            Log.w(TAG, "starting the playback service failed", e);
        }
    }

    /** The session's state changed: the notification is updated. */
    static void invalidate(PlaybackSession session) {
        if (active == session && instance != null) instance.refresh();
    }

    /** The session ended: the service stops and the notification goes away. */
    static void hide(PlaybackSession session) {
        if (active != session) return;
        active = null;
        if (instance != null) instance.stop();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notifications = getSystemService(NotificationManager.class);
        // Created or renamed every time the service starts, so the name follows the app's language
        if (notifications != null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, Texts.get("notice.playback_channel"), NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false);
            notifications.createNotificationChannel(channel);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Started again just after being stopped but before being destroyed: the same instance carries on
        instance = this;
        String action = intent == null ? null : intent.getAction();
        if (action != null && active != null) active.dispatch(action);
        // startForeground must follow startForegroundService even when the session has ended (stopping right after)
        shown = contentKey();
        Notification notification = build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, notification, TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTIFICATION_ID, notification);
        if (active == null) stop();
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        // Not the playback page asking to stop (a swiped task and the like): the session is told. A self stop has already cleared instance, so this is not reached then
        if (instance == this) {
            instance = null;
            PlaybackSession session = active;
            active = null;
            if (session != null) session.stoppedBySystem();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private String contentKey() {
        PlaybackSession s = active;
        return s == null ? "" : s.title() + "\n" + s.text() + "\n" + s.playing() + "\n" + s.hasNext();
    }

    private void refresh() {
        // Deduplicate BEFORE build() so unchanged state skips PendingIntent / Notification allocations and Binder IPC.
        String key = contentKey();
        if (key.equals(shown)) return;
        shown = key;
        if (notifications != null) notifications.notify(NOTIFICATION_ID, build());
    }

    private void stop() {
        // Cleared first, so a playback page showing while this one stops starts (or reuses) a service of its own instead of landing on this stopping instance
        if (instance == this) instance = null;
        shown = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    /** The media notification: the title, the line · the episode name ("casting to device" while casting) and back / play pause / next or forward. */
    private Notification build() {
        PlaybackSession s = active;
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentIntent(DownloadNotice.openApp(this))
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false);
        if (s == null) return builder.build();
        builder.setContentTitle(s.title()).setContentText(s.text());
        builder.addAction(action(android.R.drawable.ic_media_rew, Texts.get("notice.rewind"), ACTION_REWIND));
        builder.addAction(s.playing()
                ? action(android.R.drawable.ic_media_pause, Texts.get("notice.pause"), ACTION_PLAY_PAUSE)
                : action(android.R.drawable.ic_media_play, Texts.get("notice.play"), ACTION_PLAY_PAUSE));
        builder.addAction(s.hasNext()
                ? action(android.R.drawable.ic_media_next, Texts.get("notice.next"), ACTION_NEXT)
                : action(android.R.drawable.ic_media_ff, Texts.get("notice.forward"), ACTION_FORWARD));
        builder.setStyle(new Notification.MediaStyle().setMediaSession(s.token()).setShowActionsInCompactView(0, 1, 2));
        return builder.build();
    }

    private Notification.Action action(int icon, String title, String name) {
        Intent intent = new Intent(this, NtvPlaybackService.class).setAction(name);
        PendingIntent pending = PendingIntent.getService(this, name.hashCode(), intent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Action.Builder(Icon.createWithResource("android", icon), title, pending).build();
    }
}
