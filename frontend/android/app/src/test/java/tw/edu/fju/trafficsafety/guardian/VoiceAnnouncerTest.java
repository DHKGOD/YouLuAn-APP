package tw.edu.fju.trafficsafety.guardian;

import static org.junit.Assert.*;

import org.junit.Test;

public class VoiceAnnouncerTest {

    @Test
    public void computePlaybackGain_attenuatesBelowHalfAndBoostsAboveHalf() {
        VoiceAnnouncer.GainProfile low = VoiceAnnouncer.computePlaybackGain(0.2f);
        assertEquals(0.4f, low.playerVolume, 0.001f);
        assertEquals(0, low.gainMb);

        VoiceAnnouncer.GainProfile mid = VoiceAnnouncer.computePlaybackGain(0.5f);
        assertEquals(1.0f, mid.playerVolume, 0.001f);
        assertEquals(0, mid.gainMb);

        VoiceAnnouncer.GainProfile sixty = VoiceAnnouncer.computePlaybackGain(0.6f);
        assertEquals(1.0f, sixty.playerVolume, 0.001f);
        assertEquals(240, sixty.gainMb);

        VoiceAnnouncer.GainProfile ninety = VoiceAnnouncer.computePlaybackGain(0.9f);
        assertEquals(1.0f, ninety.playerVolume, 0.001f);
        assertEquals(960, ninety.gainMb);

        VoiceAnnouncer.GainProfile full = VoiceAnnouncer.computePlaybackGain(1.0f);
        assertEquals(1.0f, full.playerVolume, 0.001f);
        assertEquals(1200, full.gainMb);
    }

    @Test
    public void computePlaybackGain_clampsOutOfRangeValues() {
        VoiceAnnouncer.GainProfile tooLow = VoiceAnnouncer.computePlaybackGain(-0.5f);
        assertEquals(0.4f, tooLow.playerVolume, 0.001f);
        assertEquals(0, tooLow.gainMb);

        VoiceAnnouncer.GainProfile tooHigh = VoiceAnnouncer.computePlaybackGain(2.0f);
        assertEquals(1.0f, tooHigh.playerVolume, 0.001f);
        assertEquals(1200, tooHigh.gainMb);
    }

    @Test
    public void focusTracker_staleStopFromInterruptedUtteranceNeverReleasesNewFocus() {
        VoiceAnnouncer.FocusTracker tracker = new VoiceAnnouncer.FocusTracker();

        VoiceAnnouncer.FocusTracker.StartResult u1 = tracker.beginUtterance();
        assertTrue(u1.shouldRequestFocus);
        assertTrue(tracker.isActive(u1.seq));

        // 第二句立即打斷第一句：因已持有焦點，不重複 requestAudioFocus
        VoiceAnnouncer.FocusTracker.StartResult u2 = tracker.beginUtterance();
        assertFalse(u2.shouldRequestFocus);
        assertFalse(tracker.isActive(u1.seq));
        assertTrue(tracker.isActive(u2.seq));

        // 第一句遲來的 onStop/onDone 絕對不能釋放第二句的焦點
        assertFalse(tracker.shouldScheduleRelease(u1.seq));
        assertFalse(tracker.shouldAbandonNow(u1.seq));

        // 第二句播完 -> 排程延遲釋放
        assertTrue(tracker.shouldScheduleRelease(u2.seq));

        // 延遲期間第三句進來 -> 接續焦點，第二句排程到期時不得釋放
        VoiceAnnouncer.FocusTracker.StartResult u3 = tracker.beginUtterance();
        assertFalse(u3.shouldRequestFocus);
        assertFalse(tracker.shouldAbandonNow(u2.seq));

        // 第三句播完且延遲到期 -> 正式釋放焦點
        assertTrue(tracker.shouldScheduleRelease(u3.seq));
        assertTrue(tracker.shouldAbandonNow(u3.seq));

        // 下一次新播報會重新取得焦點
        VoiceAnnouncer.FocusTracker.StartResult u4 = tracker.beginUtterance();
        assertTrue(u4.shouldRequestFocus);
    }

    @Test
    public void focusTracker_resetAndAbandonClearsState() {
        VoiceAnnouncer.FocusTracker tracker = new VoiceAnnouncer.FocusTracker();
        assertFalse(tracker.resetAndAbandon());

        VoiceAnnouncer.FocusTracker.StartResult u1 = tracker.beginUtterance();
        assertTrue(tracker.resetAndAbandon());
        assertFalse(tracker.isActive(u1.seq));
        assertFalse(tracker.shouldScheduleRelease(u1.seq));
        assertFalse(tracker.resetAndAbandon());
    }

    @Test
    public void computeDuckLeadInMs_waitsOnlyWhenNewlyAcquiredAndUnderThreshold() {
        assertEquals(VoiceAnnouncer.DUCK_LEAD_IN_MS, VoiceAnnouncer.computeDuckLeadInMs(true, 0L));
        assertEquals(30L, VoiceAnnouncer.computeDuckLeadInMs(true, 60L));
        assertEquals(0L, VoiceAnnouncer.computeDuckLeadInMs(true, 120L));
        assertEquals(0L, VoiceAnnouncer.computeDuckLeadInMs(false, 0L));
    }

    @Test
    public void cacheKey_isDeterministicRateSensitiveAndHidesPlaintext() {
        String k1 = VoiceAnnouncer.cacheKey(1.22f, "前方60公尺危險");
        String k2 = VoiceAnnouncer.cacheKey(1.22f, "前方60公尺危險");
        String k3 = VoiceAnnouncer.cacheKey(1.22f, "前方80公尺危險");
        String k4 = VoiceAnnouncer.cacheKey(1.00f, "前方60公尺危險");
        assertEquals(k1, k2);
        assertNotEquals(k1, k3);
        assertNotEquals(k1, k4);
        assertTrue(k1.startsWith("u_"));
        assertFalse(k1.contains("前方"));
        assertFalse(k1.contains("60"));
    }
}
