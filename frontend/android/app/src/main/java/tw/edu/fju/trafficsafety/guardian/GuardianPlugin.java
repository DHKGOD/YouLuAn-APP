package tw.edu.fju.trafficsafety.guardian;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import tw.edu.fju.trafficsafety.R;

/** JS 介面：Guardian.start / stop / status / testAlert / walkAlert，事件 guardianStatus。 */
@CapacitorPlugin(
        name = "Guardian",
        permissions = {
                @Permission(alias = "location", strings = {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}),
                @Permission(alias = "notifications", strings = {"android.permission.POST_NOTIFICATIONS"})
        })
public class GuardianPlugin extends Plugin {

    @Override
    public void load() {
        GuardianService.createChannels(getContext());
        GuardianService.listener = (JSONObject status) -> {
            try {
                notifyListeners("guardianStatus", JSObject.fromJSONObject(status));
            } catch (Exception ignored) {
                // 畫面已關閉時，不影響背景守護繼續執行。
            }
        };
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        GuardianService.setAppVisible(true);
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        GuardianService.setAppVisible(false);
    }

    private boolean needNotif() {
        return Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED;
    }

    private boolean canMockLocation() {
        android.app.AppOpsManager ops = getContext().getSystemService(android.app.AppOpsManager.class);
        return ops != null && ops.checkOpNoThrow(android.app.AppOpsManager.OPSTR_MOCK_LOCATION,
                android.os.Process.myUid(), getContext().getPackageName()) == android.app.AppOpsManager.MODE_ALLOWED;
    }

    @PluginMethod
    public void mockLocationStatus(PluginCall call) {
        call.resolve(new JSObject().put("allowed", canMockLocation()));
    }

    @PluginMethod
    public void backgroundStatus(PluginCall call) {
        android.os.PowerManager manager = getContext().getSystemService(android.os.PowerManager.class);
        call.resolve(new JSObject().put("unrestricted", manager != null &&
                manager.isIgnoringBatteryOptimizations(getContext().getPackageName())));
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                android.net.Uri.fromParts("package", getContext().getPackageName(), null));
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException error) {
            call.reject("請在手機設定找到有路安的應用程式資訊");
        }
    }

    @PluginMethod
    public void requestUsagePermissions(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED && !needNotif()) {
            call.resolve(new JSObject().put("granted", true));
            return;
        }
        requestAllPermissions(call, "usagePermissionsResult");
    }

    @PermissionCallback
    private void usagePermissionsResult(PluginCall call) {
        boolean granted = getPermissionState("location") == PermissionState.GRANTED && !needNotif();
        call.resolve(new JSObject().put("granted", granted));
    }

    @PluginMethod
    public void openDeveloperSettings(PluginCall call) {
        try {
            getActivity().startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS));
            call.resolve();
        } catch (android.content.ActivityNotFoundException e) {
            call.reject("請從手機設定開啟開發人員選項");
        }
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("mockLocation", false)) && !canMockLocation()) {
            call.reject("請將有路安選為模擬位置應用程式", "MOCK_LOCATION");
            return;
        }
        boolean simulate = call.getArray("simulate") != null;
        // 模擬展示不需要定位權限；實際守護需要
        if (((!simulate || Boolean.TRUE.equals(call.getBoolean("mockLocation", false))) && getPermissionState("location") != PermissionState.GRANTED) || needNotif()) {
            requestAllPermissions(call, "permsCallback");
            return;
        }
        doStart(call);
    }

    @PermissionCallback
    private void permsCallback(PluginCall call) {
        boolean simulate = call.getArray("simulate") != null;
        if ((!simulate || Boolean.TRUE.equals(call.getBoolean("mockLocation", false))) && getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("需要定位權限才能使用守護模式", "NO_LOCATION");
            return;
        }
        if (needNotif()) {
            call.reject("需要通知權限才能跳出提醒", "NO_NOTIFICATION");
            return;
        }
        doStart(call);
    }

    private void doStart(PluginCall call) {
        Intent i = new Intent(getContext(), GuardianService.class);
        if (call.getArray("routeIds") != null) i.putExtra("routeIds", call.getArray("routeIds").toString());
        i.putExtra("server", call.getString("server", ""));
        i.putExtra("mode", call.getString("mode", "auto"));
        i.putExtra("mockLocation", Boolean.TRUE.equals(call.getBoolean("mockLocation", false)));
        i.putExtra("source", call.getString("source", "guardian"));
        if (call.getArray("simHotspots") != null) i.putExtra("simHotspots", call.getArray("simHotspots").toString());
        if (call.getArray("simSkip") != null) i.putExtra("simSkip", call.getArray("simSkip").toString());
        if (call.getArray("simulate") != null) {
            i.putExtra("simulate", call.getArray("simulate").toString());
            i.putExtra("simSpeed", call.getDouble("simSpeed", 1.4));
        }
        android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
        java.util.concurrent.atomic.AtomicBoolean replied = new java.util.concurrent.atomic.AtomicBoolean();
        Runnable timeout = () -> {
            if (!replied.compareAndSet(false, true)) return;
            getContext().stopService(i);
            call.reject("背景定位服務未能啟動", "START_TIMEOUT");
        };
        i.putExtra("started", new android.os.ResultReceiver(handler) {
            @Override protected void onReceiveResult(int result, Bundle data) {
                if (!replied.compareAndSet(false, true)) return;
                handler.removeCallbacks(timeout);
                if (result == 1) call.resolve(new JSObject().put("running", true).put("source", i.getStringExtra("source")));
                else if (result == 2) call.reject("請在 Android 開發人員選項中，將有路安選為模擬位置應用程式", "MOCK_LOCATION");
                else call.reject("無法啟動背景定位", "START_FAILED");
            }
        });
        try {
            handler.postDelayed(timeout, 8000);
            ContextCompat.startForegroundService(getContext(), i);
        } catch (RuntimeException e) {
            handler.removeCallbacks(timeout);
            call.reject("無法啟動背景定位", "START_FAILED", e);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            GuardianService s = GuardianService.instance;
            if (!force && s != null && s.stopPhoneSimulationIfActive()) {
                call.resolve(new JSObject().put("running", false).put("phoneRestore", "waiting"));
                return;
            }
            if (s != null) s.shutdownCompletely();
            getContext().stopService(new Intent(getContext(), GuardianService.class));
            call.resolve(new JSObject().put("running", false));
        });
    }

    @PluginMethod
    public void setRouteFilter(PluginCall call) {
        String ids = call.getArray("routeIds") == null ? null : call.getArray("routeIds").toString();
        org.json.JSONArray path = call.getArray("path");
        String points = call.getArray("hotspots") == null ? null : call.getArray("hotspots").toString();
        getActivity().runOnUiThread(() -> {
            GuardianService service = GuardianService.instance;
            if (service != null) service.updateRoute(ids, points, path);
            call.resolve();
        });
    }

    @PluginMethod
    public void speedOverlay(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            GuardianService service = GuardianService.instance;
            if (service != null) service.setSpeedOverlay(false);
            call.resolve();
        });
    }

    @PluginMethod
    public void controlSimulation(PluginCall call) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            GuardianService service = GuardianService.instance;
            boolean reverse = call.getBoolean("reverse") != null
                    ? Boolean.TRUE.equals(call.getBoolean("reverse"))
                    : (service != null && service.isSimulationReversed());
            if (service == null || !service.controlSimulation(call.getDouble("speed", 0.0),
                    Boolean.TRUE.equals(call.getBoolean("paused", false)), reverse)) {
                call.reject("手機模擬已停止，請重新開始");
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        GuardianService s = GuardianService.instance;
        try {
            call.resolve(JSObject.fromJSONObject(s == null ? GuardianService.idleStatus() : s.status()));
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /** 「小球」懸浮提醒是否已取得「顯示在其他應用程式上層」權限。 */
    @PluginMethod
    public void overlayStatus(PluginCall call) {
        JSObject r = new JSObject();
        r.put("allowed", android.provider.Settings.canDrawOverlays(getContext()));
        call.resolve(r);
    }

    /** 打開系統設定頁，讓使用者開啟「顯示在其他應用程式上層」。 */
    @PluginMethod
    public void requestOverlay(PluginCall call) {
        if (android.provider.Settings.canDrawOverlays(getContext())) {
            JSObject r = new JSObject();
            r.put("allowed", true);
            call.resolve(r);
            return;
        }
        Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                android.net.Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        JSObject r = new JSObject();
        r.put("allowed", false);
        r.put("opened", true);
        call.resolve(r);
    }

    private int lastNotifyId;

    /** 設定頁「危險通知」：style、level、distance、voice、sound、vibrate。守護執行中立即套用提醒距離。 */
    @PluginMethod
    public void setAlertPrefs(PluginCall call) {
        String style = call.getString("style", "bubble");
        String level = call.getString("level", "low");
        GuardianService.alertPrefs(getContext()).edit()
                .putString("style", java.util.Arrays.asList("bubble", "banner", "none").contains(style) ? style : "bubble")
                .putString("level", java.util.Arrays.asList("low", "medium", "high").contains(level) ? level : "low")
                .putInt("stages", call.getInt("stages", 1))
                .putInt("distanceMeters", Math.max(10, Math.min(100, Math.round(call.getInt("distanceMeters", 60) / 10f) * 10)))
                .putBoolean("voice", call.getBoolean("voice", true))
                .putInt("voiceVolume", Math.max(20, Math.min(100, call.getInt("voiceVolume", 100))))
                .putBoolean("passVoice", call.getBoolean("passVoice", true))
                .putBoolean("sound", call.getBoolean("sound", true))
                .putBoolean("vibrate", call.getBoolean("vibrate", true))
                .apply();
        GuardianService s = GuardianService.instance;
        if (s != null) s.applyAlertPrefs();
        call.resolve();
    }

    /**
     * App 內模擬行走接近危險路口時呼叫：跳出系統通知＋小球＋震動（語音由 App 自己播）。
     * 參數：id、name、level、meters、accidents、tip。沒有通知權限時會先詢問。
     */
    @PluginMethod
    public void walkAlert(PluginCall call) {
        if (needNotif()) {
            requestPermissionForAlias("notifications", call, "notifyCallback");
            return;
        }
        sendNotify(call);
    }

    @PermissionCallback
    private void notifyCallback(PluginCall call) {
        if (needNotif()) call.reject("需要通知權限", "NO_NOTIFICATION");
        else sendNotify(call);
    }

    private void sendNotify(PluginCall call) {
        lastNotifyId = GuardianService.postHotspotAlert(getContext(), lastNotifyId, call.getInt("id", 0),
                call.getString("name", "危險路口"), call.getString("level", "low"), call.getInt("meters", 0),
                call.getInt("accidents", 0), call.getString("tip", "請減速並注意左右來車"));
        JSObject r = new JSObject();
        r.put("overlay", android.provider.Settings.canDrawOverlays(getContext()));
        call.resolve(r);
    }

    @PluginMethod
    public void openDirections(PluginCall call) {
        android.net.Uri uri = android.net.Uri.parse(call.getString("url", ""));
        if (!"https".equals(uri.getScheme()) || !"www.google.com".equals(uri.getHost()) ||
                !"/maps/dir/".equals(uri.getPath())) {
            call.reject("路線網址不正確");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
            call.resolve(new JSObject().put("app", "maps"));
        } catch (android.content.ActivityNotFoundException error) {
            call.reject("找不到可開啟 Google 地圖的 App");
        }
    }

    /**
     * 導航護航：打開 Google 地圖導航到終點（mode：foot→步行、bike→自行車、moto→機車、car→開車）。
     * 沒裝 Google 地圖時改用一般地圖連結，讓系統選擇地圖 App。
     */
    @PluginMethod
    public void openNavigation(PluginCall call) {
        Double lat = call.getDouble("lat"), lon = call.getDouble("lon");
        if (lat == null || lon == null) {
            call.reject("缺少終點座標");
            return;
        }
        String m = call.getString("mode", "car");
        String gm = "foot".equals(m) ? "w" : "bike".equals(m) ? "b" : "moto".equals(m) ? "l" : "d";
        Intent i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse("google.navigation:q=" + lat + "," + lon + "&mode=" + gm));
        i.setPackage("com.google.android.apps.maps");
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        JSObject r = new JSObject();
        try {
            getContext().startActivity(i);
            if (Boolean.TRUE.equals(call.getBoolean("simulation", false))) {
                getActivity().runOnUiThread(() -> {
                    GuardianService service = GuardianService.instance;
                    if (service != null) service.setSpeedOverlay(true);
                });
            }
            r.put("app", "google");
        } catch (android.content.ActivityNotFoundException e) {
            Intent g = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse("geo:" + lat + "," + lon + "?q=" + lat + "," + lon));
            g.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(g);
                r.put("app", "other");
            } catch (android.content.ActivityNotFoundException e2) {
                call.reject("手機上沒有地圖 App");
                return;
            }
        }
        call.resolve(r);
    }

    /** 送出一則測試提醒（確認通知、聲音、權限都正常）。 */
    @PluginMethod
    public void testAlert(PluginCall call) {
        if (needNotif()) {
            requestPermissionForAlias("notifications", call, "testCallback");
            return;
        }
        sendTest(call);
    }

    @PermissionCallback
    private void testCallback(PluginCall call) {
        if (needNotif()) call.reject("需要通知權限", "NO_NOTIFICATION");
        else sendTest(call);
    }

    /** 測試提醒：用和實際提醒相同的流程（依設定的提醒方式、聲音、震動）。 */
    private void sendTest(PluginCall call) {
        lastNotifyId = GuardianService.postHotspotAlert(getContext(), lastNotifyId, 0,
                "測試：中正路 / 思源路", "high", 80, 25, "這是測試。接近危險路口時會像這樣提醒。");
        JSObject r = new JSObject();
        r.put("overlay", android.provider.Settings.canDrawOverlays(getContext()));
        call.resolve(r);
    }

    private android.speech.tts.TextToSpeech previewTts;
    private boolean previewTtsReady;
    private android.media.AudioManager previewAudio;
    private android.media.AudioFocusRequest previewFocusRequest;
    private volatile String previewSpeakingId;
    private String pendingPreviewText;
    private Float pendingPreviewVol;

    /** 前景試聽／模擬語音：統一使用導航音訊通道、AudioFocus Ducking、使用者設定音量與 1.22x 語速，立即打斷舊播報。 */
    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "");
        if (text == null || text.trim().isEmpty()) {
            call.resolve();
            return;
        }
        Integer volPct = call.getInt("volume");
        Float vol = volPct != null ? Math.max(20, Math.min(100, volPct)) / 100f : null;
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            GuardianService s = GuardianService.instance;
            if (s != null) {
                s.speakNow(text, vol);
                call.resolve();
                return;
            }
            speakWithPreviewTts(text, vol != null ? vol : GuardianService.voiceVolume(getContext()));
            call.resolve();
        });
    }

    private void speakWithPreviewTts(String text, float volume) {
        if (previewTts == null) {
            pendingPreviewText = text;
            pendingPreviewVol = volume;
            previewTts = new android.speech.tts.TextToSpeech(getContext().getApplicationContext(), status -> {
                if (previewTts == null) return;
                if (status == android.speech.tts.TextToSpeech.SUCCESS) {
                    int r = previewTts.setLanguage(java.util.Locale.TAIWAN);
                    if (r < 0) r = previewTts.setLanguage(java.util.Locale.CHINESE);
                    previewTtsReady = r >= 0;
                    previewTts.setAudioAttributes(new android.media.AudioAttributes.Builder()
                            .setUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH).build());
                    previewTts.setOnUtteranceProgressListener(new android.speech.tts.UtteranceProgressListener() {
                        @Override public void onStart(String id) { }
                        @Override public void onDone(String id) { releasePreviewFocus(id); }
                        @Override public void onError(String id) { releasePreviewFocus(id); }
                        @Override public void onStop(String id, boolean interrupted) { releasePreviewFocus(id); }
                    });
                    if (pendingPreviewText != null && previewTtsReady) {
                        String t = pendingPreviewText;
                        float v = pendingPreviewVol != null ? pendingPreviewVol : GuardianService.voiceVolume(getContext());
                        pendingPreviewText = null;
                        pendingPreviewVol = null;
                        dispatchPreviewSpeak(t, v);
                    }
                }
            });
            return;
        }
        if (previewTtsReady) dispatchPreviewSpeak(text, volume);
        else {
            pendingPreviewText = text;
            pendingPreviewVol = volume;
        }
    }

    private void dispatchPreviewSpeak(String text, float volume) {
        if (previewTts == null || !previewTtsReady) return;
        previewTts.setSpeechRate(GuardianService.SPEECH_RATE);
        Bundle p = new Bundle();
        p.putFloat(android.speech.tts.TextToSpeech.Engine.KEY_PARAM_VOLUME, Math.max(0.2f, Math.min(1.0f, volume)));
        String id = "preview-" + System.currentTimeMillis();
        previewSpeakingId = id;
        requestPreviewFocus();
        if (previewTts.speak(text, android.speech.tts.TextToSpeech.QUEUE_FLUSH, p, id)
                != android.speech.tts.TextToSpeech.SUCCESS) {
            releasePreviewFocus(id);
        }
    }

    @SuppressWarnings("deprecation")
    private void requestPreviewFocus() {
        try {
            if (previewAudio == null) previewAudio = (android.media.AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (previewAudio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (previewFocusRequest == null) {
                    previewFocusRequest = new android.media.AudioFocusRequest.Builder(android.media.AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                            .setAudioAttributes(new android.media.AudioAttributes.Builder()
                                    .setUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH).build())
                            .build();
                }
                previewAudio.requestAudioFocus(previewFocusRequest);
            } else {
                previewAudio.requestAudioFocus(null, android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            }
        } catch (RuntimeException ignored) { }
    }

    @SuppressWarnings("deprecation")
    private void releasePreviewFocus(String id) {
        if (id != null && !id.equals(previewSpeakingId)) return;
        previewSpeakingId = null;
        try {
            if (previewAudio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (previewFocusRequest != null) previewAudio.abandonAudioFocusRequest(previewFocusRequest);
            } else {
                previewAudio.abandonAudioFocus(null);
            }
        } catch (RuntimeException ignored) { }
    }

    @Override
    protected void handleOnDestroy() {
        if (previewTts != null) {
            previewTts.stop();
            previewTts.shutdown();
            previewTts = null;
            previewTtsReady = false;
        }
        releasePreviewFocus(null);
        super.handleOnDestroy();
    }
}
