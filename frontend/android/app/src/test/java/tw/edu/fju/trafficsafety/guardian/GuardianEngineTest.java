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
    public void carAlertsEarlierThanWalking() {
        long t = 0;
        assertNull(e.onLocation(HLAT - 400 * M, HLON, 15, t += 1000));
        GuardianEngine.Alert a = e.onLocation(HLAT - 200 * M, HLON, 15, t += 1000);
        assertNotNull(a);
        assertEquals("car", a.mode);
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
    public void elderModeAlertsEarlier() {
        // 一般步行 60 m 才提醒；長輩模式 ×1.3 = 78 m，在 70 m 就會提醒
        assertNull(e.onLocation(HLAT - 70 * M, HLON, 1.0, 1000));
        GuardianEngine elder = new GuardianEngine();
        elder.setHotspots(Arrays.asList(new GuardianEngine.Hotspot(1, "x", HLAT, HLON, "high", 25)));
        elder.setRadiusScale(1.3);
        assertNotNull(elder.onLocation(HLAT - 70 * M, HLON, 1.0, 1000));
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
}
