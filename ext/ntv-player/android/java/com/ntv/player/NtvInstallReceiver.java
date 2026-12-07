package com.ntv.player;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.util.Log;

/**
 * The status receiver of the app's own install session ({@link Updater#install}).
 *
 * <p>A {@link PackageInstaller} session committed by an ordinary app does not install anything on its own: the system answers
 * {@link PackageInstaller#STATUS_PENDING_USER_ACTION} with the Intent that asks the user to confirm (and, the first time, to allow
 * installing apps from NTV), and that Intent has to be started from here. Every other status is the outcome, which the snapshot keeps so
 * the update page can show why an install did not happen; success needs nothing, since the new app replaces this one.
 */
public final class NtvInstallReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm == null) {
                Updater.installFailed(Texts.get("update.install_failed"));
                return;
            }
            // The app's process has no Activity context here, so the confirmation starts as its own task
            confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(confirm);
            } catch (RuntimeException e) {
                Log.w("ntv.update", "showing the install confirmation failed", e);
                Updater.installFailed(Texts.get("update.install_failed"));
            }
            return;
        }
        if (status == PackageInstaller.STATUS_SUCCESS) return;
        // The reason the system gives (the user refusing it included), else this crate's text
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Log.w("ntv.update", "the install session failed: " + status + " " + message);
        Updater.installFailed(message != null && !message.isEmpty() ? message : Texts.get("update.install_failed"));
    }
}
