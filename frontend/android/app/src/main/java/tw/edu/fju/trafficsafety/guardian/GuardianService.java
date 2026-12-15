package tw.edu.fju.trafficsafety.guardian;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.media.AudioAttributes;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import tw.edu.fju.trafficsafety.MainActivity;
import tw.edu.fju.trafficsafety.R;

/**
 * 背景守護模式：前景服務持續取得位置（或沿路線模擬），接近危險路口時用浮動通知＋語音＋震動提醒。
 * 使用者在 App 內開啟（App 在前景時啟動），之後切到 Google 地圖等其他 App 仍會持續運作。
 */
public class GuardianService extends Service {
    static final String TAG = "Guardian";
    static final String CH_STATUS = "guardian_status";
    static final String CH_ALERT = "guardian_alert";
    static final String CH_HISTORY = "guardian_history";
    // Android 8 以上聲音、震動綁在通知頻道上，所以依設定組合各用一個頻道
    static final String CH_ALERT_V = "guardian_alert_vibrate";   // 只震動
    static final String CH_ALERT_S = "guardian_alert_sound";     // 只有聲音
    static final String CH_ALERT_Q = "guardian_alert_quiet";     // 不響不震（仍會跳出橫幅）
    static final int ID_STATUS = 7101;
    static final int ID_ALERT = 7102;
    static final double RELOAD_KM = 1.5;   // 離上次下載中心超過就重新下載附近路口
    static final int RADIUS_M = 3000;      // 每次下載半徑

    /** 讓外掛取得目前狀態（同一個行程內）。 */
    static volatile GuardianService instance;
    static volatile StatusListener listener;

    interface StatusListener {
        void onStatus(JSONObject status);
    }

    private final GuardianEngine engine = new GuardianEngine();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private FusedLocationProviderClient fused;
    private LocationCallback callback;
    private TextToSpeech tts;
    private boolean ttsReady;
    private String server = "";
    private double loadLat = Double.NaN, loadLon = Double.NaN;
    private boolean loading;
    private double lastLat = Double.NaN, lastLon = Double.NaN;
    private long lastStatusAt;
    private String lastAlertText = "";
    private String pendingSpeech;
    private long speechAt, requestedAt;
    private boolean speechInitialized;
    private Location previousFix, possibleJump, displayedFix;
    private int lastAlertId;
    private IslandOverlay island;
    private EscortBubble bubble;   // 導航護航浮動小圖示（有懸浮權限時常駐）
    private boolean elder;

    // 模擬（展示用）：沿路線移動
    static final long SIM_TICK_MS = 500;   // 半秒前進一次，快速模擬時也不會跳過路口的提醒範圍
    private List<double[]> simRoute;
    private double simSpeed = 1.4, simDist;
    private double[] simCum;
    private Runnable simTick;
    private boolean phoneSimulation;
    private int simulationRun;
    // 跨服務重啟也要先退出上一輪模擬，再開啟下一輪。
    private static com.google.android.gms.tasks.Task<Void> mockModeChange =
            com.google.android.gms.tasks.Tasks.forResult(null);
    private String source = "guardian";    // guardian：背景守護；walk：App 內模擬行走切到背景時接手
    private boolean fixedHotspots;          // 使用 App 傳來的路線危險路口，不向伺服器下載

    public static boolean isRunning() {
        return instance != null;
    }

    /** App 是否在前景（外掛在 Activity onResume/onPause 時通知）。前景時藏起浮動小圖示。 */
    static volatile boolean appVisible = true;

    static void setAppVisible(boolean visible) {
        appVisible = visible;
        GuardianService s = instance;
        if (s != null && s.bubble != null) {
            s.bubble.setHidden(visible);
            if (!visible && "bubble".equals(alertPrefs(s).getString("style", "bubble"))) s.bubble.show();
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannels(this);
        island = new IslandOverlay(this);
        bubble = new EscortBubble(this);
        bubble.setHidden(appVisible);
        fused = LocationServices.getFusedLocationProviderClient(this);
        tts = new TextToSpeech(this, status -> {
            if (instance != this || tts == null) return;
            speechInitialized = true;
            if (status == TextToSpeech.SUCCESS) {
                int r = tts.setLanguage(Locale.TAIWAN);
                if (r < 0) r = tts.setLanguage(Locale.CHINESE);
                ttsReady = r >= 0;
                tts.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE) // 會暫時壓低其他 App（如導航）的聲音
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            }
            if (pendingSpeech != null && System.currentTimeMillis() - speechAt < 6000)
                speak(pendingSpeech);
            pendingSpeech = null;
        });
        loadCache();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "stop-mock-navigation".equals(intent.getAction())) {
            if (phoneSimulation) stopSelf();
            return START_NOT_STICKY;
        }
        Notification n = statusNotification("守護中", "正在取得位置…");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(ID_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(ID_STATUS, n);
        }
        SharedPreferences sp = getSharedPreferences("guardian", MODE_PRIVATE);
        if (intent != null) {
            server = intent.getStringExtra("server") != null ? intent.getStringExtra("server") : server;
            engine.setUserMode(intent.getStringExtra("mode"));
            elder = intent.getBooleanExtra("elder", false);
            String sim = intent.getStringExtra("simulate");
            simSpeed = intent.getDoubleExtra("simSpeed", 1.4);
            sp.edit().putString("server", server).putString("mode", engine.getUserMode()).putBoolean("elder", elder).apply();
            source = intent.getStringExtra("source") != null ? intent.getStringExtra("source") : "guardian";
            applyFixedHotspots(intent.getStringExtra("simHotspots"), intent.getStringExtra("simSkip"));
            stopSimulation();
            phoneSimulation = intent.getBooleanExtra("mockLocation", false);
            lastLat = lastLon = Double.NaN;
            previousFix = possibleJump = displayedFix = null;
            engine.resetDirection();
            lastStatusAt = 0;
            if (sim != null && !sim.isEmpty()) {
                if (callback != null) {
                    fused.removeLocationUpdates(callback);
                    callback = null;
                }
                startSimulation(sim, intent.getParcelableExtra("started"));
            } else startLocationUpdates();
        } else {
            // 系統回收後以 START_STICKY 重新建立服務時 intent 為 null（Codex 審查 #1）：
            // 從儲存的設定恢復實際定位守護；展示模擬沒有意義，直接結束，避免顯示「守護中」卻沒有在定位
            if (sp.getBoolean("simulating", false)) {
                if (sp.getBoolean("phoneSimulation", false))
                    mockModeChange = mockModeChange.continueWithTask(task -> fused.setMockMode(false));
                stopSelf();
                return START_NOT_STICKY;
            }
            engine.setUserMode(sp.getString("mode", "auto"));
            elder = sp.getBoolean("elder", false);
            startLocationUpdates();
        }
        // 長輩模式：提醒距離 ×1.3、語音放慢
        applyAlertPrefs();
        if (tts != null) tts.setSpeechRate(elder ? 0.85f : 1.0f);
        sp.edit().putBoolean("simulating", simRoute != null).putBoolean("phoneSimulation", phoneSimulation).apply();
        if ("bubble".equals(alertPrefs(this).getString("style", "bubble"))) bubble.show();
        if (intent != null && !phoneSimulation) {
            android.os.ResultReceiver started = intent.getParcelableExtra("started");
            if (started != null) started.send(callback != null || simRoute != null ? 1 : 0, null);
        }
        publish();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopSimulation();
        if (island != null) island.removeNow();
        if (bubble != null) bubble.remove();
        if (callback != null) fused.removeLocationUpdates(callback);
        if (tts != null) tts.shutdown();
        io.shutdownNow();
        instance = null;
        StatusListener l = listener;
        if (l != null) {
            try {
                l.onStatus(new JSONObject().put("running", false));
            } catch (Exception ignored) {
                // 畫面可能已離開；服務仍需完成停止與資源釋放。
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---------------------------------------------------------------- 定位

    @SuppressLint("MissingPermission") // 外掛啟動服務前已確認定位權限
    private void startLocationUpdates() {
        if (callback != null) fused.removeLocationUpdates(callback);
        LocationRequest req = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000)
                .setMinUpdateIntervalMillis(500).setMinUpdateDistanceMeters(0)
                .setMaxUpdateAgeMillis(0).setWaitForAccurateLocation(false).build();
        callback = new LocationCallback() {
            @Override
            public void onLocationResult(@NonNull LocationResult result) {
                if (callback != this) return;
                Location l = result.getLastLocation();
                if (l == null || !l.hasAccuracy() || l.getAccuracy() > 60) {
                    return;
                }
                long age = android.os.SystemClock.elapsedRealtimeNanos() - l.getElapsedRealtimeNanos();
                if (age < 0 || age > 10_000_000_000L) return;
                if (previousFix != null && l.getElapsedRealtimeNanos() <= previousFix.getElapsedRealtimeNanos()) return;
                if (previousFix != null && improbableJump(previousFix, l)
                        && (possibleJump == null || improbableJump(possibleJump, l))) {
                    possibleJump = l;
                    return;
                }
                previousFix = l;
                possibleJump = null;
                // GPS 靜止時也會晃動。保留上一筆顯示位置，直到位移超過精度容差。
                if (displayedFix == null || l.distanceTo(displayedFix) >=
                        GuardianEngine.movementThreshold(displayedFix.getAccuracy(), l.getAccuracy(), l.hasSpeed() ? l.getSpeed() : -1)) {
                    displayedFix = l;
                }
                onPosition(displayedFix.getLatitude(), displayedFix.getLongitude(), l.hasSpeed() ? l.getSpeed() : -1);
                publish();
            }
        };
        try {
            fused.requestLocationUpdates(req, callback, Looper.getMainLooper());
        } catch (SecurityException e) {
            callback = null;
            Log.w(TAG, "沒有定位權限", e);
            stopSelf();
        }
    }

    private static boolean improbableJump(Location from, Location to) {
        double seconds = (to.getElapsedRealtimeNanos() - from.getElapsedRealtimeNanos()) / 1e9;
        double margin = from.getAccuracy() + to.getAccuracy() + 8;
        return seconds <= 0 || (seconds < 10 && from.distanceTo(to) > margin + 55 * seconds);
    }

    private void onPosition(double lat, double lon, double speed) {
        double fromLat = lastLat, fromLon = lastLon;
        lastLat = lat;
        lastLon = lon;
        maybeReload(lat, lon);
        long now = System.currentTimeMillis();
        if (simRoute != null) {
            double heading = Math.toDegrees(Math.atan2((lon - fromLon) * Math.cos(Math.toRadians(lat)), lat - fromLat));
            GuardianEngine.Alert a = engine.onGps(lat, lon, speed, now, 5, heading, h -> levelPasses(this, h.level));
            if (a != null) alert(a);
        } else checkGps();
        if (now - lastStatusAt > 3000) {
            lastStatusAt = now;
            updateStatus(lat, lon, speed);
        }
    }

    // ---------------------------------------------------------------- 模擬（展示用）

    private void startSimulation(String json, android.os.ResultReceiver started) {
        try {
            JSONArray arr = new JSONArray(json);
            simRoute = new ArrayList<>();
            for (int i = 0; i < arr.length(); i++) {
                JSONArray p = arr.getJSONArray(i);
                simRoute.add(new double[]{p.getDouble(0), p.getDouble(1)});
            }
            if (simRoute.size() < 2) throw new IllegalArgumentException("路線需要至少兩點");
            simCum = new double[simRoute.size()];
            for (int i = 1; i < simRoute.size(); i++) {
                double[] a = simRoute.get(i - 1), b = simRoute.get(i);
                simCum[i] = simCum[i - 1] + GuardianEngine.distance(a[0], a[1], b[0], b[1]);
            }
            if (!(simCum[simCum.length - 1] > 0)) throw new IllegalArgumentException("路線長度必須大於零");
            simDist = 0;
            simTick = new Runnable() {
                @Override public void run() {
                    if (simTick != this || simRoute == null) return;
                    simDist += simSpeed * SIM_TICK_MS / 1000.0;
                    double total = simCum[simCum.length - 1];
                    if (simDist >= total) {
                        double[] end = simRoute.get(simRoute.size() - 1);
                        if (phoneSimulation) {
                            int run = simulationRun;
                            sendMockPosition(end, 0).addOnCompleteListener(task -> {
                                if (simulationRun == run) stopSelf();
                            });
                        }
                        onPosition(end[0], end[1], 0);
                        speak("模擬結束，已抵達目的地");
                        if (!phoneSimulation) stopSelf();
                        return;
                    }
                    double[] p = positionAt(simDist);
                    onPosition(p[0], p[1], simSpeed);
                    if (!phoneSimulation) {
                        main.postDelayed(this, SIM_TICK_MS);
                        return;
                    }
                    int run = simulationRun;
                    sendMockPosition(p, simSpeed).addOnCompleteListener(task -> {
                        if (run != simulationRun) return;
                        if (task.isSuccessful()) main.postDelayed(this, SIM_TICK_MS);
                        else stopSelf();
                    });
                }
            };
            if (!phoneSimulation) {
                main.post(simTick);
                return;
            }
            int run = simulationRun;
            mockModeChange = mockModeChange.continueWithTask(task -> fused.setMockMode(true));
            mockModeChange.continueWithTask(task -> {
                if (!task.isSuccessful() || run != simulationRun) return task;
                return sendMockPosition(simRoute.get(0), 0);
            }).addOnCompleteListener(task -> {
                if (run != simulationRun) return;
                if (!task.isSuccessful()) {
                    if (started != null) started.send(2, null);
                    stopSelf();
                    return;
                }
                NotificationManagerCompat.from(this).notify(ID_STATUS,
                        statusNotification("Google 地圖模擬導航中", "通知列可停止模擬定位"));
                if (started != null) started.send(1, null);
                main.postDelayed(simTick, SIM_TICK_MS);
            });
        } catch (Exception e) {
            Log.w(TAG, "模擬路線格式錯誤", e);
            if (started != null) started.send(0, null);
            stopSelf();
        }
    }

    private com.google.android.gms.tasks.Task<Void> sendMockPosition(double[] point, double speed) {
        Location location = new Location("fused");
        location.setLatitude(point[0]);
        location.setLongitude(point[1]);
        location.setAccuracy(5f);
        location.setSpeed((float) speed);
        location.setTime(System.currentTimeMillis());
        location.setElapsedRealtimeNanos(android.os.SystemClock.elapsedRealtimeNanos());
        return fused.setMockLocation(location);
    }

    private double[] positionAt(double d) {
        int i = 1;
        while (i < simCum.length - 1 && simCum[i] < d) i++;
        double seg = Math.max(1e-6, simCum[i] - simCum[i - 1]);
        double t = Math.max(0, Math.min(1, (d - simCum[i - 1]) / seg));
        double[] a = simRoute.get(i - 1), b = simRoute.get(i);
        return new double[]{a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t};
    }

    private void stopSimulation() {
        simulationRun++;
        if (phoneSimulation) {
            phoneSimulation = false;
            mockModeChange = mockModeChange.continueWithTask(task -> fused.setMockMode(false));
        }
        if (simTick != null) main.removeCallbacks(simTick);
        simTick = null;
        simRoute = null;
    }

    // ---------------------------------------------------------------- 危險路口資料（伺服器＋快取）

    /** App 內模擬行走交給背景時：用同一組路線危險路口，已提醒過的不再提醒。 */
    private void applyFixedHotspots(String json, String skipJson) {
        boolean was = fixedHotspots;
        fixedHotspots = false;
        if (json != null && !json.isEmpty()) {
            try {
                engine.setHotspots(parse(new JSONArray(json)));
                fixedHotspots = true;
                if (skipJson != null) {
                    JSONArray skip = new JSONArray(skipJson);
                    long now = System.currentTimeMillis();
                    for (int i = 0; i < skip.length(); i++) engine.markAlerted(skip.getInt(i), now);
                }
                return;
            } catch (Exception e) {
                Log.w(TAG, "路線危險路口格式錯誤，改用伺服器資料", e);
            }
        }
        if (was) { // 從模擬行走切回一般守護：恢復快取並重新下載附近路口
            loadLat = Double.NaN;
            loadCache();
        }
    }

    private void checkGps() {
        Location l = previousFix;
        if (l == null || instance != this || simRoute != null ||
                android.os.SystemClock.elapsedRealtimeNanos() - l.getElapsedRealtimeNanos() > 5_000_000_000L) return;
        GuardianEngine.Alert a = engine.onGps(lastLat, lastLon,
                l.hasSpeed() ? l.getSpeed() : -1, System.currentTimeMillis(), l.getAccuracy(),
                l.hasBearing() ? l.getBearing() : Double.NaN, h -> levelPasses(this, h.level));
        if (a != null) alert(a);
    }

    private void maybeReload(double lat, double lon) {
        if (loading || server.isEmpty() || fixedHotspots) return;
        boolean far = Double.isNaN(loadLat) || GuardianEngine.distance(lat, lon, loadLat, loadLon) > RELOAD_KM * 1000;
        long now = System.currentTimeMillis();
        if ((!far && now - requestedAt < 60000) || now - requestedAt < 5000) return;
        requestedAt = now;
        loading = true;
        io.execute(() -> {
            try {
                // 守護需要完整的附近候選，不能只取全區事故數前 200 名，否則眼前的路口也可能漏掉。
                URL url = new URL(server + "/api/hotspots/near?lat=" + lat + "&lon=" + lon + "&radius=" + RADIUS_M + "&complete=true");
                HttpURLConnection c = (HttpURLConnection) url.openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
                JSONArray arr = new JSONObject(sb.toString()).getJSONArray("hotspots");
                List<GuardianEngine.Hotspot> nearby = parse(arr);
                main.post(() -> {
                    if (instance != this || fixedHotspots) return;
                    engine.setHotspots(nearby);
                    loadLat = lat;
                    loadLon = lon;
                    getSharedPreferences("guardian", MODE_PRIVATE).edit().putString("cache", arr.toString()).apply();
                    checkGps();
                });
            } catch (Exception e) {
                Log.w(TAG, "下載危險路口失敗，使用快取", e);
            } finally {
                main.post(() -> loading = false);
            }
        });
    }

    private void loadCache() {
        SharedPreferences sp = getSharedPreferences("guardian", MODE_PRIVATE);
        server = sp.getString("server", "");
        try {
            String c = sp.getString("cache", null);
            if (c != null) engine.setHotspots(parse(new JSONArray(c)));
        } catch (Exception ignored) { }
    }

    private static List<GuardianEngine.Hotspot> parse(JSONArray arr) throws Exception {
        List<GuardianEngine.Hotspot> list = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.getJSONObject(i);
            list.add(new GuardianEngine.Hotspot(o.getInt("id"), o.getString("name"), o.getDouble("lat"), o.getDouble("lon"),
                    o.optString("level", "low"), o.optInt("accident_count", 0)));
        }
        return list;
    }

    // ---------------------------------------------------------------- 提醒

    private void alert(GuardianEngine.Alert a) {
        GuardianEngine.Hotspot h = a.hotspot;
        if (!levelPasses(this, h.level)) return; // 設定只提醒較高風險
        int meters = (int) Math.round(a.distance / 10.0) * 10;
        String tip = "car".equals(a.mode) ? "請減速，注意轉彎車與機車" : "bike".equals(a.mode) ? "請減速，注意左右來車與開車門" : "過馬路前左右看，別低頭看手機";
        lastAlertText = h.name + "（" + meters + " m）";
        lastAlertId = postHotspotAlert(this, island, lastAlertId, h.id, h.name, h.level, meters, h.accidents, tip);
        bubble.alert(meters, h.level);
        // 語音也要短：騎車、開車時只需要知道「多遠、多危險」
        speak("注意，前方" + meters + "公尺，" + headline(h.level).replace("前方", ""));
        publish();
    }

    /** 「前方高風險路口」「前方中風險路口」「前方注意路口」 */
    static String headline(String level) {
        return "high".equals(level) ? "前方高風險路口" : "medium".equals(level) ? "前方中風險路口" : "前方注意路口";
    }

    /**
     * 危險路口提醒的文字（背景守護、App 內模擬行走、測試提醒共用）。
     * 畫面上只放「風險等級＋距離」，路名與事故數只在通知欄展開時看得到（使用者回饋：導航中只能瞄一眼）。
     */
    static int postHotspotAlert(Context ctx, IslandOverlay island, int prevId, int hotspotId, String name, String level,
                                int meters, int accidents, String tip) {
        String head = headline(level);
        String dist = meters + " 公尺";
        String detail = name + "・歷史事故 " + accidents + " 件\n" + tip;
        return postAlert(ctx, island, prevId, hotspotId, head + "・" + dist, name, detail, level, head, dist);
    }

    /**
     * 跳出危險路口提醒（背景守護與 App 內模擬行走共用）：系統通知＋靈動島＋震動。
     * 有靈動島時由它負責畫面提醒，系統通知改為靜音紀錄（避免兩個提醒互相遮擋）；震動由 App 自己發出。
     * 回傳這次使用的通知編號（下次提醒時先取消它）。
     */
    static int postAlert(Context ctx, IslandOverlay island, int prevId, int hotspotId, String title, String text,
                         String bigText, String level, String islandTitle, String islandSub) {
        // 設定頁「危險通知」：提醒方式（靈動島／兩者／只用橫幅）、聲音、震動
        SharedPreferences ap = alertPrefs(ctx);
        String style = ap.getString("style", "bubble"); // bubble：小球旁邊（預設）、island：螢幕上方、both、banner
        boolean vib = ap.getBoolean("vibrate", true), snd = ap.getBoolean("sound", true);
        boolean useIsland = IslandOverlay.allowed(ctx) && !"banner".equals(style);
        boolean banner = !useIsland || "both".equals(style);
        if (useIsland && !banner && vib) vibrate(ctx); // 只用靈動島時由 App 自己震動；有橫幅時由頻道震動
        if (useIsland && !banner && snd) playSound(ctx); // 只用靈動島時通知是靜音紀錄，提示音由 App 自己播（Codex 審查）
        String channel = !banner ? CH_HISTORY : snd && vib ? CH_ALERT : vib ? CH_ALERT_V : snd ? CH_ALERT_S : CH_ALERT_Q;
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channel)
                .setSmallIcon(R.drawable.ic_stat_guardian)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(bigText + "\n依官方歷史事故統計提醒注意，不保證路況安全"))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setColor(0xFFFF3B30)
                .setVibrate(vib ? new long[]{0, 350, 150, 350} : null)
                .setOnlyAlertOnce(true)
                .setSilent(!banner || (!snd && !vib))
                .setAutoCancel(true)
                .setTimeoutAfter(20000)
                // 指定獨立群組：避免被系統和常駐通知自動合併（合併後會降成低重要性、不會彈出橫幅）
                .setGroup("guardian_alert_" + hotspotId)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_ALL)
                .setContentIntent(openApp(ctx));
        int id = ID_ALERT + 1 + Math.floorMod(hotspotId, 5000); // 每個路口用不同編號，才會被當成新的提醒彈出
        try {
            NotificationManagerCompat nm = NotificationManagerCompat.from(ctx);
            if (prevId != 0) nm.cancel(prevId);
            nm.notify(id, b.build());
        } catch (SecurityException e) {
            Log.w(TAG, "沒有通知權限", e);
        }
        // 靈動島懸浮提醒（有「顯示在其他應用程式上層」權限時）
        int color = "high".equals(level) ? 0xFFFF3B30 : "medium".equals(level) ? 0xFFFF9500 : 0xFFF5B800;
        if (useIsland) {
            // 「小球旁邊」：有護航小球（守護中、離開 App）時從小球旁邊彈出；沒有小球時改用螢幕上方的靈動島
            boolean tipped = "bubble".equals(style) && showBubbleTip(islandTitle, islandSub, color, 4500);
            if (!tipped) island.show(islandTitle, islandSub, color, 4500); // 短暫出現，少擋導航提示
        }
        return id;
    }

    /** 在護航小球旁邊彈出提醒；沒有可用的小球時回傳 false。 */
    static boolean showBubbleTip(String title, String sub, int color, long ms) {
        GuardianService s = instance;
        if (s == null || s.bubble == null || !s.bubble.canShowTip()) return false;
        s.bubble.showTip(title, sub, color, ms);
        return true;
    }

    static SharedPreferences alertPrefs(Context ctx) {
        return ctx.getSharedPreferences("alerts", Context.MODE_PRIVATE);
    }

    private static final java.util.List<String> LEVELS = java.util.Arrays.asList("low", "medium", "high");

    /** 設定的「提醒等級」：低於它的路口不提醒。 */
    static boolean levelPasses(Context ctx, String level) {
        int min = LEVELS.indexOf(alertPrefs(ctx).getString("level", "low"));
        return Math.max(0, LEVELS.indexOf(level)) >= Math.max(0, min);
    }

    /** 提醒距離倍數＝長輩模式（1.3）× 設定的「提醒時機」。設定變更時由外掛呼叫。 */
    void applyAlertPrefs() {
        engine.setRadiusScale((elder ? 1.3 : 1.0) * alertPrefs(this).getFloat("distance", 1f));
    }

    /** 播放系統通知音（導航提示用途，會暫時壓低音樂）；手機靜音／勿擾時由系統決定是否發聲。 */
    private static void playSound(Context ctx) {
        try {
            android.media.Ringtone r = android.media.RingtoneManager.getRingtone(ctx,
                    android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION));
            if (r == null) return;
            if (Build.VERSION.SDK_INT >= 21) {
                r.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            }
            r.play();
        } catch (RuntimeException ignored) { /* 沒有音效裝置 */ }
    }

    @SuppressWarnings("deprecation")
    private static void vibrate(Context ctx) {
        long[] pattern = {0, 350, 150, 350};
        try {
            android.os.Vibrator v = Build.VERSION.SDK_INT >= 31
                    ? ((android.os.VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE)).getDefaultVibrator()
                    : (android.os.Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (v == null || !v.hasVibrator()) return; // 平板常沒有震動馬達
            if (Build.VERSION.SDK_INT >= 26) {
                v.vibrate(android.os.VibrationEffect.createWaveform(pattern, -1));
            } else {
                v.vibrate(pattern, -1); // Android 7（API 24–25）沒有 VibrationEffect（Codex 審查 #3）
            }
        } catch (RuntimeException ignored) { /* 震動失敗不影響其他提醒 */ }
    }

    private void speak(String s) {
        if (!alertPrefs(this).getBoolean("voice", true)) return; // 設定關閉語音播報
        if (!speechInitialized) {
            pendingSpeech = s;
            speechAt = System.currentTimeMillis();
            return;
        }
        if (tts != null && ttsReady) {
            tts.setSpeechRate(elder ? 0.85f : 1.0f); // TTS 初始化完成後才會生效，所以每次播報前設定
            Bundle p = new Bundle();
            if (tts.speak(s, TextToSpeech.QUEUE_FLUSH, p, "guardian-" + System.currentTimeMillis())
                    == TextToSpeech.SUCCESS) return;
        }
        android.widget.Toast.makeText(this, "無法播報，請檢查中文語音引擎", android.widget.Toast.LENGTH_SHORT).show();
    }

    // ---------------------------------------------------------------- 狀態列與狀態回報

    private void updateStatus(double lat, double lon, double speed) {
        String mode = engine.effectiveMode(speed);
        String modeText = "transit".equals(mode) ? "搭乘大眾運輸（暫停提醒）" : "car".equals(mode) ? "開車" : "bike".equals(mode) ? "騎車" : "步行";
        Object[] nb = engine.nearest(lat, lon);
        if (nb == null) bubble.update(-1, "low");
        else bubble.update((int) Math.round((double) nb[1]), ((GuardianEngine.Hotspot) nb[0]).level);
        String body = nb == null ? "附近沒有危險路口資料" :
                "最近：" + ((GuardianEngine.Hotspot) nb[0]).name + "（" + Math.round((double) nb[1]) + " 公尺）";
        try {
            String head = phoneSimulation ? "Google 地圖模擬導航中" : "walk".equals(source) ? "模擬" + modeText + "中（背景執行）" : "守護中・" + modeText + (simRoute != null ? "（展示模擬）" : "");
            NotificationManagerCompat.from(this).notify(ID_STATUS, statusNotification(head, body));
        } catch (SecurityException ignored) { }
        publish();
    }

    private Notification statusNotification(String title, String text) {
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CH_STATUS)
                .setSmallIcon(R.drawable.ic_stat_guardian)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setGroup("guardian_status")
                .setColor(0xFF0A84FF)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(openApp(this));
        if (phoneSimulation) {
            Intent stop = new Intent(this, GuardianService.class).setAction("stop-mock-navigation");
            PendingIntent action = PendingIntent.getService(this, 207, stop, PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(R.drawable.ic_stat_guardian, "停止模擬定位", action);
        }
        return builder.build();
    }

    static PendingIntent openApp(Context ctx) {
        Intent i = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(ctx, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    JSONObject status() {
        JSONObject o = new JSONObject();
        try {
            o.put("running", true).put("mode", engine.getUserMode()).put("simulating", simRoute != null)
                    .put("hotspots", engine.size()).put("lastAlert", lastAlertText).put("source", source);
            if (simRoute != null) o.put("simDist", simDist); // App 回到前景時，模擬行走從這裡接續
            if (!Double.isNaN(lastLat)) {
                o.put("lat", lastLat).put("lon", lastLon);
                if (simRoute == null && previousFix != null) {
                    o.put("fixTime", previousFix.getTime()).put("accuracy", previousFix.getAccuracy());
                }
                Object[] nb = engine.nearest(lastLat, lastLon);
                if (nb != null) o.put("nearest", ((GuardianEngine.Hotspot) nb[0]).name).put("nearestM", Math.round((double) nb[1]));
            }
        } catch (Exception ignored) { }
        return o;
    }

    private void publish() {
        StatusListener l = listener;
        if (l != null) l.onStatus(status());
    }

    static void createChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        NotificationChannel s = new NotificationChannel(CH_STATUS, "守護模式狀態", NotificationManager.IMPORTANCE_LOW);
        s.setDescription("背景守護模式執行中的常駐通知");
        NotificationChannel a = new NotificationChannel(CH_ALERT, "危險路口提醒", NotificationManager.IMPORTANCE_HIGH);
        a.setDescription("接近危險路口時跳出提醒");
        a.enableVibration(true);
        a.setVibrationPattern(new long[]{0, 350, 150, 350});
        NotificationChannel hist = new NotificationChannel(CH_HISTORY, "提醒紀錄（靈動島開啟時）", NotificationManager.IMPORTANCE_LOW);
        hist.setDescription("已用靈動島提醒時，通知欄只留下靜音紀錄");
        NotificationChannel v = new NotificationChannel(CH_ALERT_V, "危險路口提醒（只震動）", NotificationManager.IMPORTANCE_HIGH);
        v.setSound(null, null);
        v.enableVibration(true);
        v.setVibrationPattern(new long[]{0, 350, 150, 350});
        NotificationChannel snd = new NotificationChannel(CH_ALERT_S, "危險路口提醒（只有聲音）", NotificationManager.IMPORTANCE_HIGH);
        snd.enableVibration(false);
        NotificationChannel q = new NotificationChannel(CH_ALERT_Q, "危險路口提醒（靜音）", NotificationManager.IMPORTANCE_HIGH);
        q.setSound(null, null);
        q.enableVibration(false);
        nm.createNotificationChannel(s);
        nm.createNotificationChannel(a);
        nm.createNotificationChannel(hist);
        nm.createNotificationChannel(v);
        nm.createNotificationChannel(snd);
        nm.createNotificationChannel(q);
    }
}
