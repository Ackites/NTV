package com.ntv.player;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * In-app updates on Android: downloading the APK of a new release and handing it to the system installer.
 *
 * <ul>
 *   <li>{@link #download} fetches the APK (one of the app's three ABIs, the URL and the expected SHA-256 coming from the release's
 *       manifest, see lib/app-update) through the shared OkHttp client into the app's cache, checking its hash as the bytes arrive so a
 *       truncated or wrong file is never installed. The progress is kept in a snapshot that TSX polls with {@link #status};
 *   <li>{@link #install} opens a {@link PackageInstaller} session, streams the verified APK into it and commits it: the system shows its
 *       own install confirmation (and, the first time, asks the user to allow installing unknown apps from NTV, which needs
 *       {@code REQUEST_INSTALL_PACKAGES}). No {@code FileProvider} and no world-readable file are needed;
 *   <li>a new {@link #download} replaces whatever was downloaded or in progress; the cache file is the only state kept and is overwritten
 *       each time.
 * </ul>
 *
 * <p>TSX calls these static methods through Rust (ntv-player's {@code Update}) from any thread. The download runs on one background
 * thread; the snapshot is a volatile string so {@link #status} reads it without blocking.
 */
public final class Updater {
    /** The states {@link #status} reports; TSX maps an unknown one to idle. */
    private static final String IDLE = "idle";
    private static final String DOWNLOADING = "downloading";
    private static final String READY = "ready";
    private static final String FAILED = "failed";

    /** The APK is downloaded here (overwritten each time, removed with the app's cache). */
    private static final String FILE = "update.apk";

    /** Reading buffer and the smallest progress step reported, so the snapshot is not rewritten for every chunk. */
    private static final int BUFFER = 64 * 1024;

    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor(r -> new Thread(r, "ntv-update"));

    /** The progress snapshot (JSON: state, percent, error), read by {@link #status} from any thread. */
    private static volatile String snapshot = state(IDLE, 0, null);
    /** The id of the download in progress, so a result from a replaced one is ignored. */
    private static volatile long generation;
    /** The verified APK ready to install, set once a download finishes. */
    private static volatile File ready;

    /** The ABIs the app is packaged for, most capable first (as `nsh package --abi` names them). */
    private static final String[] ABIS = {"arm64-v8a", "armeabi-v7a", "x86_64"};

    private Updater() {}

    /**
     * The one of the app's ABIs the device prefers (the first of {@code Build.SUPPORTED_ABIS} that is one of them), or an empty string
     * when it supports none: TSX picks the APK of the release to download by it.
     */
    public static String abi() {
        for (String supported : Build.SUPPORTED_ABIS) {
            for (String ours : ABIS) {
                if (ours.equals(supported)) return ours;
            }
        }
        return "";
    }

    /**
     * Starts (or restarts) downloading the APK at {@code url}, expected to be {@code size} bytes (decimal text: the JNI glue passes only
     * strings) with SHA-256 {@code sha256} (lowercase hex).
     */
    public static void download(String url, String sha256, String size) {
        final long expected = Long.parseLong(size);
        final long id = ++generation;
        ready = null;
        snapshot = state(DOWNLOADING, 0, null);
        WORKER.execute(() -> run(id, url, sha256, expected));
    }

    /** The progress snapshot (JSON) for TSX to poll. */
    public static String status() {
        return snapshot;
    }

    /** Forgets the download and its file, back to idle. */
    public static void cancel() {
        generation++;
        ready = null;
        snapshot = state(IDLE, 0, null);
        File file = new File(NtvInit.context().getCacheDir(), FILE);
        if (file.exists() && !file.delete()) Log.w("ntv.update", "could not delete the update file");
    }

    /**
     * Hands the verified APK to the system installer. Throws when no verified download is ready (TSX only calls it after {@link #status}
     * reports {@code ready}).
     */
    public static void install() throws IOException {
        File file = ready;
        if (file == null || !file.exists()) throw new IOException("no update has been downloaded");
        Context context = NtvInit.context();
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        int sessionId = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(sessionId)) {
            try (InputStream in = new java.io.FileInputStream(file);
                    OutputStream out = session.openWrite(FILE, 0, file.length())) {
                byte[] buffer = new byte[BUFFER];
                for (int n; (n = in.read(buffer)) != -1; ) out.write(buffer, 0, n);
                session.fsync(out);
            }
            session.commit(statusSender(context, sessionId));
        }
    }

    /**
     * Records that the install did not happen (the system or the user refused it, or the confirmation could not be shown): the download
     * stays, and the update page shows the reason with a retry. Called by {@link NtvInstallReceiver}.
     */
    static void installFailed(String reason) {
        snapshot = state(FAILED, 0, reason);
    }

    /** The IntentSender the session reports its status to: {@link NtvInstallReceiver}, which shows the system's install confirmation. */
    private static IntentSender statusSender(Context context, int sessionId) {
        Intent intent = new Intent(context, NtvInstallReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        return PendingIntent.getBroadcast(context, sessionId, intent, flags).getIntentSender();
    }

    /** Downloads the APK, checking its size and SHA-256 as the bytes arrive; writes the result to the snapshot. */
    private static void run(long id, String url, String sha256, long size) {
        File file = new File(NtvInit.context().getCacheDir(), FILE);
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            Request request = new Request.Builder().url(url).build();
            try (Response response = Http.updates().newCall(request).execute()) {
                if (!response.isSuccessful()) throw new IOException("HTTP " + response.code());
                ResponseBody body = response.body();
                if (body == null) throw new IOException("empty response");
                long written = downloadTo(id, file, body, digest, size);
                if (id != generation) return; // replaced by a newer download
                if (written != size) throw new IOException("the update is " + written + " bytes, expected " + size);
                String got = hex(digest.digest());
                if (!got.equalsIgnoreCase(sha256)) throw new IOException("the update's checksum does not match");
            }
            ready = file;
            snapshot = state(READY, 100, null);
        } catch (Exception e) {
            if (id != generation) return;
            Log.w("ntv.update", "downloading the update failed", e);
            if (file.exists() && !file.delete()) Log.w("ntv.update", "could not delete the failed update file");
            snapshot = state(FAILED, 0, e.getMessage() != null ? e.getMessage() : e.toString());
        }
    }

    /** Streams the body into {@code file}, feeding the digest and refreshing the snapshot by whole percent; returns the bytes written. */
    private static long downloadTo(long id, File file, ResponseBody body, MessageDigest digest, long size)
            throws IOException {
        long written = 0;
        int lastPercent = 0;
        try (InputStream in = body.byteStream();
                OutputStream out = new java.io.FileOutputStream(file)) {
            byte[] buffer = new byte[BUFFER];
            for (int n; (n = in.read(buffer)) != -1; ) {
                if (id != generation) break; // a newer download replaced this one
                out.write(buffer, 0, n);
                digest.update(buffer, 0, n);
                written += n;
                // Refuse a body larger than declared rather than fill the cache
                if (written > size) throw new IOException("the update is larger than " + size + " bytes");
                int percent = size > 0 ? (int) (written * 100 / size) : 0;
                if (percent != lastPercent) {
                    lastPercent = percent;
                    snapshot = state(DOWNLOADING, percent, null);
                }
            }
        }
        return written;
    }

    /** A snapshot JSON of the state, the percent (0 to 100) and the failure reason (null unless failed). */
    private static String state(String state, int percent, String error) {
        try {
            JSONObject object = new JSONObject();
            object.put("state", state);
            object.put("percent", percent);
            if (error != null) object.put("error", error);
            return object.toString();
        } catch (JSONException e) {
            return "{\"state\":\"" + state + "\",\"percent\":" + percent + "}";
        }
    }

    /** Lowercase hex of a digest. */
    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
        return sb.toString();
    }
}
