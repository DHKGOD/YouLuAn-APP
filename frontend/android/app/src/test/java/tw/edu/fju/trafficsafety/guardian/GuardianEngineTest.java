package tw.edu.fju.trafficsafety.guardian;

import static org.junit.Assert.*;

import java.util.Arrays;
import org.junit.Before;
import org.junit.Test;

/** 守護模式判斷邏輯的單元測試（gradlew testDebugUnitTest）。 */
public class GuardianEngineTest {
    private GuardianEngine e;
    // 測試路口：中正路 / 思源路附近
    private static final double HLAT = 25.0400, HLON = 121.4500;
    private static final double M = 1.0 / 111_000; // 約 1 公尺的緯度

    @Test public void backgroundClockAndPause() {
        GuardianEngine.SimulationClock c = new GuardianEngine.SimulationClock();
        c.change(1000, 1.25, false);
        assertEquals(75, c.distance(61000), 0.001);
        c.change(61000, 5, false);
        c.change(71000, 5, true);
        c.change(81000, 12.5, true);
        assertEquals(125, c.distance(120000), 0.001);
        c.change(120000, 12.5, false);
        assertEquals(150, c.distance(122000), 0.001);
    }

    @Test public void driftAndSingleOutlier() {
        assertFalse(GuardianEngine.acceptMovement(11, 5, 5, 0, 12));
        assertFalse(GuardianEngine.acceptMovement(35, 8, 8, -1, 1));
        assertTrue(GuardianEngine.acceptMovement(35, 8, 8, -1, 2));
        assertTrue(GuardianEngine.acceptMovement(4, 6, 6, 1.4, 1));
    }

    @Before
    public void setUp() {
        e = new GuardianEngine();
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1, "中正路 / 思源路", HLAT, HLON, "high", 25)));
    }

    @Test
    public void walkingTowardHotspotAlertsOnceWithinRadius() {
        long t = 0;
        assertNull(e.onLocation(HLAT - 200 * M, HLON, 1.2, t += 1000)); // 200 m 外：不提醒
        assertNull(e.onLocation(HLAT - 100 * M, HLON, 1.2, t += 1000)); // 100 m：還在範圍外
        GuardianEngine.Alert a = e.onLocation(HLAT - 50 * M, HLON, 1.2, t += 1000); // 50 m：提醒
        assertNotNull(a);
        assertEquals(1, a.hotspot.id);
        assertEquals("foot", a.mode);
        assertEquals(50, a.distance, 2);
        assertNull(e.onLocation(HLAT - 30 * M, HLON, 1.2, t += 1000)); // 冷卻中：不重複
    }

    @Test
    public void markedAlertedIsSkippedUntilCooldown() {
        // App 內模擬行走已提醒過的路口，交給背景服務後不再重複
        long t = 1_000_000;
        e.markAlerted(1, t);
        assertNull(e.onLocation(HLAT - 100 * M, HLON, 1.2, t += 1000));
        assertNull(e.onLocation(HLAT - 40 * M, HLON, 1.2, t += 1000));
        e.onLocation(HLAT - 300 * M, HLON, 1.2, t += GuardianEngine.COOLDOWN_MS); // 冷卻過後離開
        assertNotNull(e.onLocation(HLAT - 40 * M, HLON, 1.2, t += 1000));         // 再次接近才提醒
    }

    @Test
    public void movingAwayDoesNotAlert() {
        long t = 0;
        assertNotNull(e.onLocation(HLAT + 30 * M, HLON, 1.2, t += 1000));            // 一開啟就在範圍內：提醒一次
        assertNull(e.onLocation(HLAT + 40 * M, HLON, 1.2, t += 20 * 60 * 1000));     // 冷卻過後，但正在遠離
        assertNull(e.onLocation(HLAT + 50 * M, HLON, 1.2, t += 1000));
    }

    @Test
    public void radiusStrictlyRespectsUserDistanceAcrossModes() {
        long t = 0;
        assertNull(e.onLocation(HLAT - 200 * M, HLON, 15, t += 1000));
        assertNull(e.onLocation(HLAT - 100 * M, HLON, 15, t += 1000)); // 60m + 小緩衝(<=9m) 外不提早播報
        GuardianEngine.Alert a = e.onLocation(HLAT - 65 * M, HLON, 15, t += 1000);
        assertNotNull(a);
        assertEquals("car", a.mode);
        assertEquals(60, e.radiusFor("car"));
        assertEquals(60, e.radiusFor("bike"));
        assertEquals(60, e.radiusFor("foot"));
        e.setAlertMeters(100);
        assertEquals(100, e.radiusFor("car"));
    }

    @Test
    public void resetAlertsAllowsImmediateRepeat() {
        long t = 0;
        assertNotNull(e.onLocation(HLAT - 50 * M, HLON, 1.2, t += 1000));
        assertNull(e.onLocation(HLAT - 40 * M, HLON, 1.2, t += 1000));
        e.resetAlerts();
        assertNotNull(e.onLocation(HLAT - 50 * M, HLON, 1.2, t += 1000));
    }

    @Test
    public void shortDistanceUsesFewerStages() {
        assertEquals(1, GuardianEngine.usableStages(3, 10));
        assertEquals(1, GuardianEngine.usableStages(3, 40));
        assertEquals(2, GuardianEngine.usableStages(3, 60));
        assertEquals(3, GuardianEngine.usableStages(3, 90));
        e.setStages(3);
        e.setAlertMeters(10);
        assertNotNull(e.onGps(HLAT - 9 * M, HLON, 1, 1000, 4, 0, h -> true)); // 10 m 時仍會提醒一次
    }

    @Test
    public void transitModeIsSilent() {
        e.setUserMode("transit");
        assertNull(e.onLocation(HLAT - 50 * M, HLON, 10, 1000));
        assertNull(e.onLocation(HLAT - 10 * M, HLON, 10, 2000));
    }

    @Test
    public void cooldownExpiresAfterTenMinutes() {
        long t = 1000;
        assertNotNull(e.onLocation(HLAT - 50 * M, HLON, 1, t));
        e.onLocation(HLAT - 300 * M, HLON, 1, t += 60_000);           // 走遠
        assertNull(e.onLocation(HLAT - 50 * M, HLON, 1, t += 60_000)); // 5 分內回來：不提醒
        e.onLocation(HLAT - 300 * M, HLON, 1, t += 60_000);
        assertNotNull(e.onLocation(HLAT - 50 * M, HLON, 1, t += GuardianEngine.COOLDOWN_MS));
    }

    @Test
    public void distanceBoundariesAndLiveChanges() {
        e.setAlertMeters(1);
        assertNull(e.onLocation(HLAT - 11*M, HLON, 1, 1000));
        assertNotNull(e.onLocation(HLAT - 9*M, HLON, 1, 2000));
        setUp();
        e.setAlertMeters(200); // 上限 100 m（步行基準）
        assertNull(e.onLocation(HLAT - 101*M, HLON, 1, 3000));
        assertNotNull(e.onLocation(HLAT - 99*M, HLON, 1, 4000));
        setUp();
        e.setAlertMeters(25);
        assertNull(e.onLocation(HLAT - 38*M, HLON, 1, 5000));
        e.setAlertMeters(37);
        assertNotNull(e.onLocation(HLAT - 36*M, HLON, 1, 6000));
    }

    @Test
    public void autoModeBySpeed() {
        assertEquals("foot", e.effectiveMode(1.3));
        assertEquals("bike", e.effectiveMode(5));
        assertEquals("car", e.effectiveMode(13));
        e.setUserMode("bike");
        assertEquals("bike", e.effectiveMode(13));
    }

    @Test public void sameJunctionAcrossRefreshAndParallelStreet() {
        GuardianEngine.Hotspot parallel = new GuardianEngine.Hotspot(2, "鄰街", HLAT - 20*M, HLON + 35*M, "high", 2);
        GuardianEngine.Hotspot front = new GuardianEngine.Hotspot(3, "中正路 / 思源路", HLAT, HLON, "high", 4);
        e.setHotspots(Arrays.asList(parallel, front));
        assertNull(e.onGps(HLAT-55*M, HLON, 1, 1000, 5, Double.NaN, h -> true));
        assertEquals(3, e.onGps(HLAT-48*M, HLON, 1, 7000, 5, Double.NaN, h -> true).hotspot.id);
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(4, "思源路／中正路", HLAT + 42*M, HLON, "high", 5)));
        assertNull(e.onGps(HLAT-12*M, HLON, 1, 43000, 5, Double.NaN, h -> true));
        assertNull(e.onGps(HLAT, HLON, 1, 55000, 5, Double.NaN, h -> true));
    }

    @Test public void stationaryLocationDoesNotRepeatNearbyAlerts() {
        GuardianEngine.Hotspot a = new GuardianEngine.Hotspot(3, "A", HLAT, HLON, "high", 2);
        GuardianEngine.Hotspot b = new GuardianEngine.Hotspot(4, "B", HLAT + 56*M, HLON, "high", 2);
        e.setHotspots(Arrays.asList(a, b));
        assertNotNull(e.onGps(HLAT, HLON, 0, 1000, 8, Double.NaN, h -> true));
        assertNull(e.onGps(HLAT + 4*M, HLON, 0, 12000, 8, Double.NaN, h -> true));
        assertTrue(GuardianEngine.movementThreshold(22, 22, 0) > 20);
        assertTrue(GuardianEngine.movementThreshold(6, 6, 1.4) <= 5);
    }

    @Test public void differentNearbyJunctionStillWarnsBeforeArrival() {
        GuardianEngine.Hotspot first = new GuardianEngine.Hotspot(3, "甲路 / 乙路", HLAT, HLON, "medium", 2);
        GuardianEngine.Hotspot second = new GuardianEngine.Hotspot(4, "甲路 / 丙路", HLAT + 42*M, HLON, "high", 6);
        e.setHotspots(Arrays.asList(first, second));
        assertEquals(3, e.onGps(HLAT - 26*M, HLON, 3, 1000, 6, 0, h -> true).hotspot.id);
        assertNull(e.onGps(HLAT - 20*M, HLON, 3, 2000, 6, 0, h -> true));
        assertEquals(4, e.onGps(HLAT + 5*M, HLON, 3, 4500, 6, 0, h -> true).hotspot.id);
        assertNull(e.onGps(HLAT + 40*M, HLON, 3, 8000, 6, 0, h -> true));
    }

    @Test public void comparableDistancePrefersSevereRisk() {
        GuardianEngine.Hotspot low = new GuardianEngine.Hotspot(3, "甲路 / 乙路", HLAT, HLON, "low", 2);
        GuardianEngine.Hotspot high = new GuardianEngine.Hotspot(4, "甲路 / 丙路", HLAT + 8*M, HLON, "high", 6);
        e.setHotspots(Arrays.asList(low, high));
        assertEquals(4, e.onGps(HLAT - 30*M, HLON, 3, 1000, 6, 0, h -> true).hotspot.id);
    }

    private GuardianEngine.Alert fix(double before, long time) {
        return e.onGps(HLAT - before*M, HLON, 2, time, 4, 0, h -> true);
    }

    @Test public void stageCountsAndExit() {
        for (int n : new int[]{1,2,3}) {
            e = new GuardianEngine();
            e.setAlertMeters(90);
            e.setStages(n);
            e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1,"甲 / 乙",HLAT,HLON,"high",5)));
            int count = 0;
            long time = 0;
            for (double d : new double[]{88,70,50,35,22,10,3}) {
                if (fix(d, time+=5000) != null) count++;
            }
            assertEquals(n,count);
            assertNull(fix(-15,time+=5000));
            assertTrue(fix(-19,time+=2000).passed);
            assertNull(fix(-25,time+=4000));
        }
    }

    @Test public void noPassForTurnBackOrDrift() {
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1,"甲 / 乙",HLAT,HLON,"high",5)));
        assertNotNull(fix(42,1000));
        assertNull(fix(7,6000));
        assertNull(fix(10,10000));
        assertNull(fix(22,14000));
        assertNull(fix(30,18000));
    }

    @Test public void isolatedIntersectionSaysPassedOnce() {
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1,"甲 / 乙",HLAT,HLON,"high",5)));
        long time = 0;
        assertNotNull(fix(59, time += 5000));
        for (double d : new double[]{50,34,24,14,3}) assertNull(fix(d, time += 5000));
        assertNull(fix(-15, time += 5000));
        GuardianEngine.Alert pass = fix(-19, time += 2000);
        assertNotNull(pass);
        assertTrue(pass.passed);
        assertNull(fix(-25, time += 4000));
    }

    @Test public void denseIntersectionsWaitUntilWholeZoneIsPassed() {
        // 甲路口在 0 m，丙路口在北方 100 m：通過甲時丙已在提醒範圍＋30 m 內，不能中途說「通過」
        e.setHotspots(Arrays.asList(
                new GuardianEngine.Hotspot(1,"甲 / 乙",HLAT,HLON,"high",5),
                new GuardianEngine.Hotspot(2,"丙 / 丁",HLAT + 100*M,HLON,"high",5)));
        long time = 0;
        GuardianEngine.Alert first = fix(59, time += 5000);
        assertNotNull(first);
        assertEquals(1, first.hotspot.id);
        for (double d : new double[]{50,34,24,14,3}) assertNull(fix(d, time += 5000));
        assertNull(fix(-15, time += 5000));
        assertNull(fix(-19, time += 2000)); // 密集區：不說「通過」
        GuardianEngine.Alert second = fix(-41, time += 5000);
        assertNotNull(second);
        assertFalse(second.passed);
        assertEquals(2, second.hotspot.id);
        for (double d : new double[]{-50,-66,-76,-86,-97}) {
            GuardianEngine.Alert a = fix(d, time += 5000);
            assertTrue(a == null || !a.passed);
        }
        assertNull(fix(-115, time += 5000));
        GuardianEngine.Alert pass = fix(-119, time += 2000);
        assertNotNull(pass);
        assertTrue(pass.passed);
        assertEquals(2, pass.hotspot.id);
    }

    @Test public void denseAlreadyAlertedNextIsFollowedWithoutPass() {
        // 兩個路口很近，第二個在通過第一個前就已提醒：只在最後說一次「通過」
        e.setHotspots(Arrays.asList(
                new GuardianEngine.Hotspot(1,"甲 / 乙",HLAT,HLON,"high",5),
                new GuardianEngine.Hotspot(2,"丙 / 丁",HLAT + 45*M,HLON,"high",5)));
        long time = 0;
        int passes = 0;
        for (double d = 59; d >= -80; d -= 4) {
            GuardianEngine.Alert a = fix(d, time += 3600);
            if (a != null && a.passed) { passes++; assertEquals(2, a.hotspot.id); }
        }
        assertEquals(1, passes);
    }

    @Test public void simulationClockSupportsPauseReverseAndClamp() {
        GuardianEngine.SimulationClock c = new GuardianEngine.SimulationClock();
        c.change(1000, 5, false, false);
        assertEquals(50, c.distance(11000), 0.001);
        c.change(11000, 5, true, false);
        assertEquals(50, c.distance(21000), 0.001);
        c.change(21000, 5, false, true); // 倒退
        assertEquals(20, c.distance(27000), 0.001);
        assertEquals(0, c.distance(40000), 0.001); // 倒退到起點不為負
    }

    @Test public void reverseAndResetReplaysIntersectionAlert() {
        long t = 0;
        assertNotNull(fix(55, t += 5000));
        assertNull(fix(25, t += 5000));
        // 模擬倒退切回前進時清除冷卻與方向，再次接近同一路口必須重新提醒
        e.resetAlerts();
        e.resetDirection();
        GuardianEngine.Alert replay = fix(50, t += 5000);
        assertNotNull(replay);
        assertEquals(1, replay.hotspot.id);
        assertFalse(replay.passed);
    }

    @Test public void routeBearingFollowsRouteForwardAndReverseEvenWithDenseStart() {
        double eastM = 1.0 / (111_000 * Math.cos(Math.toRadians(HLAT)));
        // 起點包含一個只差 0.2 公尺的密集節點，確認不會因重疊點輸出 0° 正北
        java.util.List<double[]> eastRoute = Arrays.asList(
                new double[]{HLAT, HLON},
                new double[]{HLAT, HLON + 0.2 * eastM},
                new double[]{HLAT, HLON + 100 * eastM}
        );
        double[] cum = new double[]{0, 0.2, 100};
        float fwdStart = GuardianEngine.routeBearing(eastRoute, cum, 0, false);
        float fwdEnd = GuardianEngine.routeBearing(eastRoute, cum, 100, false);
        float revMid = GuardianEngine.routeBearing(eastRoute, cum, 50, true);
        assertEquals(90f, fwdStart, 2f);
        assertEquals(90f, fwdEnd, 2f);
        assertEquals(270f, revMid, 2f);
    }

    @Test public void leadTimeCompensationEnsuresSpeechFinishesBeforeIntersectionAcrossSpeeds() {
        // 量化驗證：1x 步行、2x、4x 模擬與騎車勻速移動（250ms tick），每段預警都在進路口前播完，且「通過」剛過路口即刻觸發
        double[] speeds = new double[]{1.4, 2.8, 5.6, 6.0};
        for (double spd : speeds) {
            GuardianEngine sim = new GuardianEngine();
            sim.setAlertMeters(60);
            sim.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1, "中正路 / 思源路", HLAT, HLON, "high", 20)));
            long t = 0;
            double distBefore = 260.0; // 起點距路口 260 公尺
            double warnedAt = -1;
            double passedAt = Double.NaN;
            while (distBefore >= -40.0) {
                t += 250;
                distBefore -= spd * 0.25;
                GuardianEngine.Alert a = sim.onGps(HLAT - distBefore * M, HLON, spd, t, 5, 0, h -> true);
                if (a != null && !a.passed && warnedAt < 0) warnedAt = distBefore;
                if (a != null && a.passed && Double.isNaN(passedAt)) {
                    passedAt = -distBefore; // 超過路口中心的距離（正值）
                    break;
                }
            }
            assertTrue("speed=" + spd + " 必須提前觸發預警", warnedAt > 0);
            // 觸發點緊貼使用者設定（60m + 最多 15m 緩衝）且在進路口前觸發
            assertTrue("speed=" + spd + " warnedAt=" + warnedAt + " 必須貼近 60m 設定不暴衝",
                    warnedAt >= 55 && warnedAt <= 76);
            assertFalse("speed=" + spd + " 必須觸發通過", Double.isNaN(passedAt));
            assertTrue("speed=" + spd + " passedAt=" + passedAt + " 通過必須在剛過路口 10 公尺內即刻觸發",
                    passedAt >= 3.5 && passedAt <= 10.5);
        }
    }

    @Test public void denseIntersectionsAt4xSpeedPassImmediatelyAfterLeavingZone() {
        GuardianEngine sim = new GuardianEngine();
        sim.setAlertMeters(60);
        sim.setHotspots(Arrays.asList(
                new GuardianEngine.Hotspot(1, "甲 / 乙", HLAT, HLON, "high", 15),
                new GuardianEngine.Hotspot(2, "丙 / 丁", HLAT + 65 * M, HLON, "high", 15)));
        double spd = 5.6; // 4x 步行
        long t = 0;
        double pos = -160.0; // 0 = 第一路口, 65 = 第二路口
        int alerts = 0, passes = 0;
        double passPos = Double.NaN;
        while (pos <= 110.0) {
            t += 250;
            pos += spd * 0.25;
            GuardianEngine.Alert a = sim.onGps(HLAT + pos * M, HLON, spd, t, 5, 0, h -> true);
            if (a != null) {
                if (a.passed) { passes++; passPos = pos; }
                else alerts++;
            }
        }
        assertTrue("兩個密集路口應觸發預警", alerts >= 1);
        assertEquals("密集路口僅在離開整區後播報一次通過", 1, passes);
        assertTrue("離開第二路口後應在 10 公尺內即刻通過，實際=" + (passPos - 65), passPos >= 68 && passPos <= 76);
    }

    @Test public void realGpsBackgroundGuardianFullLifecycleAndReset() {
        // 模擬非模擬「全方位背景守候」真實 GPS 流程：下載熱點 → 持續背景定位 → 接近觸發預警 → 通過 → 停止重置
        GuardianEngine bg = new GuardianEngine();
        bg.setUserMode("auto");
        bg.setAlertMeters(60);
        bg.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(10, "幸福路 / 中港路", HLAT, HLON, "high", 30)));
        long t = 10_000;
        boolean warned = false, passed = false;
        double d = 120.0;
        while (d >= -25.0) {
            t += 500; // 對應 LocationRequest 500ms
            d -= 1.5 * 0.5;
            GuardianEngine.Alert a = bg.onGps(HLAT - d * M, HLON, 1.5, t, 6.0, 0, h -> true);
            if (a != null && !a.passed) warned = true;
            if (a != null && a.passed) passed = true;
        }
        assertTrue("全方位背景守候真實定位應觸發預警", warned);
        assertTrue("全方位背景守候通過路口應觸發通過", passed);
        // 停止後重置：再次接近同一路口可重新觸發
        bg.resetAlerts();
        bg.resetDirection();
        bg.onGps(HLAT - 47 * M, HLON, 1.5, t + 5000, 6.0, 0, h -> true);
        assertNotNull(bg.onGps(HLAT - 40 * M, HLON, 1.5, t + 9500, 6.0, 0, h -> true));
    }

    @Test public void tenMeterSettingTriggersNearTenMetersOnceAcrossAllSpeeds() {
        // 針對使用者實測回饋：設定 10 公尺時，無論步行、騎車或 2x/4x/10x 模擬，
        // 絕不在 45m 或 110m 提早播報，只在 ~10–14m 觸發 1 次預警＋離開時 1 次「通過」。
        double[] speeds = new double[]{1.25, 2.5, 5.0, 12.5};
        for (double spd : speeds) {
            GuardianEngine sim = new GuardianEngine();
            sim.setAlertMeters(10);
            sim.setStages(3);
            sim.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1, "中正路 / 思源路", HLAT, HLON, "high", 20)));
            long t = 0;
            double d = 130.0;
            int warns = 0, passes = 0;
            double firstWarnAt = -1;
            while (d >= -30.0) {
                t += 250;
                d -= spd * 0.25;
                GuardianEngine.Alert a = sim.onGps(HLAT - d * M, HLON, spd, t, 5, 0, h -> true);
                if (a != null) {
                    if (a.passed) passes++;
                    else {
                        warns++;
                        if (firstWarnAt < 0) firstWarnAt = d;
                    }
                }
            }
            assertEquals("speed=" + spd + " 設定 10m 時每個路口只應預警 1 次", 1, warns);
            assertTrue("speed=" + spd + " 預警應在 ~10–14m 內，不應在 45m/110m 提早，實際=" + firstWarnAt,
                    firstWarnAt >= 5.0 && firstWarnAt <= 14.5);
            assertEquals("speed=" + spd + " 離開路口應觸發 1 次通過", 1, passes);
        }
    }

    private GuardianEngine.Alert live(double metres, double speed, long ms, double age, boolean stable) {
        return e.onLiveGps(HLAT - metres * M, HLON, speed, ms, 5, 0, age, 1, stable, false, h -> true);
    }

    // 合成直線軌跡，固定傳輸延遲 500ms，改變第一筆定位與進路口的時間差。
    @Test public void commuteAcross240SamplingPhases() {
        for (double speed : new double[]{1.4, 5, 10, 15}) {
            for (int step : new int[]{500, 1000}) {
                for (int phase = 0; phase < step; phase += 25) {
                    setUp();
                    e.setAlertMeters(10);
                    double triggered = Double.NaN;
                    for (int ms = phase; ms < 120000; ms += step) {
                        double actual = 100 - speed * ms / 1000.;
                        if (actual < 0) break;
                        double lat = HLAT - (actual + speed * .5) / 111320;
                        GuardianEngine.Alert a = e.onLiveGps(lat, HLON, speed, ms, 5, 0,
                                .5, step / 1000., ms > phase, false, h -> true);
                        long wait = e.nextCheckMs();
                        if (a == null && wait > 0 && wait < step) {
                            a = e.onLiveGps(lat, HLON, speed, ms + wait, 5, 0,
                                    .5 + wait / 1000., step / 1000., true, true, h -> true);
                            actual -= speed * wait / 1000.;
                        }
                        if (a != null) {
                            triggered = actual;
                            break;
                        }
                    }
                    assertEquals("speed=" + speed + " phase=" + phase, speed >= 3 ? 10 + 12 + speed : 10, triggered, .1);
                }
            }
        }
    }

    @Test public void thresholdBetweenGpsUpdatesUsesOneShortTimer() {
        e.setAlertMeters(10);
        assertNull(live(40, 10, 1000, .5, true));
        long delay = e.nextCheckMs();
        assertTrue(delay >= 290 && delay <= 320);
        GuardianEngine.Alert a = e.onLiveGps(HLAT - 40*M, HLON, 10, 1000 + delay,
                5, 0, .5 + delay / 1000., 1, true, true, h -> true);
        assertNotNull(a);
        assertEquals(32, a.distance, .03);
        assertEquals(0, e.nextCheckMs());
    }

    @Test public void stoppingCancelsProjection() {
        e.setAlertMeters(10);
        assertNull(live(40, 10, 1000, .5, true));
        assertTrue(e.nextCheckMs() > 0);
        assertNull(live(35, 0, 1150, 0, false));
        assertEquals(0, e.nextCheckMs());
    }

    @Test public void slowingDoesNotPullWarningCloserToJunction() {
        e.setAlertMeters(10);
        assertNull(live(36, 10, 1000, 0, false));
        assertNotNull(live(29, 4, 2000, 0, false));
        assertNull(live(25, 0, 3000, 0, false));
    }

    @Test public void slowApproachExpiresWithoutExtrapolatingOldSpeed() {
        e.setAlertMeters(10);
        assertNull(live(40, 10, 1000, 0, false));
        assertNull(live(29, 4, 3000, 0, false));
        assertEquals(0, e.nextCheckMs());
    }

    @Test public void slowingIntoAnotherStreetDoesNotCarryForwardOldHeading() {
        e.setAlertMeters(10);
        assertNull(live(37, 10, 1000, 0, false));
        assertNull(e.onLiveGps(HLAT-20*M, HLON, 2, 2500, 5, 90, 0, 1, false, false, h -> true));
    }

    @Test public void alongRoadAlertDoesNotRepeatOnTimerOrAfterStopping() {
        e.setAlertMeters(10);
        e.setRoute(corner());
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(54, "轉角", HLAT,
                HLON+18/100900., "high", 9, 68, 0)));
        assertNull(live(20, 10, 1000, 0, true));
        long wait = e.nextCheckMs();
        assertTrue(wait >= 590 && wait <= 620);
        assertNotNull(e.onLiveGps(HLAT-20*M, HLON, 10, 1000+wait, 5, 0, wait/1000., 1, true, true, h -> true));
        assertNull(live(10, 0, 3000, 0, false));
    }

    // 時速 36 km、每秒一筆。只比較「轉彎前」是否已通知，並非整體命中率。
    @Test public void compareBeforeTurnAcrossNinetySyntheticApproaches() {
        assertEquals(0, beforeTurnCount(false));
        assertEquals(90, beforeTurnCount(true));
    }

    private int beforeTurnCount(boolean match) {
        int hits = 0;
        for (int offset = 15; offset <= 23; offset++) {
            for (int phase = 0; phase < 10; phase++) {
                GuardianEngine engine = new GuardianEngine();
                engine.setAlertMeters(10);
                if (match) engine.setRoute(corner());
                engine.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(54, "轉角", HLAT,
                        HLON+offset/100900., "high", 9, 50+offset, 0)));
                for (int left = 50-phase; left > 0; left -= 10) {
                    long now = (55-left)*100L;
                    double lat = HLAT - left*M;
                    boolean steady = left <= 40;
                    GuardianEngine.Alert a = engine.onLiveGps(lat, HLON, 10, now,
                            5, 0, 0, 1, steady, false, h -> true);
                    long delay = engine.nextCheckMs();
                    if (a == null && delay > 0 && delay < left*100)
                        a = engine.onLiveGps(lat, HLON, 10, now+delay, 5, 0,
                                delay/1000., 1, steady, true, h -> true);
                    if (a != null) {
                        hits++;
                        break;
                    }
                }
            }
        }
        return hits;
    }

    private RouteProgress corner() {
        return new RouteProgress(new double[][] {
            {HLAT-50*M, HLON}, {HLAT, HLON}, {HLAT, HLON+40/100900.}
        });
    }

    @Test public void turnUsesRemainingRouteInsteadOfStraightLine() {
        e.setAlertMeters(10);
        e.setRoute(corner());
        e.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(54, "轉角", HLAT,
                HLON+18/100900., "high", 9, 68, 0)));
        assertNull(live(22, 10, 1000, 0, false));
        GuardianEngine.Alert a = live(12, 10, 2000, 0, false);
        assertNotNull(a);
        assertEquals(30, a.distance, .3);
    }

    @Test public void routeMatchRejectsWrongHeadingParallelStreetAndCrossing() {
        RouteProgress r = corner();
        assertTrue(Double.isNaN(r.match(HLAT-25*M, HLON, 0,-1,10,1000,false)));
        assertTrue(Double.isNaN(r.match(HLAT-25*M, HLON+22/100900.,0,1,10,1000,false)));
        RouteProgress loop = new RouteProgress(new double[][] {
            {HLAT-50*M, HLON}, {HLAT, HLON}, {HLAT-50*M, HLON}, {HLAT, HLON}
        });
        assertTrue(Double.isNaN(loop.match(HLAT-25*M, HLON, 0,1,10,1000,false)));
    }

    @Test public void liveCommuteWarnsBeforeBrakingAndOnlyOnce() {
        e.setAlertMeters(10);
        assertNull(live(48, 10, 1000, .5, true));
        GuardianEngine.Alert a = live(36.9, 10, 2000, .51, true);
        assertNotNull(a);
        assertEquals(32, a.distance, .2);
        for (long time : new long[]{3000, 9000, 19000}) assertNull(live(8, 0, time, .1, false));
    }

    @Test public void lateFixCannotAnnounceAPassedJunctionAsAhead() {
        e.setAlertMeters(10);
        assertNull(live(8, 12, 1000, .9, true));
        assertNull(live(-4, 12, 2000, .1, true));
        assertNull(live(8, 12, 3000, 2.5, false));
    }

    @Test public void projectionNeedsSteadyMotionAndFreshAccurateFixes() {
        assertTrue(GuardianEngine.steadyMotion(.5, 8, 8, 355, 4, 4));
        assertFalse(GuardianEngine.steadyMotion(.5, 8, 8, 355, 4, 0));
        assertFalse(GuardianEngine.steadyMotion(.5, 8, 8, 0, 90, 4));
        assertFalse(GuardianEngine.steadyMotion(.5, 8, 1, 0, 1, 2));
        assertFalse(GuardianEngine.steadyMotion(.5, 8, 8, 0, 1, 40));
        e.setAlertMeters(10);
        assertNull(live(40, 12, 1000, .8, false));
        assertNull(e.onLiveGps(HLAT - 18*M, HLON, 12, 2000, 25, 0, .8, 1, true, false, h -> true));
        assertNull(live(26, 0, 3000, .6, false));
    }

    @Test public void liveDistanceRespectsRouteAndLateralOffset() {
        e.setAlertMeters(10);
        double lon = HLON + 9 / 100900.0;
        assertNull(e.onLiveGps(HLAT - 13*M, lon, 6, 500, 5, 0, 0, .5, true, false, h -> false));
        assertNotNull(e.onLiveGps(HLAT - 12*M, lon, 6, 1000, 5, 0, 0, .5, true, false, h -> true));
        setUp();
        e.setAlertMeters(10);
        assertNull(e.onLiveGps(HLAT - 12*M, HLON + 25 / 100900.0, 6, 1000, 5, 0, 0, .5, true, false, h -> true));
    }

    @Test public void scooterAtRedLightWithOffsetCentreAlertsOnceEvenWhenGpsSkipsTheApproach() {
        e.setAlertMeters(10);
        assertNull(live(55, 11, 1000, .1, false));
        // 中心點在停等區前 19m、橫向 11m，煞停後不再有速度與方位。
        for (int i = 0; i < 10; i++) {
            GuardianEngine.Alert a = e.onLiveGps(HLAT - 19*M, HLON + 11/100900., 0, 4300 + i*1000,
                    8, Double.NaN, .3, 1, false, false, h -> true);
            if (i == 0) assertNotNull(a);
            else assertNull(a);
        }
    }

    @Test public void ridingDoesNotWidenAnAdjacentStreetOrWarnAfterCrossing() {
        e.setAlertMeters(10);
        assertNull(live(65, 12, 1000, .2, true));
        assertNull(e.onLiveGps(HLAT - 18*M, HLON + 22/100900., 12, 2000, 7, 0, .3, 1, true, false, h -> true));
        assertNull(live(-6, 12, 3000, .2, true));
        assertNull(live(-7, 0, 4000, .2, false));
    }

    @Test public void voiceDelayAdaptationIsBounded() {
        e.setAlertMeters(10);
        for (int i = 0; i < 30; i++) e.recordSpeechDelay(1800);
        assertNull(live(42, 10, 1000, .1, true));
        assertNotNull(live(38, 10, 2000, .1, true));
    }

    @Test public void cruiseBridgesOneSecondWithoutMovingTheRealPosition() {
        GuardianEngine.MotionWindow samples = new GuardianEngine.MotionWindow();
        for (int i = 0; i < 4; i++)
            samples.add(i*250, i%2 == 0 ? 9.8 : 10.2, i%2 == 0 ? 359 : 1, 5, 2.5);
        assertTrue(samples.cruising);
        assertEquals(10, samples.speed, .01);
        e.setAlertMeters(10);
        // 最後一筆距離約 41m，回傳耗時 0.1 秒。若後續斷訊，約 0.8 秒後跨進提醒區。
        double lat = HLAT - 41 / 111320.;
        assertNull(e.onLiveGps(lat, HLON, 10.2, 1000, 5, 1, .1, .25, true, false, samples, h -> true));
        long wait = e.nextCheckMs();
        assertTrue(wait >= 799 && wait <= 801);
        GuardianEngine.Alert a = e.onLiveGps(lat, HLON, 10.2, 1000+wait, 5, 1,
                .1 + wait/1000., .25, true, true, samples, h -> true);
        assertNotNull(a);
        assertFalse(a.passed);
        assertEquals(0, e.nextCheckMs());
        assertNull(e.onLiveGps(lat, HLON, 10.2, 4000, 5, 1, 3, .25, true, true, samples, h -> true));
    }

    @Test public void brakingTurningOrUncertainFixEndsCruise() {
        for (double[] change : new double[][]{{0,0,6},{7,0,6},{10,30,6},{10,0,25}}) {
            GuardianEngine.MotionWindow samples = new GuardianEngine.MotionWindow();
            for (int i = 0; i < 4; i++) samples.add(i*300, 10, 0, 5, 3);
            assertTrue(samples.cruising);
            samples.add(1200, change[0], change[1], change[2], 3);
            assertFalse(samples.cruising);
        }
    }

    @Test public void serviceTimingAndConciseVoiceConstants() {
        assertEquals(250L, GuardianService.SIM_TICK_MS);
        assertTrue(GuardianService.SPEECH_RATE >= 1.15f && GuardianService.SPEECH_RATE <= 1.3f);
        assertEquals("前方60公尺危險", GuardianService.voiceText(59));
        assertEquals("前方危險", GuardianService.voiceText(4));
    }
}
