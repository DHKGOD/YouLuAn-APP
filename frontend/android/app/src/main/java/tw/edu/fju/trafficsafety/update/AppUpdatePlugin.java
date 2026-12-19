package tw.edu.fju.trafficsafety.update;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {
    private static final String APK_TYPE = "application/vnd.android.package-archive";
    private static final String CHANNEL = "/android-update/";
    private static final int MAX_APK = 40 * 1024 * 1024;
    private static final int MAX_MANIFEST = 8 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean installing = new AtomicBoolean();

    @PluginMethod
    public void check(PluginCall call) {
        executor.execute(() -> {
            try {
                recordInstalledVersion();
                PackageInfo installed = installedPackage(0);
                JSONObject release = readRelease(channel(call.getString("server", "")));
                JSObject result = new JSObject();
                result.put("installed", installed.versionName);
                result.put("versionName", release.getString("versionName"));
                result.put("versionCode", release.getLong("versionCode"));
                result.put("sha256", release.getString("sha256"));
                result.put("available", release.getLong("versionCode") > code(installed));
                boolean allowed = canInstall();
                result.put("allowed", allowed);
                log(result.getBool("available") ? "找到新版 " + release.getString("versionName") : "目前已是最新版");
                call.resolve(result);
            } catch (Exception error) {
                failed(call, error, "檢查更新失敗");
            }
        });
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        if (canInstall()) {
            call.resolve();
            return;
        }
        try {
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(settings);
            log("已開啟 Android 安裝權限設定");
            call.resolve();
        } catch (RuntimeException error) {
            failed(call, error, "無法開啟 Android 安裝權限設定");
        }
    }

    @PluginMethod
    public void install(PluginCall call) {
        if (!installing.compareAndSet(false, true)) {
            call.reject("更新正在處理中");
            return;
        }
        executor.execute(() -> {
            File directory = new File(getContext().getCacheDir(), "android-updates");
            File apk = new File(directory, "verified.apk");
            try {
                if (!canInstall()) throw new UpdateError("請先允許有路安安裝應用程式");
                String source = channel(call.getString("server", ""));
                JSONObject release = readRelease(source);
                long version = release.getLong("versionCode");
                String name = release.getString("versionName");
                Object selected = call.getData().opt("versionCode");
                if (!ReleaseCheck.matches(selected, call.getString("sha256"), version, release.getString("sha256"))) {
                    log("版本比對失敗，選取 " + (selected instanceof Number ? selected : "無效") + "，伺服器 " + version);
                    throw new UpdateError("更新內容已變更，請重新檢查");
                }
                if (version <= code(installedPackage(0))) throw new UpdateError("目前版本已包含這次更新");
                if (!directory.isDirectory() && !directory.mkdirs()) throw new UpdateError("無法建立更新暫存資料夾");

                log("開始下載 " + name);
                download(source + "YouLuAn-" + name + ".apk", apk, release.getLong("size"), release.getString("sha256"));
                verify(apk, version, name);
                log("下載完成，套件和簽章驗證通過");
                openInstaller(call, apk, version);
            } catch (Exception error) {
                apk.delete();
                installing.set(false);
                failed(call, error, "更新失敗");
            }
        });
    }

    @PluginMethod
    public void history(PluginCall call) {
        recordInstalledVersion();
        JSObject data = new JSObject();
        data.put("text", prefs().getString("history", ""));
        call.resolve(data);
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < 26 || getContext().getPackageManager().canRequestPackageInstalls();
    }

    private static String channel(String address) throws UpdateError {
        if (address.isEmpty()) throw new UpdateError("請先設定伺服器位址");
        try {
            URI uri = URI.create(address);
            if ("https".equals(uri.getScheme()) && uri.getHost() != null && uri.getUserInfo() == null
                    && uri.getRawQuery() == null && uri.getRawFragment() == null) {
                return address.replaceAll("/+$", "") + CHANNEL;
            }
        } catch (IllegalArgumentException ignored) {}
        throw new UpdateError("更新功能需要使用有效的 HTTPS 伺服器位址");
    }

    private static HttpURLConnection request(String address) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) URI.create(address).toURL().openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(20000);
        return connection;
    }

    private static void requireOk(HttpURLConnection connection) throws IOException, UpdateError {
        int status = connection.getResponseCode();
        if (status == 404) throw new UpdateError("這個伺服器目前沒有提供 Android 更新");
        if (status != 200) throw new UpdateError("伺服器回應 HTTP " + status);
    }

    private static JSONObject readRelease(String source) throws Exception {
        HttpURLConnection connection = request(source + "manifest.json");
        try {
            requireOk(connection);
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[1024];
                int count;
                while ((count = input.read(chunk)) != -1) {
                    if (data.size() + count > MAX_MANIFEST) throw new UpdateError("更新資訊檔案過大");
                    data.write(chunk, 0, count);
                }
                JSONObject release = new JSONObject(new String(data.toByteArray(), StandardCharsets.UTF_8));
                if (!release.optString("versionName").matches("[0-9]+[.][0-9]+[.][0-9]+")
                        || release.optLong("versionCode") < 1 || release.optLong("size") < 1
                        || release.optLong("size") > MAX_APK || !release.optString("sha256").matches("[0-9a-fA-F]{64}")) {
                    throw new UpdateError("伺服器的更新資訊格式不正確");
                }
                return release;
            }
        } finally {
            connection.disconnect();
        }
    }

    private void download(String address, File apk, long size, String sha256) throws Exception {
        HttpURLConnection connection = request(address);
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        long received = 0;
        long lastReport = 0;
        try {
            requireOk(connection);
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(apk)) {
                byte[] chunk = new byte[64 * 1024];
                int count;
                while ((count = input.read(chunk)) != -1) {
                    received += count;
                    if (received > size) throw new UpdateError("下載內容超過預期大小");
                    digest.update(chunk, 0, count);
                    output.write(chunk, 0, count);
                    if (received - lastReport >= 256 * 1024 || received == size) {
                        JSObject progress = new JSObject();
                        progress.put("received", received);
                        progress.put("total", size);
                        notifyListeners("updateProgress", progress);
                        lastReport = received;
                    }
                }
            }
        } finally {
            connection.disconnect();
        }
        if (received != size) throw new UpdateError("更新下載不完整");
        StringBuilder actual = new StringBuilder();
        for (byte value : digest.digest()) actual.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        if (!sha256.equalsIgnoreCase(actual.toString())) throw new UpdateError("SHA-256 驗證失敗");
    }

    @SuppressWarnings("deprecation")
    private void verify(File file, long version, String name) throws Exception {
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = installedPackage(flags);
        PackageInfo update = getContext().getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (update == null || !installed.packageName.equals(update.packageName)
                || code(update) != version || code(update) <= code(installed) || !name.equals(update.versionName)) {
            throw new UpdateError("更新檔套件或版本不正確");
        }
        Signature[] trusted = signers(installed);
        Signature[] received = signers(update);
        if (trusted == null || trusted.length == 0 || received == null
                || !new HashSet<>(Arrays.asList(trusted)).equals(new HashSet<>(Arrays.asList(received)))) {
            throw new UpdateError("APK 簽章與目前安裝的有路安不一致");
        }
    }

    @SuppressWarnings("deprecation")
    private static Signature[] signers(PackageInfo pkg) {
        if (Build.VERSION.SDK_INT < 28) return pkg.signatures;
        return pkg.signingInfo == null ? null : pkg.signingInfo.getApkContentsSigners();
    }

    @SuppressWarnings("deprecation")
    private static long code(PackageInfo pkg) {
        return Build.VERSION.SDK_INT >= 28 ? pkg.getLongVersionCode() : pkg.versionCode;
    }

    private PackageInfo installedPackage(int flags) throws PackageManager.NameNotFoundException {
        return getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), flags);
    }

    @SuppressWarnings("deprecation")
    private void openInstaller(PluginCall call, File apk, long target) {
        getActivity().runOnUiThread(() -> {
            try {
                Uri path = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".updates", apk);
                Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE, path);
                install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                install.putExtra(Intent.EXTRA_RETURN_RESULT, true);
                prefs().edit().putLong("pendingVersion", target).apply();
                log("已開啟系統安裝畫面");
                startActivityForResult(call, install, "installationFinished");
            } catch (RuntimeException error) {
                prefs().edit().remove("pendingVersion").apply();
                installing.set(false);
                apk.delete();
                failed(call, error, "無法開啟系統安裝程式");
            }
        });
    }

    @ActivityCallback
    private void installationFinished(PluginCall call, ActivityResult result) {
        installing.set(false);
        recordInstalledVersion();
        if (result.getResultCode() != Activity.RESULT_OK && prefs().contains("pendingVersion")) {
            prefs().edit().remove("pendingVersion").apply();
            log("系統回報：安裝取消或未完成");
            if (call != null) call.reject("安裝取消或未完成");
            return;
        }
        if (call != null) {
            JSObject response = new JSObject();
            response.put("confirmed", !prefs().contains("pendingVersion"));
            call.resolve(response);
        }
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("android_update", 0);
    }

    private synchronized void recordInstalledVersion() {
        long pending = prefs().getLong("pendingVersion", 0);
        if (pending == 0) return;
        try {
            PackageInfo installed = installedPackage(0);
            if (code(installed) >= pending) {
                prefs().edit().remove("pendingVersion").apply();
                log("已更新到 " + installed.versionName);
                new File(getContext().getCacheDir(), "android-updates/verified.apk").delete();
            }
        } catch (PackageManager.NameNotFoundException ignored) {}
    }

    private synchronized void log(String message) {
        String date = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.TAIWAN).format(new Date());
        String history = date + "  " + message + "\n" + prefs().getString("history", "");
        if (history.length() > 8000) history = history.substring(0, history.lastIndexOf('\n', 8000) + 1);
        prefs().edit().putString("history", history).commit();
    }

    private void failed(PluginCall call, Exception error, String title) {
        // 不記錄 HTTP 例外的 URL 或伺服器私密路徑。
        String detail = error instanceof UpdateError ? error.getMessage() : "請確認網路後重試";
        log(title + "（" + detail + "）");
        call.reject(title + "：" + detail);
    }

    private static class UpdateError extends Exception {
        UpdateError(String message) { super(message); }
    }
}
