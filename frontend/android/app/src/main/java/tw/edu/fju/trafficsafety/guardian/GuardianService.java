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
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.speech.tts.UtteranceProgressListener;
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

import com.google.android.gms.location.CurrentLocationRequest;
import com.google.android.gms.location.FusedLocationProviderClient;
import androidx.core.location.LocationCompat;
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
    private final GuardianEngine.MotionWindow motion = new GuardianEngine.MotionWindow();
    private Location previousFix, possibleJump, displayedFix, precedingFix;
    private int lastAlertId;
    private EscortBubble bubble;   // 導航護航浮動小圖示（有懸浮權限時常駐）

    // 模擬（展示用）：沿路線移動
    static final long SIM_TICK_MS = 250;   // 4 Hz 高頻模擬，確保定位精準、不跳過路口或延遲「通過」
    static final float SPEECH_RATE = 1.22f; // 俐落語速：確保預警在進入路口前完整播完
    private List<double[]> simRoute;
    private double simSpeed = 1.4, simDist;
    private double[] simCum;
    private Runnable simTick;
    private boolean phoneSimulation;
    private PhoneMockLocation phoneMock;
    private boolean restoringPhoneLocation;
    private static volatile JSONObject lastPhoneRestore;
    private static long lastPhoneRestoreAt;
    private int mockFixCount, fusedFixCount;
    private GuardianEngine.SimulationClock clock;
    private Location movementCandidate;
    private int movementCount;
    private LocationCallback mockObserver;
    private int confirmedFixes;
    private long lastConfirmation;
    private boolean fusedFixPending;
    private int fusedFixSequence;
    private android.os.PowerManager.WakeLock simulationWakeLock;
    private Location lastMockFix;
    private int simulationRun;
    // 跨服務重啟也要先退出上一輪模擬，再開啟下一輪。
    private static com.google.android.gms.tasks.Task<Void> mockModeChange =
            com.google.android.gms.tasks.Tasks.forResult(null);
    private String source = "guardian";    // guardian：背景守護；walk：App 內模擬行走切到背景時接手
    private boolean fixedHotspots;          // 使用 App 傳來的路線危險路口，不向伺服器下載
    private boolean loadFailed;             // 最近一次下載附近路口失敗（介面顯示警告）
    static final int MIN_GUARDIAN_ACCIDENTS = 3; // 和地圖／導航一致：至少 3 件事故才提醒
    private AudioManager audio;
    private AudioFocusRequest focusRequest;
    private volatile String speakingId;
    private volatile long speechRequestedAt;

    public static boolean isRunning() {
        return instance != null;
    }

    /** App 是否在前景（外掛在 Activity onResume/onPause 時通知）。前景時藏起浮動小圖示。 */
    static volatile boolean appVisible = true;

    static void setAppVisible(boolean visible) {
        appVisible = visible;
        GuardianService s = instance;
        if (s != null && s.bubble != null) {
            s.setSpeedOverlay(s.mapsSimulation);
            s.bubble.setHidden(visible);
            if (!visible && "bubble".equals(alertPrefs(s).getString("style", "bubble"))) {
                s.bubble.show();
                if (!Double.isNaN(s.lastLat) && !Double.isNaN(s.lastLon)) {
                    Object[] nb = s.engine.nearest(s.lastLat, s.lastLon);
                    if (nb == null) s.bubble.update(-1, "low");
                    else s.bubble.update((int) Math.round((double) nb[1]), ((GuardianEngine.Hotspot) nb[0]).level);
                }
            }
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannels(this);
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
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE) // 搭配音訊焦點暫時壓低音樂
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String id) {
                        if (id.equals(speakingId) && speechRequestedAt > 0)
                            engine.recordSpeechDelay(android.os.SystemClock.elapsedRealtime() - speechRequestedAt);
                    }
                    @Override public void onDone(String id) { releaseSpeechFocus(id); }
                    @Override public void onError(String id) { releaseSpeechFocus(id); }
                    @Override public void onStop(String id, boolean interrupted) { releaseSpeechFocus(id); }
                });
            }
            if (pendingSpeech != null && System.currentTimeMillis() - speechAt < 1000)
                speak(pendingSpeech);
            pendingSpeech = null;
        });
        loadCache();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "stop-mock-navigation".equals(intent.getAction())) {
            if (phoneSimulation) finishPhoneSimulation();
            return START_NOT_STICKY;
        }
        Notification n = statusNotification("守護中", "正在取得位置…");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(ID_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(ID_STATUS, n);
        }
        SharedPreferences sp = getSharedPreferences("guardian", MODE_PRIVATE);
        main.removeCallbacks(approachCheck);
        if (intent != null) {
            lastPhoneRestore = null;
            restoringPhoneLocation = false;
            clearPhoneCheckpoint();
            engine.resetAlerts(); // 每次重新開始都可再提醒同一路口（現場重跑不漏報）
            server = intent.getStringExtra("server") != null ? intent.getStringExtra("server") : server;
            engine.setUserMode(intent.getStringExtra("mode"));
            String sim = intent.getStringExtra("simulate");
            simSpeed = intent.getDoubleExtra("simSpeed", 1.4);
            sp.edit().putString("server", server).putString("mode", engine.getUserMode()).apply();
            source = intent.getStringExtra("source") != null ? intent.getStringExtra("source") : "guardian";
            setRouteFilter(intent.getStringExtra("routeIds"));
            applyFixedHotspots(intent.getStringExtra("simHotspots"), intent.getStringExtra("simSkip"));
            stopSimulation();
            phoneSimulation = intent.getBooleanExtra("mockLocation", false);
            lastLat = lastLon = Double.NaN;
            motion.reset();
            precedingFix = previousFix = possibleJump = displayedFix = movementCandidate = null;
            movementCount = 0;
            engine.resetDirection();
            lastStatusAt = 0;
            if (sim != null && !sim.isEmpty()) {
                if (callback != null) {
                    fused.removeLocationUpdates(callback);
                    callback = null;
                }
                startSimulation(sim, intent.getParcelableExtra("started"), 0);
            } else {
                // 離開系統模擬後，先等 Play 服務退出 mock mode 再監聽實際位置。
                int run = simulationRun;
                mockModeChange.addOnCompleteListener(task -> {
                    if (instance != this || run != simulationRun) return;
                    if (!task.isSuccessful()) Log.w(TAG, "模擬模式已由系統清除或權限已變更", task.getException());
                    startLocationUpdates();
                    android.os.ResultReceiver started = intent.getParcelableExtra("started");
                    if (started != null) started.send(callback != null ? 1 : 0, null);
                });
            }
        } else {
            // 系統回收後以 START_STICKY 重新建立服務時 intent 為 null（Codex 審查 #1）：
            // 從儲存的設定恢復實際定位守護；展示模擬沒有意義，直接結束，避免顯示「守護中」卻沒有在定位
            server = sp.getString("server", "");
            engine.setUserMode(sp.getString("mode", "auto"));
            if (sp.getBoolean("simulating", false)) {
                if (!sp.getBoolean("phoneSimulation", false)) {
                    stopSelf();
                    return START_NOT_STICKY;
                }
                new PhoneMockLocation(this).recover();
                phoneSimulation = true;
                String route = sp.getString("mockRoute", "");
                long elapsed = android.os.SystemClock.elapsedRealtime() - sp.getLong("mockStarted", -1);
                if (route.isEmpty() || elapsed < 0 || elapsed > 7200000) {
                    finishPhoneSimulation();
                    return START_NOT_STICKY;
                }
                source = "mock-navigation";
                simSpeed = sp.getFloat("mockSpeed", 1.4f);
                startSimulation(route, null, elapsed);
            } else startLocationUpdates();
        }
        applyAlertPrefs();
        if (tts != null) tts.setSpeechRate(SPEECH_RATE);
        sp.edit().putBoolean("simulating", simRoute != null).putBoolean("phoneSimulation", phoneSimulation).apply();
        if ("bubble".equals(alertPrefs(this).getString("style", "bubble"))) bubble.show();
        if (intent != null && simRoute != null && !phoneSimulation) {
            android.os.ResultReceiver started = intent.getParcelableExtra("started");
            if (started != null) started.send(callback != null || simRoute != null ? 1 : 0, null);
        }
        publish();
        return START_NOT_STICKY;
    }

    /** 使用者從最近應用程式清單滑掉有路安時，立即徹底結束模擬、守護、所有懸浮球與服務（按 Home 切背景不會觸發此回呼）。 */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        shutdownCompletely();
        super.onTaskRemoved(rootIntent);
    }

    /** 從 Google 地圖綠色懸浮球點擊「結束」：立即完整結束模擬並清理所有資源與同步前端狀態。 */
    void stopSimulationFromBubble() {
        shutdownCompletely();
    }

    /** 100% 徹底關閉：停止模擬與真實定位、移除所有懸浮球、撤除 Mock GPS、中斷語音並釋放音訊焦點、清除全部通知並結束前景服務。 */
    void shutdownCompletely() {
        Runnable action = () -> {
            main.removeCallbacksAndMessages(null);
            restoringPhoneLocation = false;
            lastPhoneRestore = null;
            clearPhoneCheckpoint();
            getSharedPreferences("guardian", MODE_PRIVATE).edit()
                    .putBoolean("simulating", false).putBoolean("phoneSimulation", false).apply();
            stopSimulation();
            try {
                new PhoneMockLocation(this).recover();
            } catch (Exception ignored) { }
            if (rateBubble != null) {
                rateBubble.hide();
                rateBubble = null;
            }
            if (bubble != null) bubble.remove();
            if (callback != null) {
                fused.removeLocationUpdates(callback);
                callback = null;
            }
            if (tts != null) tts.stop();
            pendingSpeech = null;
            speakingId = null;
            abandonSpeechFocus();
            try {
                NotificationManagerCompat nm = NotificationManagerCompat.from(this);
                nm.cancel(ID_STATUS);
                if (lastAlertId != 0) nm.cancel(lastAlertId);
                nm.cancelAll();
            } catch (Exception ignored) { }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE);
                else stopForeground(true);
            } catch (Exception ignored) { }
            StatusListener currentListener = listener;
            if (currentListener != null) {
                try { currentListener.onStatus(idleStatus()); } catch (Exception ignored) { }
            }
            stopSelf();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) action.run();
        else main.post(action);
    }

    @Override
    public void onDestroy() {
        main.removeCallbacksAndMessages(null);
        stopSimulation();
        if (rateBubble != null) {
            rateBubble.hide();
            rateBubble = null;
        }
        if (bubble != null) bubble.remove();
        if (callback != null) {
            fused.removeLocationUpdates(callback);
            callback = null;
        }
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        pendingSpeech = null;
        speakingId = null;
        abandonSpeechFocus();
        try {
            NotificationManagerCompat nm = NotificationManagerCompat.from(this);
            nm.cancel(ID_STATUS);
            if (lastAlertId != 0) nm.cancel(lastAlertId);
        } catch (Exception ignored) { }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Exception ignored) { }
        io.shutdownNow();
        instance = null;
        StatusListener l = listener;
        if (l != null) {
            try {
                l.onStatus(idleStatus());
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
        LocationRequest req = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 300)
                .setMinUpdateIntervalMillis(200).setMaxUpdateDelayMillis(0).setMinUpdateDistanceMeters(0)
                .setMaxUpdateAgeMillis(0).setWaitForAccurateLocation(false).build();
        callback = new LocationCallback() {
            @Override
            public void onLocationResult(@NonNull LocationResult result) {
                if (callback != this) return;
                Location l = result.getLastLocation();
                if (l == null || LocationCompat.isMock(l) || !l.hasAccuracy() || l.getAccuracy() > 60) {
                    motion.reset();
                    main.removeCallbacks(approachCheck);
                    return;
                }
                long age = android.os.SystemClock.elapsedRealtimeNanos() - l.getElapsedRealtimeNanos();
                if (age < 0 || age > 1_500_000_000L) return;
                if (previousFix != null && l.getElapsedRealtimeNanos() <= previousFix.getElapsedRealtimeNanos()) return;
                // 重複或過期回呼不能取消仍有效的短計時器。
                main.removeCallbacks(approachCheck);
                if (previousFix != null && improbableJump(previousFix, l)
                        && (possibleJump == null || improbableJump(possibleJump, l))) {
                    possibleJump = l;
                    return;
                }
                precedingFix = possibleJump == null ? previousFix : null;
                previousFix = l;
                possibleJump = null;
                if (displayedFix == null || l.getAccuracy() + 8f < displayedFix.getAccuracy()) {
                    displayedFix = l;
                    movementCandidate = null;
                    movementCount = 0;
                }
                double speed = l.hasSpeed() ? l.getSpeed() : -1;
                if (precedingFix == null) motion.reset();
                motion.add(l.getElapsedRealtimeNanos() / 1_000_000L, speed,
                        reliableBearing(l) ? l.getBearing() : Double.NaN, l.getAccuracy(),
                        precedingFix == null ? 0 : precedingFix.distanceTo(l));
                double metres = l.distanceTo(displayedFix);
                if (consistentMotion(l) && l.getAccuracy() <= 15 && metres >= 1) {
                    displayedFix = l;
                    movementCandidate = null;
                    movementCount = 0;
                } else if (metres < GuardianEngine.movementThreshold(displayedFix.getAccuracy(), l.getAccuracy(), speed)) {
                    movementCount = 0;
                    movementCandidate = null;
                } else {
                    if (movementCandidate == null || l.distanceTo(movementCandidate) > Math.max(10, l.getAccuracy()))
                        movementCount = 0;
                    movementCandidate = l;
                    if (GuardianEngine.acceptMovement(metres, displayedFix.getAccuracy(), l.getAccuracy(), speed, ++movementCount)) {
                        displayedFix = l;
                        movementCandidate = null;
                        movementCount = 0;
                    }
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
        onPosition(lat, lon, speed, Double.NaN);
    }

    private void onPosition(double lat, double lon, double speed, double routeHeading) {
        double fromLat = lastLat, fromLon = lastLon;
        lastLat = lat;
        lastLon = lon;
        maybeReload(lat, lon);
        long now = System.currentTimeMillis();
        if (simRoute != null) {
            boolean reversing = clock != null && clock.reverse;
            if (!reversing && speed > 0) {
                double heading = Double.isFinite(routeHeading) ? routeHeading
                        : Math.toDegrees(Math.atan2((lon - fromLon) * Math.cos(Math.toRadians(lat)), lat - fromLat));
                GuardianEngine.Alert a = engine.onGps(lat, lon, speed, now, 5, heading, h -> levelPasses(this, h.level));
                if (a != null) alert(a);
            }
        } else checkGps();
        if (now - lastStatusAt > 3000) {
            lastStatusAt = now;
            updateStatus(lat, lon, speed);
        }
    }

    // ---------------------------------------------------------------- 模擬（展示用）

    private void startSimulation(String json, android.os.ResultReceiver started, long elapsed) {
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
            clock = new GuardianEngine.SimulationClock();
            clock.speed = simSpeed;
            if (started == null && phoneSimulation) {
                SharedPreferences prefs = getSharedPreferences("guardian", MODE_PRIVATE);
                clock.metres = prefs.getFloat("mockBase", 0);
                clock.paused = prefs.getBoolean("mockPaused", false);
                clock.reverse = prefs.getBoolean("mockReversed", false);
            }
            simDist = Math.max(0, Math.min(simCum[simCum.length - 1], clock.distance(elapsed)));
            simTick = new Runnable() {
                @Override public void run() {
                    if (simTick != this || simRoute == null) return;
                    double total = simCum[simCum.length - 1];
                    long nowMono = android.os.SystemClock.elapsedRealtime();
                    if (phoneSimulation) {
                        simDist = clock.distance(nowMono);
                    } else {
                        simDist += simSpeed * SIM_TICK_MS / 1000.0;
                    }
                    if (phoneSimulation && clock.reverse && simDist <= 0) {
                        simDist = 0;
                        clock.change(nowMono, simSpeed, true, false);
                        clock.metres = 0;
                        engine.resetAlerts();
                        engine.resetDirection();
                        saveClock();
                        if (rateBubble != null) rateBubble.refresh();
                        publish();
                    }
                    boolean arrived = !(phoneSimulation && clock.reverse) && simDist >= total;
                    simDist = Math.max(0, Math.min(total, simDist));
                    double[] point = positionAt(simDist);
                    float bearing = GuardianEngine.routeBearing(simRoute, simCum, simDist, phoneSimulation && clock.reverse);
                    double effectiveSpeed = arrived || (phoneSimulation && clock.paused) ? 0 : simSpeed;
                    if (phoneSimulation) {
                        try {
                            Location fix = makeMockFix(point, effectiveSpeed, bearing);
                            phoneMock.send(fix);
                            mockFixCount++;
                            sendFusedInBackground(fix);
                        } catch (IllegalArgumentException | SecurityException error) {
                            Log.w(TAG, "Android 測試定位已中斷", error);
                            finishPhoneSimulation();
                            return;
                        }
                    }
                    onPosition(point[0], point[1], effectiveSpeed, bearing);
                    if (phoneSimulation && appVisible) publish();
                    if (arrived) {
                        speak("模擬結束，已抵達目的地");
                        if (phoneSimulation) finishPhoneSimulation();
                        else stopSelf();
                    } else main.postDelayed(this, SIM_TICK_MS);
                }
            };
            if (!phoneSimulation) {
                main.post(simTick);
                return;
            }
            int run = simulationRun;
            phoneMock = new PhoneMockLocation(this);
            phoneMock.start();
            mockFixCount = fusedFixCount = 0;
            fusedFixPending = false;
            lastMockFix = null;
            mockModeChange = mockModeChange.continueWithTask(task -> fused.setMockMode(true));
            mockModeChange.continueWithTask(task -> {
                if (!task.isSuccessful() || run != simulationRun) return task;
                float initialBearing = GuardianEngine.routeBearing(simRoute, simCum, simDist, clock.reverse);
                Location fix = makeMockFix(positionAt(simDist), 0, initialBearing);
                phoneMock.send(fix);
                mockFixCount++;
                return fused.setMockLocation(fix);
            }).addOnCompleteListener(task -> {
                if (run != simulationRun) return;
                if (!task.isSuccessful()) {
                    if (started != null) started.send(2, null);
                    stopSelf();
                    return;
                }
                fusedFixCount++;
                clock.anchor = android.os.SystemClock.elapsedRealtime() - elapsed;
                getSharedPreferences("guardian", MODE_PRIVATE).edit().putString("mockRoute", json).apply();
                saveClock();
                observeMockFixes();
                keepSimulationAwake();
                NotificationManagerCompat.from(this).notify(ID_STATUS,
                        statusNotification("Google 地圖模擬導航中", "通知列可停止模擬定位"));
                if (started != null) started.send(1, null);
                main.postDelayed(simTick, SIM_TICK_MS);
            });
        } catch (Exception e) {
            Log.w(TAG, "模擬路線格式錯誤", e);
            if (started != null) started.send(e instanceof SecurityException ? 2 : 0, null);
            stopSelf();
        }
    }

    private Location makeMockFix(double[] point, double speed, float bearing) {
        Location location = new Location("fused");
        location.setLatitude(point[0]);
        location.setLongitude(point[1]);
        location.setAccuracy(5f);
        // 步行模擬速度較慢時，Google 地圖常改用手機羅盤導致箭頭亂飄；提供足夠 GPS 速度與精確方位角讓箭頭穩定對齊路線。
        location.setSpeed(speed <= 0 ? 0f : (float) Math.max(speed, 2.5));
        location.setBearing((bearing % 360f + 360f) % 360f);
        if (Build.VERSION.SDK_INT >= 26) {
            location.setBearingAccuracyDegrees(5f);
            location.setSpeedAccuracyMetersPerSecond(0.5f);
        }
        location.setTime(System.currentTimeMillis());
        location.setElapsedRealtimeNanos(android.os.SystemClock.elapsedRealtimeNanos());
        lastMockFix = location;
        return location;
    }

    // Google Play 服務慢時，仍繼續更新 Android GPS，避免整個模擬停在原地。
    private void sendFusedInBackground(Location fix) {
        if (fusedFixPending) return;
        int run = simulationRun;
        int sequence = ++fusedFixSequence;
        fusedFixPending = true;
        Runnable timeout = () -> {
            if (run == simulationRun && sequence == fusedFixSequence) fusedFixPending = false;
        };
        main.postDelayed(timeout, 2000);
        fused.setMockLocation(fix).addOnCompleteListener(task -> {
            main.removeCallbacks(timeout);
            if (run != simulationRun) return;
            if (sequence == fusedFixSequence) fusedFixPending = false;
            if (task.isSuccessful()) fusedFixCount++;
        });
    }

    private SimulationSpeedBubble rateBubble;
    private boolean mapsSimulation;

    private double simulationBase() {
        String mode = engine.getUserMode();
        if ("bike".equals(mode)) return 4.5;
        if ("car".equals(mode) || "moto".equals(mode)) return 11;
        return 1.25;
    }

    int getSimulationRate() {
        int rate = (int) Math.round(simSpeed / simulationBase());
        return rate <= 2 ? 1 : rate <= 7 ? 4 : rate <= 20 ? 10 : 30;
    }

    boolean isSimulationPaused() {
        return clock != null && clock.paused;
    }

    boolean isSimulationReversed() {
        return clock != null && clock.reverse;
    }

    void setSimulationRate(int rate) {
        controlSimulation(simulationBase() * rate, false, isSimulationReversed());
    }

    void toggleSimulationPause() {
        controlSimulation(simSpeed, !isSimulationPaused(), isSimulationReversed());
    }

    void toggleSimulationReverse() {
        boolean nextReverse = !isSimulationReversed();
        // 切換倒退或切回前進時都清除提醒冷卻，倒退回危險路口前再前進必定重新觸發預警與語音。
        engine.resetAlerts();
        engine.resetDirection();
        controlSimulation(simSpeed, false, nextReverse);
    }

    void setSpeedOverlay(boolean enabled) {
        mapsSimulation = enabled && phoneSimulation;
        if (mapsSimulation && !appVisible) {
            if (rateBubble == null) rateBubble = new SimulationSpeedBubble(this);
            rateBubble.show(getSimulationRate());
        } else if (rateBubble != null) rateBubble.hide();
    }

    boolean controlSimulation(double speed, boolean paused) {
        return controlSimulation(speed, paused, isSimulationReversed());
    }

    boolean controlSimulation(double speed, boolean paused, boolean reverse) {
        if (!phoneSimulation || simTick == null || clock == null || !(speed > 0 && speed <= 500)) return false;
        boolean directionChanged = clock.reverse != reverse;
        clock.change(android.os.SystemClock.elapsedRealtime(), speed, paused, reverse);
        simSpeed = speed;
        simDist = Math.max(0, Math.min(simCum[simCum.length - 1], clock.metres));
        clock.metres = simDist;
        if (directionChanged) {
            engine.resetAlerts();
            engine.resetDirection();
        }
        saveClock();
        if (rateBubble != null) rateBubble.refresh();
        publish();
        return true;
    }

    private void saveClock() {
        getSharedPreferences("guardian", MODE_PRIVATE).edit()
                .putFloat("mockSpeed", (float) clock.speed).putLong("mockStarted", clock.anchor)
                .putFloat("mockBase", (float) clock.metres).putBoolean("mockPaused", clock.paused)
                .putBoolean("mockReversed", clock.reverse).apply();
    }

    // 注入成功不等於其他定位用戶端有收到。另開訂閱，核對回傳的時間及位置。
    @SuppressLint("MissingPermission")
    private void observeMockFixes() {
        confirmedFixes = 0;
        lastConfirmation = 0;
        mockObserver = new LocationCallback() {
            @Override public void onLocationResult(@NonNull LocationResult result) {
                Location fix = result.getLastLocation();
                if (mockObserver != this || fix == null || !LocationCompat.isMock(fix) || lastMockFix == null) return;
                long time = fix.getElapsedRealtimeNanos();
                if (time <= lastConfirmation || Math.abs(time - lastMockFix.getElapsedRealtimeNanos()) > 2000000000L
                        || fix.distanceTo(lastMockFix) > 10 + simSpeed * 2) return;
                lastConfirmation = time;
                confirmedFixes++;
            }
        };
        LocationRequest request = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 500)
                .setMaxUpdateAgeMillis(0).setWaitForAccurateLocation(false).build();
        try {
            fused.requestLocationUpdates(request, mockObserver, Looper.getMainLooper());
        } catch (SecurityException error) {
            Log.w(TAG, "無法驗證模擬定位", error);
        }
    }

    private void keepSimulationAwake() {
        android.os.PowerManager manager = getSystemService(android.os.PowerManager.class);
        if (manager == null) return;
        simulationWakeLock = manager.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK,
                "YouLuAn:MockNavigation");
        simulationWakeLock.setReferenceCounted(false);
        simulationWakeLock.acquire(20 * 60 * 1000L);
    }

    private void clearPhoneCheckpoint() {
        getSharedPreferences("guardian", MODE_PRIVATE).edit()
                .remove("mockBase").remove("mockPaused").remove("mockRoute").remove("mockStarted").remove("mockSpeed").apply();
    }

    private double[] positionAt(double d) {
        int i = 1;
        while (i < simCum.length - 1 && simCum[i] < d) i++;
        double seg = Math.max(1e-6, simCum[i] - simCum[i - 1]);
        double t = Math.max(0, Math.min(1, (d - simCum[i - 1]) / seg));
        double[] a = simRoute.get(i - 1), b = simRoute.get(i);
        return new double[]{a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t};
    }

    static JSONObject idleStatus() {
        if (lastPhoneRestore != null && System.currentTimeMillis() - lastPhoneRestoreAt < 20000)
            return lastPhoneRestore;
        return new JSONObject(java.util.Collections.singletonMap("running", false));
    }

    boolean stopPhoneSimulationIfActive() {
        if (!phoneSimulation && !restoringPhoneLocation) return false;
        if (!restoringPhoneLocation) finishPhoneSimulation();
        return true;
    }

    @SuppressLint("MissingPermission") // 開啟手機模擬時已請求定位權限，撤回權限會走失敗分支。
    private void finishPhoneSimulation() {
        clearPhoneCheckpoint();
        stopSimulation();
        restoringPhoneLocation = true;
        int run = simulationRun;
        notifyPhoneRestore("waiting", null);
        NotificationManagerCompat.from(this).notify(ID_STATUS,
                statusNotification("正在恢復真實定位", "等待手機取得新的 GPS 座標"));
        mockModeChange.continueWithTask(task -> {
            if (!task.isSuccessful() || instance != this || run != simulationRun)
                return com.google.android.gms.tasks.Tasks.forResult(null);
            CurrentLocationRequest request = new CurrentLocationRequest.Builder()
                    .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
                    .setMaxUpdateAgeMillis(0).setDurationMillis(12000).build();
            return fused.getCurrentLocation(request, null);
        }).addOnCompleteListener(task -> {
            if (instance != this || run != simulationRun) return;
            Location fix = task.isSuccessful() ? task.getResult() : null;
            if (fix != null && LocationCompat.isMock(fix)) fix = null;
            if (!restoringPhoneLocation) return;
            restoringPhoneLocation = false;
            notifyPhoneRestore(fix == null ? "unavailable" : "ready", fix);
            stopSelf();
        });
        main.postDelayed(() -> {
            if (instance != this || run != simulationRun || !restoringPhoneLocation) return;
            restoringPhoneLocation = false;
            notifyPhoneRestore("unavailable", null);
            stopSelf();
        }, 17000);
    }

    private void notifyPhoneRestore(String state, Location fix) {
        try {
            JSONObject status = new JSONObject().put("running", false).put("phoneRestore", state);
            if (fix != null) status.put("lat", fix.getLatitude()).put("lon", fix.getLongitude())
                    .put("fixTime", fix.getTime());
            lastPhoneRestore = status;
            lastPhoneRestoreAt = System.currentTimeMillis();
            StatusListener l = listener;
            if (l != null) l.onStatus(status);
        } catch (Exception error) {
            Log.w(TAG, "無法回報定位恢復狀態", error);
        }
    }

    private void stopSimulation() {
        setSpeedOverlay(false);
        if (rateBubble != null) {
            rateBubble.hide();
            rateBubble = null;
        }
        simulationRun++;
        if (mockObserver != null) {
            fused.removeLocationUpdates(mockObserver);
            mockObserver = null;
        }
        if (simulationWakeLock != null) {
            if (simulationWakeLock.isHeld()) simulationWakeLock.release();
            simulationWakeLock = null;
        }
        if (phoneMock != null) {
            phoneMock.stop();
            phoneMock = null;
        }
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

    private java.util.Set<Integer> routeIds;
    void updateRoute(String ids, String points, JSONArray path) {
        if (simRoute != null || instance != this) return;
        setRouteFilter(ids);
        if (ids != null && path != null && path.length() >= 2) {
            try {
                double[][] coords = new double[path.length()][2];
                for (int i = 0; i < coords.length; i++) {
                    JSONArray p = path.getJSONArray(i);
                    coords[i][0] = p.getDouble(0);
                    coords[i][1] = p.getDouble(1);
                }
                engine.setRoute(new RouteProgress(coords));
            } catch (org.json.JSONException invalid) {
                Log.w(TAG, "路線座標缺漏，使用定位方向判斷");
            }
        }
        // 重算後必須一起換座標。切回全方位守候時解除固定路線並補抓附近路口。
        applyFixedHotspots(ids == null ? null : points, null);
        if (ids == null && !Double.isNaN(lastLat)) {
            requestedAt = 0;
            maybeReload(lastLat, lastLon);
        }
        checkGps();
    }

    void setRouteFilter(String json) {
        engine.setRoute(null);
        routeIds = null;
        if (json == null) return;
        routeIds = new java.util.HashSet<>();
        try {
            JSONArray ids = new JSONArray(json);
            for (int i = 0; i < ids.length(); i++) routeIds.add(ids.getInt(i));
        } catch (org.json.JSONException e) {
            Log.w(TAG, "路口清單格式錯誤");
        }
    }

    private static boolean reliableBearing(Location l) {
        return l.hasBearing() && (Build.VERSION.SDK_INT < 26 || !l.hasBearingAccuracy()
                || l.getBearingAccuracyDegrees() <= 30);
    }

    private boolean consistentMotion(Location l) {
        Location prev = precedingFix;
        if (prev == null || !prev.hasSpeed() || !l.hasSpeed() || !reliableBearing(l)
                || !reliableBearing(prev) || prev.getAccuracy() > 15) return false;
        if (Build.VERSION.SDK_INT >= 26 && l.hasSpeedAccuracy()
                && l.getSpeedAccuracyMetersPerSecond() > Math.min(2.5, l.getSpeed() * .5)) return false;
        double seconds = (l.getElapsedRealtimeNanos() - prev.getElapsedRealtimeNanos()) / 1e9;
        return GuardianEngine.steadyMotion(seconds, prev.getSpeed(), l.getSpeed(),
                prev.getBearing(), l.getBearing(), prev.distanceTo(l));
    }

    private final Runnable approachCheck = () -> checkGps(true);

    private void checkGps() {
        checkGps(false);
    }

    private void checkGps(boolean timer) {
        main.removeCallbacks(approachCheck);
        Location l = previousFix;
        if (l == null || callback == null || instance != this || simRoute != null) return;
        double age = (android.os.SystemClock.elapsedRealtimeNanos() - l.getElapsedRealtimeNanos()) / 1e9;
        double interval = precedingFix == null ? 0 :
                (l.getElapsedRealtimeNanos() - precedingFix.getElapsedRealtimeNanos()) / 1e9;
        double speed = l.hasSpeed() ? l.getSpeed() : -1;
        // 藍點仍有防飄移門檻。行進時預警直接讀取這一筆 GPS，不等畫面追上來。
        boolean braking = precedingFix != null && precedingFix.hasSpeed() && precedingFix.getSpeed() >= 1
                && interval <= 2 && l.getAccuracy() <= 15;
        Location fix = speed >= .8 || braking || displayedFix == null ? l : displayedFix;
        GuardianEngine.Alert a = engine.onLiveGps(fix.getLatitude(), fix.getLongitude(), speed,
                System.currentTimeMillis(), l.getAccuracy(), reliableBearing(l) ? l.getBearing() : Double.NaN,
                age, interval, consistentMotion(l), timer, motion,
                h -> (routeIds == null || routeIds.contains(h.id)) && levelPasses(this, h.level));
        if (a != null) alert(a);
        else if (!timer && engine.nextCheckMs() > 0) main.postDelayed(approachCheck, engine.nextCheckMs());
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
                URL url = new URL(server + "/api/hotspots/near?lat=" + lat + "&lon=" + lon + "&radius=" + RADIUS_M
                        + "&complete=true&min_accidents=" + MIN_GUARDIAN_ACCIDENTS);
                HttpURLConnection c = (HttpURLConnection) url.openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
                JSONArray arr = new JSONObject(sb.toString()).getJSONArray("hotspots");
                List<GuardianEngine.Hotspot> nearby = guardianOnly(parse(arr));
                main.post(() -> {
                    if (instance != this || fixedHotspots) return;
                    loadFailed = false;
                    engine.setHotspots(nearby);
                    loadLat = lat;
                    loadLon = lon;
                    getSharedPreferences("guardian", MODE_PRIVATE).edit().putString("cache", arr.toString()).apply();
                    checkGps();
                    if (!Double.isNaN(lastLat) && !Double.isNaN(lastLon)) {
                        double spd = previousFix != null && previousFix.hasSpeed() ? previousFix.getSpeed() : -1;
                        updateStatus(lastLat, lastLon, spd);
                    }
                });
            } catch (Exception e) {
                Log.w(TAG, "下載危險路口失敗，使用快取", e);
                main.post(() -> { if (instance == this) { loadFailed = true; publish(); } });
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
            if (c != null) engine.setHotspots(guardianOnly(parse(new JSONArray(c))));
        } catch (Exception ignored) { }
    }

    /** 背景守候只提醒地圖上也會出現的路口（至少 3 件事故），舊版後端沒有過濾參數時在這裡補過濾。 */
    private static List<GuardianEngine.Hotspot> guardianOnly(List<GuardianEngine.Hotspot> list) {
        List<GuardianEngine.Hotspot> kept = new ArrayList<>();
        for (GuardianEngine.Hotspot h : list) if (h.accidents >= MIN_GUARDIAN_ACCIDENTS) kept.add(h);
        return kept;
    }

    private static List<GuardianEngine.Hotspot> parse(JSONArray arr) throws Exception {
        List<GuardianEngine.Hotspot> list = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.getJSONObject(i);
            list.add(new GuardianEngine.Hotspot(o.getInt("id"), o.getString("name"), o.getDouble("lat"), o.getDouble("lon"),
                    o.optString("level", "low"), o.optInt("accident_count", 0),
                    o.optDouble("along_m", Double.NaN), o.optDouble("distance_to_route_m", Double.NaN)));
        }
        return list;
    }

    // ---------------------------------------------------------------- 提醒

    private void alert(GuardianEngine.Alert a) {
        GuardianEngine.Hotspot h = a.hotspot;
        if (!levelPasses(this, h.level)) return; // 設定只提醒較高風險
        if (a.passed) {
            // 設定「通過路口播報『通過』」關閉時保持安靜；密集路口由引擎等整區通過才送出。
            if (alertPrefs(this).getBoolean("passVoice", true)) speak("通過");
            return;
        }
        int meters = roundMeters(a.distance);
        String tip = tipFor(a.mode, engine.getUserMode());
        lastAlertText = h.name + "（" + meters + " m）";
        // 先送進語音引擎，避免等懸浮球、通知及振動完成才開始合成。
        speak(voiceText(a.distance));
        lastAlertId = postHotspotAlert(this, lastAlertId, h.id, h.name, h.level, meters, h.accidents, tip);
        if ("bubble".equals(alertPrefs(this).getString("style", "bubble"))) bubble.alert(meters, h.level);
        publish();
    }

    /** 距離統一取最近 5 公尺（背景守護、App 內模擬、網頁共用規則）。 */
    static int roundMeters(double distance) {
        return Math.max(5, (int) Math.round(distance / 5.0) * 5);
    }

    /** 精簡語音：「前方 N 公尺危險」，5 公尺內改說「前方危險」（確保進路口前播完）。 */
    static String voiceText(double distance) {
        return distance < 5 ? "前方危險" : "前方" + roundMeters(distance) + "公尺危險";
    }

    /** 讀取使用者設定的語音播報音量（0.2f～1.0f，預設 1.0f）。 */
    static float voiceVolume(Context ctx) {
        int pct = alertPrefs(ctx).getInt("voiceVolume", 100);
        return Math.max(20, Math.min(100, pct)) / 100f;
    }

    /** 自動判斷成騎車／開車時可能其實是公車乘客，不叫人「減速」，改用中性提醒。 */
    static String tipFor(String mode, String userMode) {
        boolean auto = userMode == null || "auto".equals(userMode);
        if ("transit".equals(mode) || (auto && ("car".equals(mode) || "bike".equals(mode))))
            return "前方危險路口，請留意周遭車況";
        if ("car".equals(mode)) return "請減速，注意轉彎車與機車";
        if ("bike".equals(mode)) return "請減速，注意左右來車與開車門";
        return "過馬路前左右看，別低頭看手機";
    }

    /** 鎖屏或螢幕關閉時看不到小球，必須改發系統通知。 */
    static boolean screenHidden(Context ctx) {
        try {
            android.app.KeyguardManager km = (android.app.KeyguardManager) ctx.getSystemService(Context.KEYGUARD_SERVICE);
            android.os.PowerManager pm = (android.os.PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            return (km != null && km.isKeyguardLocked()) || (pm != null && !pm.isInteractive());
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** 「前方高風險路口」「前方中風險路口」「前方注意路口」 */
    static String headline(String level) {
        return "high".equals(level) ? "前方高風險路口" : "medium".equals(level) ? "前方中風險路口" : "前方注意路口";
    }

    /**
     * 危險路口提醒的文字（背景守護、App 內模擬行走、測試提醒共用）。
     * 畫面上只放「風險等級＋距離」，路名與事故數只在通知欄展開時看得到（使用者回饋：導航中只能瞄一眼）。
     */
    static int postHotspotAlert(Context ctx, int prevId, int hotspotId, String name, String level,
                                int meters, int accidents, String tip) {
        String head = headline(level);
        String dist = meters + " 公尺";
        String detail = name + "・歷史事故 " + accidents + " 件\n" + tip;
        SharedPreferences ap = alertPrefs(ctx);
        String style = ap.getString("style", "bubble");
        if ("none".equals(style)) return 0;
        boolean vib = ap.getBoolean("vibrate", true), snd = ap.getBoolean("sound", true);
        if ("bubble".equals(style) && !screenHidden(ctx)) {
            int color = "high".equals(level) ? 0xFFFF3B30 : "medium".equals(level) ? 0xFFFF9500 : 0xFFF5B800;
            boolean shown = showBubbleTip(head, dist, color, 4500);
            if (!shown && appVisible) {
                // 前景使用 App 內的小球，無需懸浮權限。
                StatusListener target = listener;
                GuardianService active = instance;
                if (target != null) {
                    JSONObject state = active == null ? idleStatus() : active.status();
                    try {
                        JSONObject event = new JSONObject(state.toString());
                        event.put("bubbleMeters", meters).put("bubbleName", name);
                        target.onStatus(event);
                        shown = true;
                    } catch (Exception error) { Log.w(TAG, "小球顯示失敗", error); }
                }
            }
            if (shown) {
                if (vib) vibrate(ctx);
                if (snd) playSound(ctx);
                return 0;
            }
            // 小球實際看不到（沒有懸浮權限且 App 在背景）：改發系統通知，不能只有聲音。
        }
        // 鎖屏、螢幕關閉或小球看不到時，即使設定為「小球」也發系統通知。
        String channel = snd && vib ? CH_ALERT : vib ? CH_ALERT_V : snd ? CH_ALERT_S : CH_ALERT_Q;
        String title = head + "・" + dist, text = name, bigText = detail;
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
        if ("none".equals(alertPrefs(ctx).getString("style", "bubble"))) return false;
        int min = LEVELS.indexOf(alertPrefs(ctx).getString("level", "low"));
        return Math.max(0, LEVELS.indexOf(level)) >= Math.max(0, min);
    }

    void applyAlertPrefs() {
        SharedPreferences prefs = alertPrefs(this);
        engine.setStages(prefs.getInt("stages", 1));
        engine.setAlertMeters(Math.round(prefs.getInt("distanceMeters", 60) / 10f) * 10);
        main.post(() -> {
            if (instance != this || bubble == null) return;
            if ("bubble".equals(prefs.getString("style", "bubble"))) bubble.show();
            else bubble.remove();
            if ("none".equals(prefs.getString("style", "bubble"))) {
                if (lastAlertId != 0) NotificationManagerCompat.from(this).cancel(lastAlertId);
                if (tts != null) tts.stop();
            }
        });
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

    void speakNow(String s, Float overrideVolume) {
        if (s == null || s.trim().isEmpty()) return;
        speakInternal(s, overrideVolume, true);
    }

    private void speak(String s) {
        speakInternal(s, null, false);
    }

    private void speakInternal(String s, Float overrideVolume, boolean forcePreview) {
        if (!forcePreview && !alertPrefs(this).getBoolean("voice", true)) return; // 設定關閉語音播報
        if (!speechInitialized) {
            pendingSpeech = s;
            speechAt = System.currentTimeMillis();
            return;
        }
        if (tts != null && ttsReady) {
            tts.setSpeechRate(SPEECH_RATE); // 俐落語速，配合 QUEUE_FLUSH 立即打斷舊播報
            float vol = overrideVolume != null
                    ? Math.max(0.2f, Math.min(1.0f, overrideVolume))
                    : voiceVolume(this);
            Bundle p = new Bundle();
            p.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, vol);
            String id = "guardian-" + System.currentTimeMillis();
            speechRequestedAt = !forcePreview && simRoute == null && s.startsWith("前方")
                    ? android.os.SystemClock.elapsedRealtime() : 0;
            speakingId = id;
            requestSpeechFocus();
            if (tts.speak(s, TextToSpeech.QUEUE_FLUSH, p, id) == TextToSpeech.SUCCESS) return;
            releaseSpeechFocus(id);
        }
        android.widget.Toast.makeText(this, "無法播報，請檢查中文語音引擎", android.widget.Toast.LENGTH_SHORT).show();
    }

    /** 播報前取得短暫音訊焦點，讓音樂等其他聲音暫時降低音量。 */
    private void requestSpeechFocus() {
        try {
            if (audio == null) audio = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (audio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (focusRequest == null) focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                        .build();
                audio.requestAudioFocus(focusRequest);
            } else {
                audio.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            }
        } catch (RuntimeException ignored) { /* 取不到焦點仍照常播報 */ }
    }

    /** 只有最後一句播完才歸還焦點（QUEUE_FLUSH 中斷的舊句子不歸還）。 */
    private void releaseSpeechFocus(String id) {
        if (id == null || !id.equals(speakingId)) return;
        speakingId = null;
        abandonSpeechFocus();
    }

    @SuppressWarnings("deprecation")
    private void abandonSpeechFocus() {
        try {
            if (audio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (focusRequest != null) audio.abandonAudioFocusRequest(focusRequest);
            } else {
                audio.abandonAudioFocus(null);
            }
        } catch (RuntimeException ignored) { }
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
            if (phoneSimulation) {
                head = clock.paused ? "模擬已暫停" : "模擬導航中";
                body = Math.round(simDist) + " m・系統 " + mockFixCount + "・送出 " + fusedFixCount
                        + "・回讀 " + confirmedFixes;
            }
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
        if (restoringPhoneLocation) return idleStatus();
        JSONObject o = new JSONObject();
        try {
            o.put("running", true).put("mode", engine.getUserMode()).put("simulating", simRoute != null)
                    .put("hotspots", engine.size()).put("lastAlert", lastAlertText).put("source", source)
                    .put("loadError", loadFailed && !fixedHotspots);
            if (phoneSimulation && clock != null) o.put("mockPaused", clock.paused).put("mockReversed", clock.reverse).put("simSpeed", simSpeed)
                    .put("confirmedFixes", confirmedFixes).put("fusedFixes", fusedFixCount);
            if (simRoute != null && !simRoute.isEmpty()) {
                double[] end = simRoute.get(simRoute.size() - 1);
                o.put("simDist", simDist).put("endLat", end[0]).put("endLon", end[1]);
            }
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
        nm.createNotificationChannel(v);
        nm.createNotificationChannel(snd);
        nm.createNotificationChannel(q);
    }
}
