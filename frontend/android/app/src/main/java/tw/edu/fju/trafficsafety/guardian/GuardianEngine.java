package tw.edu.fju.trafficsafety.guardian;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 守護模式的判斷邏輯（純 Java，不依賴 Android，方便單元測試）。
 *
 * 規則：
 * 1. 以使用者設定距離為基準，實際騎乘另估路口入口、定位延遲與語音時間。
 * 2. 搭乘大眾運輸（transit）時不提醒（乘客不需要路口提醒）。
 * 3. 只在「正在接近」路口時提醒：距離比上一次定位更近，或剛進入範圍。
 * 4. 同一個路口 10 分鐘內不重複提醒。
 */
public class GuardianEngine {

    public static class Hotspot {
        public final int id;
        public final String name;
        public final double lat, lon;
        public final String level;
        public final int accidents;
        private final String junction;
        final double along, offset;

        public Hotspot(int id, String name, double lat, double lon, String level, int accidents) {
            this(id, name, lat, lon, level, accidents, Double.NaN, Double.NaN);
        }

        Hotspot(int id, String name, double lat, double lon, String level, int accidents,
                double along, double offset) {
            this.along = along;
            this.offset = offset;
            this.id = id;
            this.name = name;
            this.lat = lat;
            this.lon = lon;
            this.level = level;
            this.accidents = accidents;
            String[] roads = name.replaceAll("\\s+", "").split("[/／]");
            java.util.Arrays.sort(roads);
            this.junction = roads.length >= 2 ? String.join("/", roads) : "";
        }
    }

    public static class Alert {
        public final Hotspot hotspot;
        public final double distance;
        public final String mode;
        public boolean passed;

        Alert(Hotspot hotspot, double distance, String mode) {
            this.hotspot = hotspot;
            this.distance = distance;
            this.mode = mode;
        }
    }

    public static final long COOLDOWN_MS = 10 * 60 * 1000L;

    private final List<Hotspot> hotspots = new ArrayList<>();
    private final Map<Integer, Double> lastDistance = new HashMap<>();
    private final Map<Integer, Long> lastAlertAt = new HashMap<>();
    private final Map<Hotspot, Long> zones = new HashMap<>();
    private final java.util.Set<Hotspot> leftZone = new java.util.HashSet<>();
    private double originLat, originLon, dx, dy;
    private long originTime = -1;
    private double alertLat, alertLon;
    private long lastGpsAlert = -1;
    private String userMode = "auto"; // auto / foot / bike / car / transit
    private int alertMeters = 60;
    private int stages = 1;
    private Hotspot current;
    private double minRange, startX, startY;
    private int nextStage, exitSamples;
    private long lastSample;

    public synchronized void setStages(int count) {
        stages = count >= 1 && count <= 3 ? count : 1;
    }

    public static final int MAX_RADIUS = 280;
    public static final int MAX_LEAD_RADIUS = 360;
    /** 語音啟動延遲微小補償秒數（嚴格受使用者設定距離比例約束，避免提早太多播報）。 */
    public static final double SPEECH_LEAD_SECONDS = 0.6;
    private int currentRadius = 60;

    /** 尊重使用者明確設定的提醒距離（不再依交通方式自動放大倍數）。 */
    public static double modeFactor(String mode) {
        return 1.0;
    }

    /** 依移動速度與設定距離計算微小語音提前補償：上限為 min(15m, max(3m, distanceMeters * 0.3))。 */
    public static double leadMeters(double speed, double distanceMeters) {
        if (!(speed > 1.5)) return 0.0;
        double cap = Math.min(15.0, Math.max(3.0, distanceMeters * 0.3));
        return Math.min(cap, speed * SPEECH_LEAD_SECONDS);
    }

    public static double leadMeters(double speed) {
        return leadMeters(speed, 60.0);
    }

    /** 實際提醒半徑：直接以使用者設定距離為準（上限 280 公尺）。 */
    public synchronized int radiusFor(String mode) {
        return (int) Math.min(MAX_RADIUS, Math.round(alertMeters * modeFactor(mode)));
    }

    /** 含比例受限速度緩衝的有效提醒半徑（設 10m 時為 10–13m，絕不膨脹成 45m/110m）。 */
    public synchronized int effectiveRadius(String mode, double speed) {
        int base = radiusFor(mode);
        return (int) Math.min(MAX_LEAD_RADIUS, base + Math.round(leadMeters(speed, base)));
    }

    // 短距離（<=40m）只播報 1 次避免吵雜；中距離（45–85m）最多 2 段；長距離（>=90m）才 3 段。
    static int usableStages(int stages, double radius) {
        if (radius <= 40) return 1;
        if (radius < 90) return Math.min(stages, 2);
        return stages;
    }

    private int stageAt(double distance, double radius) {
        return stageAt(distance, radius, 0);
    }

    private int stageAt(double distance, double radius, double speed) {
        int n = usableStages(stages, radius);
        double lead = leadMeters(speed, radius);
        if (n == 3 && distance <= Math.min(radius - 30, Math.max(10, Math.round(radius * .25 / 5) * 5) + lead)) return 3;
        if (n > 1 && distance <= Math.min(radius - 15, Math.max(10, Math.round(radius * (n == 2 ? .42 : .58) / 5) * 5) + lead)) return 2;
        return 1;
    }

    // 先到達路口附近，沿原接近方向越過路口後即刻觸發「通過」（高速/模擬 1 筆、低速防抖 2 筆，不被冷卻延誤）。
    private Alert followUp(double lat, double lon, double accuracy, double speed, long now,
                           java.util.function.Predicate<Hotspot> allowed, boolean passOnly) {
        if (current == null || now <= lastSample) return null;
        long gap = now - lastSample;
        lastSample = now;
        double x = (current.lon - lon) * 111320 * Math.cos(Math.toRadians(lat));
        double y = (current.lat - lat) * 111320;
        double range = Math.hypot(x, y);
        if (range > currentRadius + Math.round(leadMeters(speed, currentRadius)) + 60 || !allowed.test(current) || gap > 15000) {
            current = null;
            return null;
        }
        if (accuracy > 20) { exitSamples = 0; return null; }
        minRange = Math.min(minRange, range);
        double passMargin = speed > 2.2 ? Math.max(4.0, accuracy * 0.8) : Math.max(5.0, accuracy);
        boolean behind = x * startX + y * startY < -passMargin;
        boolean away = range - minRange >= passMargin;
        exitSamples = minRange <= 18 && behind && away ? exitSamples + 1 : 0;
        int requiredExitSamples = speed > 2.2 ? 1 : 2;
        if (exitSamples >= requiredExitSamples) {
            // 密集路口：前方緊接著還有危險路口時先不說「通過」，直接接續下一個，離開整個區塊才播報。
            Hotspot next = denseNext(lat, lon, allowed);
            if (next != null) {
                Long alertedAt = lastAlertAt.get(next.id);
                if (zones.containsKey(next) || (alertedAt != null && now - alertedAt <= COOLDOWN_MS)) {
                    double nx = (next.lon - lon) * 111320 * Math.cos(Math.toRadians(lat));
                    double ny = (next.lat - lat) * 111320;
                    current = next;
                    minRange = Math.hypot(nx, ny);
                    startX = nx / Math.max(1, minRange);
                    startY = ny / Math.max(1, minRange);
                    nextStage = stageAt(minRange, currentRadius, speed) + 1;
                    exitSamples = 0;
                } else {
                    current = null; // 下一筆定位由 check() 正常提醒下一個路口
                }
                return null;
            }
            Alert pass = new Alert(current, range, effectiveMode(speed));
            pass.passed = true;
            current = null;
            return pass;
        }
        if (passOnly || now - lastGpsAlert < 3000) return null;
        int stage = stageAt(range, currentRadius, speed);
        if (stage < nextStage || behind || range > minRange + 1 || range < Math.max(6, speed * 1.8)
                || range < accuracy || x * dx + y * dy <= 0) return null;
        nextStage = stage + 1;
        return new Alert(current, range, effectiveMode(speed));
    }

    /** 目前路口之外，提醒範圍（再多 30 公尺）內、位在前方的其他危險路口；沒有則回傳 null。 */
    private Hotspot denseNext(double lat, double lon, java.util.function.Predicate<Hotspot> allowed) {
        double scale = 111320 * Math.cos(Math.toRadians(lat));
        double reach = Math.max(currentRadius, 40) + 30;
        boolean hasDirection = dx != 0 || dy != 0;
        Hotspot best = null;
        double bestDistance = Double.MAX_VALUE;
        for (Hotspot h : hotspots) {
            if (h == current || (current != null && (h.id == current.id || sameJunction(h, current))) || !allowed.test(h)) continue;
            double east = (h.lon - lon) * scale, north = (h.lat - lat) * 111320;
            double d = Math.hypot(east, north);
            if (d > reach) continue;
            if (d > 14 && hasDirection && east * dx + north * dy <= 0) continue; // 已在身後
            if (d < bestDistance) { best = h; bestDistance = d; }
        }
        return best;
    }

    public synchronized void setHotspots(List<Hotspot> list) {
        hotspots.clear();
        hotspots.addAll(list);
        lastDistance.keySet().retainAll(idsOf(list));
    }

    public synchronized int size() {
        return hotspots.size();
    }

    public synchronized void setUserMode(String mode) {
        userMode = mode == null ? "auto" : mode;
    }

    public synchronized String getUserMode() {
        return userMode;
    }

    public synchronized void setAlertMeters(int meters) {
        alertMeters = Math.max(10, Math.min(100, meters));
    }

    /** 依使用者設定與速度（m/s，未知時 <0）決定實際交通方式。 */
    public String effectiveMode(double speed) {
        if (!"auto".equals(userMode)) return userMode;
        if (speed < 0) return "foot";
        if (speed < 2.5) return "foot";     // 約 9 km/h 以下
        if (speed < 8.0) return "bike";     // 約 29 km/h 以下
        return "car";
    }

    /** 每次定位呼叫一次；回傳要提醒的路口（沒有則回傳 null）。 */
    public synchronized Alert onLocation(double lat, double lon, double speed, long now) {
        return check(lat, lon, speed, now, h -> true);
    }

    public synchronized void resetDirection() {
        originTime = lastRideAt = approachAt = -1;
        current = null;
    }

    /** 重新開始守護時清掉 10 分鐘去重紀錄，現場重跑同一條路線也會再提醒。 */
    public synchronized void resetAlerts() {
        lastAlertAt.clear();
        lastDistance.clear();
        zones.clear();
        leftZone.clear();
        current = null;
        lastGpsAlert = -1;
    }

    // 步行時累積幾公尺再估方向，低精度座標不拿來判斷隔壁街。
    // Android 的單調時鐘在畫面休眠時仍會累計，切換倍速只影響接下來的路程。
    static class SimulationClock {
        long anchor;
        double metres, speed;
        boolean paused, reverse;

        double distance(long now) {
            double delta = paused ? 0 : Math.max(0, now - anchor) * speed / 1000.0;
            return Math.max(0, reverse ? metres - delta : metres + delta);
        }

        void change(long now, double nextSpeed, boolean pause) {
            change(now, nextSpeed, pause, reverse);
        }

        void change(long now, double nextSpeed, boolean pause, boolean rev) {
            metres = distance(now);
            anchor = now;
            speed = nextSpeed;
            paused = pause;
            reverse = rev;
        }
    }

    static double[] positionAlong(List<double[]> route, double[] cum, double d) {
        int i = 1;
        while (i < cum.length - 1 && cum[i] < d) i++;
        double seg = Math.max(1e-6, cum[i] - cum[i - 1]);
        double t = Math.max(0, Math.min(1, (d - cum[i - 1]) / seg));
        double[] a = route.get(i - 1), b = route.get(i);
        return new double[]{a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t};
    }

    /** 計算兩點間的地理方位角（0–360 度，0 為正北、90 為正東）。 */
    static float bearingBetween(double lat1, double lon1, double lat2, double lon2) {
        double rLat1 = Math.toRadians(lat1), rLat2 = Math.toRadians(lat2);
        double dLon = Math.toRadians(lon2 - lon1);
        double y = Math.sin(dLon) * Math.cos(rLat2);
        double x = Math.cos(rLat1) * Math.sin(rLat2) - Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon);
        if (x == 0 && y == 0) return 0f;
        return (float) ((Math.toDegrees(Math.atan2(y, x)) + 360.0) % 360.0);
    }

    /** 沿路線計算目前位置朝前進（或倒退）方向的方位角，至少往前看 8 公尺避免節點過近失準。 */
    static float routeBearing(List<double[]> route, double[] cum, double dist, boolean reverse) {
        if (route == null || cum == null || route.size() < 2) return 0f;
        double total = cum[cum.length - 1];
        if (!(total > 0)) return 0f;
        double step = Math.min(8.0, total);
        double d = Math.max(0, Math.min(total, dist));
        double fromDist, toDist;
        if (!reverse) {
            fromDist = Math.min(d, Math.max(0, total - step));
            toDist = Math.min(total, fromDist + step);
        } else {
            fromDist = Math.max(d, Math.min(total, step));
            toDist = Math.max(0, fromDist - step);
        }
        double[] a = positionAlong(route, cum, fromDist);
        double[] b = positionAlong(route, cum, toDist);
        return bearingBetween(a[0], a[1], b[0], b[1]);
    }

    static boolean acceptMovement(double metres, double oldAccuracy, double accuracy,
                                  double speed, int confirmations) {
        if (metres < movementThreshold(oldAccuracy, accuracy, speed)) return false;
        if (speed >= 1.2 && accuracy <= 12) return true;
        if (speed >= 0 && speed < 0.5 && metres < Math.max(18, oldAccuracy + accuracy)) return false;
        return confirmations >= 2;
    }

    static double movementThreshold(double oldAccuracy, double accuracy, double speed) {
        return speed >= 1.2 && accuracy <= 12 ? 3 : Math.max(5, Math.min(55, (oldAccuracy + accuracy) * 0.8));
    }

    public synchronized Alert onGps(double lat, double lon, double speed, long now,
                                     double accuracy, double bearing,
                                     java.util.function.Predicate<Hotspot> allowed) {
        return processGps(lat, lon, speed, now, accuracy, bearing, allowed, null);
    }

    // 只供真實通勤使用。不要讓模擬、地圖藍點或「通過」判斷採用推估位置。
    static boolean steadyMotion(double interval, double previousSpeed, double speed,
            double oldBearing, double bearing, double displacement) {
        return interval > 0 && interval <= 2 && previousSpeed >= 1 && speed >= 1
                && Math.abs(previousSpeed - speed) <= Math.max(1, speed * .35)
                && Math.abs(Math.IEEEremainder(bearing - oldBearing, 360)) <= 25
                && displacement >= .25 * speed * interval && displacement <= speed * interval + 10;
    }

    // 最近約兩秒的實測速度與方位。只保存運動資訊，不記錄行經位置。
    static final class MotionWindow {
        private final double[] speeds = new double[6], courses = new double[6];
        private final long[] times = new long[6];
        private int count;
        double speed, bearing;
        boolean cruising;

        void reset() {
            count = 0;
            cruising = false;
        }

        void add(long time, double measured, double heading, double accuracy, double moved) {
            cruising = false;
            if (!Double.isFinite(measured) || measured < 3 || measured > 45 ||
                    !Double.isFinite(heading) || !Double.isFinite(accuracy) || accuracy > 15) {
                reset();
                return;
            }
            if (count > 0) {
                double seconds = (time - times[count - 1]) / 1000.;
                if (!steadyMotion(seconds, speeds[count - 1], measured, courses[count - 1], heading, moved)
                        || Math.abs(measured - speeds[count - 1]) > Math.max(1, .18 * measured)
                        || Math.abs(Math.IEEEremainder(heading - courses[count - 1], 360)) > 12)
                    reset();
            }
            while (count > 0 && (count == times.length || time - times[0] > 2400)) {
                count--;
                System.arraycopy(times, 1, times, 0, count);
                System.arraycopy(speeds, 1, speeds, 0, count);
                System.arraycopy(courses, 1, courses, 0, count);
            }
            speeds[count] = measured;
            courses[count] = heading;
            times[count++] = time;
            if (count < 3 || time - times[0] < 350) return;
            double sum = 0, turn = 0;
            for (int i = 0; i < count; i++) {
                double difference = Math.IEEEremainder(courses[i] - heading, 360);
                if (Math.abs(difference) > 15 || Math.abs(speeds[i] - measured) > measured * .22) return;
                sum += speeds[i];
                turn += difference;
            }
            speed = sum / count;
            bearing = heading + turn / count;
            cruising = true;
        }
    }

    static final class LiveFix {
        final double lagMeters, horizon, accuracy;
        final boolean timer;
        boolean riding, braking;
        double progress = Double.NaN;

        boolean onRoute(Hotspot h) {
            return Double.isFinite(progress) && Double.isFinite(h.along) && h.offset >= 0 && h.offset <= 14;
        }
        LiveFix(double speed, double accuracy, double age, double interval, boolean stable, boolean timer,
                boolean cruising) {
            this.timer = timer;
            this.accuracy = accuracy;
            boolean reliable = stable && speed >= 1 && speed <= 45 && accuracy <= 15
                    && age >= 0 && age <= 1.5 && interval > 0 && interval <= 2;
            lagMeters = reliable ? Math.min(25, speed * age) : 0;
            // 只在下一筆座標可能來不及時安排一次檢查，不持續推算位置。
            double lookAhead = cruising ? 1 : Math.min(1, interval + .15);
            horizon = reliable ? Math.max(0, Math.min(lookAhead, 1.5 - age)) : 0;
        }
    }

    private RouteProgress route;

    synchronized void setRoute(RouteProgress next) {
        route = next;
    }

    private long nextCheckMs;
    private long lastRideAt = -1;
    private double speechDelay = .65;
    private double approachSpeed, approachX, approachY;
    private long approachAt = -1;

    // 減速時短暫保留原來的提醒門檻，舊車速不參與位置外推。
    private double alertSpeed(double speed, long now, double accuracy, LiveFix fix) {
        if (speed < .8 || accuracy > 15 || dx*dx + dy*dy < .9) {
            approachAt = -1;
            return speed;
        }
        if (approachAt >= 0 && now >= approachAt && now - approachAt <= 1500
                && dx*approachX + dy*approachY > .94 && speed < approachSpeed)
            return Math.min(speed + 7, approachSpeed);
        if (!fix.timer) {
            approachAt = now;
            approachSpeed = speed;
            approachX = dx;
            approachY = dy;
        }
        return speed;
    }

    // 僅量本機 TTS 開始播放的等待時間，不儲存座標或語音。
    synchronized void recordSpeechDelay(long ms) {
        if (ms >= 0 && ms <= 2000)
            speechDelay = .75 * speechDelay + .25 * Math.max(.35, Math.min(1.2, ms / 1000.));
    }

    // 路口點是事故平均位置。以約 12m 估計入口與中心的差距，僅補在前方車道。
    private double entryRadius(double speed, String mode, double normalRadius) {
        double audio = Math.min(22, Math.max(0, speed) * (speechDelay + .35));
        return Math.max(normalRadius, radiusFor(mode) + 12 + audio);
    }

    public synchronized long nextCheckMs() {
        return nextCheckMs;
    }

    public synchronized Alert onLiveGps(double lat, double lon, double speed, long now,
            double accuracy, double bearing, double age, double interval, boolean stable, boolean timer,
            java.util.function.Predicate<Hotspot> allowed) {
        return onLiveGps(lat, lon, speed, now, accuracy, bearing, age, interval, stable, timer, null, allowed);
    }

    synchronized Alert onLiveGps(double lat, double lon, double speed, long now, double accuracy,
            double bearing, double age, double interval, boolean stable, boolean timer,
            MotionWindow history, java.util.function.Predicate<Hotspot> allowed) {
        nextCheckMs = 0;
        if (!Double.isFinite(age) || age < 0 || age > 1.5 || !Double.isFinite(accuracy) || accuracy < 0) return null;
        boolean cruising = stable && history != null && history.cruising;
        if (cruising) {
            speed = history.speed;
            bearing = history.bearing;
        }
        LiveFix fix = new LiveFix(speed, accuracy, age, interval, stable, timer, cruising);
        return processGps(lat, lon, speed, now, accuracy, bearing, allowed, fix);
    }

    private Alert processGps(double lat, double lon, double speed, long now, double accuracy,
            double bearing, java.util.function.Predicate<Hotspot> allowed, LiveFix live) {
        if (accuracy > 35) return null;
        double scale = 111320 * Math.cos(Math.toRadians(lat));
        if (originTime < 0 || now - originTime > 15000) {
            dx = dy = 0;
            originLat = lat;
            originLon = lon;
            originTime = now;
        }
        double x = (lon - originLon) * scale, y = (lat - originLat) * 111320;
        double moved = Math.hypot(x, y);
        if (live != null) {
            boolean recentRide = lastRideAt >= 0 && now - lastRideAt <= 6000;
            boolean turning = Double.isFinite(bearing) && speed >= 1
                    && dx*Math.sin(Math.toRadians(bearing)) + dy*Math.cos(Math.toRadians(bearing)) < .8;
            live.braking = recentRide && speed >= 0 && speed < 3 && accuracy <= 20 && !turning;
            if (turning || accuracy > 20 || speed < .8) approachAt = -1;
            live.riding = speed >= 3 && speed <= 45 && accuracy <= 20
                    && (Double.isFinite(bearing) || moved >= 5 || recentRide);
            if (live.riding && !live.timer) lastRideAt = now;
        }
        if ((live == null || !live.braking) && moved >= Math.max(5, Math.min(12, accuracy))) {
            dx = x / moved;
            dy = y / moved;
            originLat = lat;
            originLon = lon;
            originTime = now;
        }
        if (Double.isFinite(bearing) && speed >= (live == null ? 2 : 1) && (live == null || !live.braking)) {
            dx = Math.sin(Math.toRadians(bearing));
            dy = Math.cos(Math.toRadians(bearing));
        }
        if (route != null && live != null && accuracy <= 15 && (live.riding || live.braking))
            live.progress = route.match(lat, lon, dx, dy, speed, now, live.timer);
        // 只擋短時間連跳與原地漂移，不要求走過整條街才提醒下一個路口；但「通過」不受冷卻阻擋。
        boolean blocked = lastGpsAlert >= 0 && (now - lastGpsAlert < 3000 ||
                distance(lat, lon, alertLat, alertLon) < Math.max(8, Math.min(20, accuracy * 1.5)));
        if (blocked) {
            if (live != null && live.timer) return null;
            if (current != null) {
                Alert passCheck = followUp(lat, lon, accuracy, speed, now, allowed, true);
                if (passCheck != null && passCheck.passed) return passCheck;
            }
            return null;
        }
        Alert alert = check(lat, lon, speed, now, h -> {
            if (!allowed.test(h)) return false;
            if (live != null && live.onRoute(h)) return true;
            double east = (h.lon - lon) * scale, north = (h.lat - lat) * 111320;
            if (Math.hypot(east, north) <= 14) return true;
            double ahead = east * dx + north * dy;
            double lateral = Math.abs(east * dy - north * dx);
            return ahead > 0 && lateral <= Math.min(24, 13 + accuracy * 0.5 + ahead * 0.04);
        }, live);
        if (alert == null) {
            if (live != null && live.timer) return null;
            alert = followUp(lat, lon, accuracy, speed, now, allowed, false);
            if (alert == null || alert.passed) return alert;
        } else {
            current = alert.hotspot;
            minRange = live == null ? alert.distance : distance(lat, lon, current.lat, current.lon);
            startX = (current.lon - lon) * scale / Math.max(1, minRange);
            startY = (current.lat - lat) * 111320 / Math.max(1, minRange);
            currentRadius = radiusFor(alert.mode);
            nextStage = stageAt(minRange, currentRadius, speed) + 1;
            lastSample = now;
            exitSamples = 0;
        }
        if (alert != null) {
            lastGpsAlert = now;
            alertLat = lat;
            alertLon = lon;
        }
        return alert;
    }

    private Alert check(double lat, double lon, double speed, long now,
                        java.util.function.Predicate<Hotspot> allowed) {
        return check(lat, lon, speed, now, allowed, null);
    }

    private Alert check(double lat, double lon, double speed, long now,
                        java.util.function.Predicate<Hotspot> allowed, LiveFix live) {
        zones.entrySet().removeIf(entry -> {
            Hotspot zone = entry.getKey();
            if (distance(lat, lon, zone.lat, zone.lon) > 100) leftZone.add(zone);
            return now - entry.getValue() >= COOLDOWN_MS && leftZone.remove(zone);
        });
        String mode = effectiveMode(speed);
        if ("transit".equals(mode)) return null;
        double normalRadius = effectiveRadius(mode, speed);
        boolean ride = live != null && (live.riding || live.braking);
        double entry = ride ? entryRadius(alertSpeed(speed, now, live.accuracy, live), mode, normalRadius) : normalRadius;
        Alert best = null;
        for (Hotspot hotspot : hotspots) {
            double distanceM = distance(lat, lon, hotspot.lat, hotspot.lon);
            Double previousDistance = lastDistance.put(hotspot.id, distanceM);
            double range = distanceM;
            double radius = normalRadius;
            long delay = 0;
            if (live != null && (dx != 0 || dy != 0)) {
                // 路口中心常在隔壁車道。只對行進方向上窄走廊內的點，按前進距離計算。
                if (distanceM > entry + 25 + 15) continue;
                double east = (hotspot.lon - lon) * 111320 * Math.cos(Math.toRadians(lat));
                double north = (hotspot.lat - lat) * 111320;
                double lateral = Math.abs(east * dy - north * dx);
                boolean matched = live.onRoute(hotspot);
                // 重算路線時不使用與實際座標明顯矛盾的舊里程。
                if (matched && hotspot.along - live.progress + 25 < distanceM) continue;
                double ahead = (matched ? hotspot.along - live.progress : east * dx + north * dy) - live.lagMeters;
                if (ahead <= 0) continue;
                boolean nearLane = matched || (ride && lateral <= 14);
                if (nearLane) radius = entry;
                boolean inLane = nearLane || (lateral <= 10 && (live.horizon > 0 || live.lagMeters > 0));
                range = inLane ? ahead : Math.hypot(ahead, lateral);
                if (range > radius && inLane && !live.timer) {
                    double seconds = (ahead - radius) / speed;
                    if (seconds <= live.horizon && live.lagMeters + ahead - radius <= 25)
                        delay = (long) Math.ceil(seconds * 1000);
                }
            }
            if ((range > radius && delay == 0) || !allowed.test(hotspot)) continue;
            boolean repeated = false;
            for (Hotspot zone : zones.keySet()) {
                if (sameJunction(zone, hotspot)) {
                    repeated = true;
                    break;
                }
            }
            if (repeated) continue;

            // 新進入範圍，或比上次靠近超過 0.5 公尺，才算接近路口。
            boolean approaching = previousDistance == null || previousDistance > radius
                    || distanceM < previousDistance - 0.5
                    || (live != null && (live.onRoute(hotspot) || live.timer || (live.braking && range <= radius && range < 25)));
            Long lastAlertTime = lastAlertAt.get(hotspot.id);
            boolean cooldownFinished = lastAlertTime == null || now - lastAlertTime > COOLDOWN_MS;
            if (delay > 0) {
                if (approaching && cooldownFinished && (nextCheckMs == 0 || delay < nextCheckMs))
                    nextCheckMs = delay;
                continue;
            }
            // 距離差不大時優先報高風險。眼前的路口仍優先於較遠的高風險路口。
            boolean nearerThanCurrent = best == null ||
                    range - riskPriority(hotspot) < best.distance - riskPriority(best.hotspot);
            if (approaching && cooldownFinished && nearerThanCurrent) {
                best = new Alert(hotspot, range, mode);
            }
        }
        if (best != null) {
            lastAlertAt.put(best.hotspot.id, now);
            zones.put(best.hotspot, now);
        }
        return best;
    }

    private static int riskPriority(Hotspot hotspot) {
        return "high".equals(hotspot.level) ? 12 : "medium".equals(hotspot.level) ? 6 : 0;
    }

    private static boolean sameJunction(Hotspot a, Hotspot b) {
        double meters = distance(a.lat, a.lon, b.lat, b.lon);
        if (!a.junction.isEmpty() && !b.junction.isEmpty()) {
            return a.junction.equals(b.junction) && meters <= 70;
        }
        return meters <= 35;
    }

    /** 標記為已提醒（App 內模擬行走交給背景服務時，已提醒過的路口不再重複）。 */
    public synchronized void markAlerted(int id, long now) {
        lastAlertAt.put(id, now);
        for (Hotspot hotspot : hotspots) {
            if (hotspot.id == id) zones.put(hotspot, now);
        }
    }

    /** 最近的危險路口（狀態列顯示用）。 */
    public synchronized Object[] nearest(double lat, double lon) {
        Hotspot best = null;
        double nearestDistance = Double.MAX_VALUE;
        for (Hotspot hotspot : hotspots) {
            double distanceM = distance(lat, lon, hotspot.lat, hotspot.lon);
            if (distanceM < nearestDistance) {
                nearestDistance = distanceM;
                best = hotspot;
            }
        }
        return best == null ? null : new Object[]{best, nearestDistance};
    }

    public static double distance(double lat1, double lon1, double lat2, double lon2) {
        double r = 6371000, p1 = Math.toRadians(lat1), p2 = Math.toRadians(lat2);
        double dp = p2 - p1, dl = Math.toRadians(lon2 - lon1);
        double a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
        return 2 * r * Math.asin(Math.sqrt(a));
    }

    private static java.util.Set<Integer> idsOf(List<Hotspot> list) {
        java.util.Set<Integer> ids = new java.util.HashSet<>();
        for (Hotspot hotspot : list) ids.add(hotspot.id);
        return ids;
    }
}
