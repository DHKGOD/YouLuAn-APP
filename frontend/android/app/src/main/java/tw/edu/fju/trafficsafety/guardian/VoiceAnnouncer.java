package tw.edu.fju.trafficsafety.guardian;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.audiofx.LoudnessEnhancer;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 全 App 共用的原生導航語音播報器（背景守護、Google 地圖模擬、App 內模擬、設定頁試聽統一走此通道）。
 *
 * <p>解決兩大通勤實測痛點：
 * <ul>
 *   <li>確實壓低其他 App（音樂、影片、遊戲）音量：統一管理單一 {@link AudioFocusRequest}
 *       （{@code AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK} + {@code USAGE_ASSISTANCE_NAVIGATION_GUIDANCE}
 *       + {@code CONTENT_TYPE_SPEECH} + 明確 listener），播報前預留短暫降音前導時間、播完後延遲釋放焦點，
 *       並以單調遞增序號防止舊句 {@code onStop} 誤釋放新句的音訊焦點。</li>
 *   <li>放大語音響度：以 {@code synthesizeToFile} 合成快取 WAV，改由 {@link MediaPlayer} 搭配
 *       {@link LoudnessEnhancer} 輸出（50% 以上線性提供最高 +1200 mB / +12 dB 增益）；若裝置不支援或失敗，
 *       自動無縫降級為 {@code tts.speak}，確保播報永不靜默。</li>
 * </ul>
 */
public final class VoiceAnnouncer {
    static final long DUCK_LEAD_IN_MS = 90L;
    static final long FOCUS_RELEASE_DELAY_MS = 220L;
    static final int MAX_GAIN_MB = 1200;
    private static final int MAX_CACHE_FILES = 24;
    private static final long PENDING_TTL_MS = 2000L;
    private static final int MIN_VALID_WAV_BYTES = 45;

    private static volatile VoiceAnnouncer shared;

    public static VoiceAnnouncer get(Context context) {
        if (shared == null) {
            synchronized (VoiceAnnouncer.class) {
                if (shared == null) {
                    shared = new VoiceAnnouncer(context.getApplicationContext());
                }
            }
        }
        return shared;
    }

    /** 依使用者 20%～100% 音量設定換算 MediaPlayer 音量與 LoudnessEnhancer 增益（mB）。 */
    static final class GainProfile {
        final float playerVolume;
        final int gainMb;

        GainProfile(float playerVolume, int gainMb) {
            this.playerVolume = playerVolume;
            this.gainMb = gainMb;
        }
    }

    static GainProfile computePlaybackGain(float rawVolume) {
        float vol = Math.max(0.2f, Math.min(1.0f, rawVolume));
        if (vol <= 0.5f) {
            float playerVol = Math.max(0.2f, Math.min(1.0f, vol * 2.0f));
            return new GainProfile(playerVol, 0);
        }
        int gainMb = Math.round((vol - 0.5f) * (MAX_GAIN_MB * 2f));
        gainMb = Math.max(0, Math.min(MAX_GAIN_MB, gainMb));
        return new GainProfile(1.0f, gainMb);
    }

    /** 新取得音訊焦點時，計算還需等待多久讓系統完成背景音樂降音淡出。 */
    static long computeDuckLeadInMs(boolean newlyAcquired, long elapsedSinceFocusMs) {
        if (!newlyAcquired) return 0L;
        long clampedElapsed = Math.max(0L, elapsedSinceFocusMs);
        return Math.max(0L, DUCK_LEAD_IN_MS - clampedElapsed);
    }

    /** 產生不含明文路名或句子的短雜湊快取鍵。 */
    static String cacheKey(float speechRate, String text) {
        String input = String.format(Locale.US, "%.2f|%s", speechRate, text == null ? "" : text);
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(18);
            sb.append("u_");
            for (int i = 0; i < 8; i++) {
                sb.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            return "u_" + Integer.toHexString(input.hashCode());
        }
    }

    /**
     * 純狀態機：追蹤播報序號與音訊焦點持有狀態，徹底杜絕舊句 onStop/onDone 誤釋放新句焦點的競爭條件。
     */
    static final class FocusTracker {
        private long activeSeq;
        private boolean holdingFocus;
        private boolean releaseScheduled;

        static final class StartResult {
            final long seq;
            final boolean shouldRequestFocus;

            StartResult(long seq, boolean shouldRequestFocus) {
                this.seq = seq;
                this.shouldRequestFocus = shouldRequestFocus;
            }
        }

        StartResult beginUtterance() {
            activeSeq++;
            releaseScheduled = false;
            boolean needRequest = !holdingFocus;
            holdingFocus = true;
            return new StartResult(activeSeq, needRequest);
        }

        boolean isActive(long seq) {
            return seq == activeSeq;
        }

        boolean shouldScheduleRelease(long seq) {
            if (seq != activeSeq || !holdingFocus) return false;
            releaseScheduled = true;
            return true;
        }

        boolean shouldAbandonNow(long seq) {
            if (seq != activeSeq || !holdingFocus || !releaseScheduled) return false;
            holdingFocus = false;
            releaseScheduled = false;
            return true;
        }

        boolean resetAndAbandon() {
            activeSeq++;
            releaseScheduled = false;
            boolean wasHolding = holdingFocus;
            holdingFocus = false;
            return wasHolding;
        }
    }

    private static final class PendingSpeech {
        final String text;
        final float volume;
        final Runnable onStart;
        final Runnable onUnavailable;
        final long enqueuedAtMs;

        PendingSpeech(String text, float volume, Runnable onStart, Runnable onUnavailable, long enqueuedAtMs) {
            this.text = text;
            this.volume = volume;
            this.onStart = onStart;
            this.onUnavailable = onUnavailable;
            this.enqueuedAtMs = enqueuedAtMs;
        }
    }

    private static final class SynthJob {
        final long seq;
        final String text;
        final float volume;
        final File tempFile;
        final File targetFile;
        final boolean newlyAcquiredFocus;
        final long focusRequestedAtMs;
        final Runnable onStart;
        final Runnable onUnavailable;

        SynthJob(long seq, String text, float volume, File tempFile, File targetFile,
                 boolean newlyAcquiredFocus, long focusRequestedAtMs,
                 Runnable onStart, Runnable onUnavailable) {
            this.seq = seq;
            this.text = text;
            this.volume = volume;
            this.tempFile = tempFile;
            this.targetFile = targetFile;
            this.newlyAcquiredFocus = newlyAcquiredFocus;
            this.focusRequestedAtMs = focusRequestedAtMs;
            this.onStart = onStart;
            this.onUnavailable = onUnavailable;
        }
    }

    private final Context appContext;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final FocusTracker focusTracker = new FocusTracker();
    private final AudioAttributes navSpeechAttrs;
    private final AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
        // 短暫導航語音播報維持至句尾自然釋放，不因外部短暫回呼提前中斷。
    };
    private final Map<String, SynthJob> synthJobs = new HashMap<>();
    private final Map<String, Long> directSpeakSeqs = new HashMap<>();
    private final Map<String, Runnable> directSpeakStarts = new HashMap<>();

    private AudioManager audio;
    private AudioFocusRequest focusRequest;
    private TextToSpeech tts;
    private boolean ttsInitializing;
    private boolean ttsInitialized;
    private boolean ttsReady;
    private PendingSpeech pending;
    private MediaPlayer activePlayer;
    private LoudnessEnhancer activeEnhancer;
    private Runnable pendingStartRunnable;
    private Runnable pendingAbandonRunnable;
    private File cacheDir;

    private VoiceAnnouncer(Context appContext) {
        this.appContext = appContext;
        this.navSpeechAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
        this.cacheDir = new File(appContext.getCacheDir(), "voice-tts-v1");
        cleanupStaleTempFiles();
    }

    /** 提前初始化中文語音引擎，縮短首次預警延遲。 */
    public void warmup() {
        runOnMain(this::ensureTts);
    }

    /** 立即中斷目前播報並釋放音訊焦點（保留已暖機的語音引擎供前景試聽與下次守護使用）。 */
    public void stop() {
        runOnMain(() -> {
            pending = null;
            cancelPendingRunnables();
            releaseActivePlayer();
            if (tts != null) {
                try { tts.stop(); } catch (RuntimeException ignored) { }
            }
            synthJobs.clear();
            directSpeakSeqs.clear();
            directSpeakStarts.clear();
            if (focusTracker.resetAndAbandon()) {
                abandonFocusNow();
            }
        });
    }

    /**
     * 播報一段文字（立即打斷前一句，統一套用 AudioFocus 壓低其他 App 聲音與 LoudnessEnhancer 增益）。
     */
    public void speak(String text, float volume, Runnable onStart, Runnable onUnavailable) {
        if (text == null || text.trim().isEmpty()) return;
        final String trimmed = text.trim();
        final float clampedVol = Math.max(0.2f, Math.min(1.0f, volume));
        runOnMain(() -> speakOnMain(trimmed, clampedVol, onStart, onUnavailable));
    }

    private void runOnMain(Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) task.run();
        else main.post(task);
    }

    private void ensureTts() {
        if (tts != null || ttsInitializing) return;
        ttsInitializing = true;
        tts = new TextToSpeech(appContext, status -> runOnMain(() -> {
            ttsInitializing = false;
            ttsInitialized = true;
            if (tts != null && status == TextToSpeech.SUCCESS) {
                int r = tts.setLanguage(Locale.TAIWAN);
                if (r < 0) r = tts.setLanguage(Locale.CHINESE);
                ttsReady = r >= 0;
                if (ttsReady) {
                    tts.setSpeechRate(GuardianService.SPEECH_RATE);
                    tts.setAudioAttributes(navSpeechAttrs);
                    tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override public void onStart(String id) {
                            runOnMain(() -> handleDirectStart(id));
                        }
                        @Override public void onDone(String id) {
                            runOnMain(() -> handleUtteranceFinished(id, true));
                        }
                        @Override public void onError(String id) {
                            runOnMain(() -> handleUtteranceFinished(id, false));
                        }
                        @Override public void onError(String id, int errorCode) {
                            runOnMain(() -> handleUtteranceFinished(id, false));
                        }
                        @Override public void onStop(String id, boolean interrupted) {
                            runOnMain(() -> handleUtteranceFinished(id, false));
                        }
                    });
                }
            }
            PendingSpeech queued = pending;
            pending = null;
            if (queued != null && SystemClock.elapsedRealtime() - queued.enqueuedAtMs < PENDING_TTL_MS) {
                speakOnMain(queued.text, queued.volume, queued.onStart, queued.onUnavailable);
            }
        }));
    }

    private void speakOnMain(String text, float volume, Runnable onStart, Runnable onUnavailable) {
        ensureTts();
        if (!ttsInitialized) {
            pending = new PendingSpeech(text, volume, onStart, onUnavailable, SystemClock.elapsedRealtime());
            return;
        }
        if (tts == null || !ttsReady) {
            if (onUnavailable != null) onUnavailable.run();
            return;
        }

        cancelPendingRunnables();
        releaseActivePlayer();
        try { tts.stop(); } catch (RuntimeException ignored) { }

        FocusTracker.StartResult start = focusTracker.beginUtterance();
        long focusRequestedAt = SystemClock.elapsedRealtime();
        if (start.shouldRequestFocus) {
            requestFocusNow();
        }

        File cached = cacheFileFor(text);
        if (cached != null && cached.isFile() && cached.length() >= MIN_VALID_WAV_BYTES) {
            cached.setLastModified(System.currentTimeMillis());
            playWavWithLeadIn(cached, text, volume, start.seq, start.shouldRequestFocus, focusRequestedAt, onStart, onUnavailable);
            return;
        }

        if (cacheDir != null && (cacheDir.isDirectory() || cacheDir.mkdirs())) {
            File tmpFile = new File(cacheDir, "tmp_" + start.seq + ".wav");
            String synthId = "synth-" + start.seq;
            SynthJob job = new SynthJob(start.seq, text, volume, tmpFile, cached,
                    start.shouldRequestFocus, focusRequestedAt, onStart, onUnavailable);
            synthJobs.put(synthId, job);
            tts.setSpeechRate(GuardianService.SPEECH_RATE);
            int res = tts.synthesizeToFile(text, new Bundle(), tmpFile, synthId);
            if (res == TextToSpeech.SUCCESS) {
                return;
            }
            synthJobs.remove(synthId);
            safeDelete(tmpFile);
        }

        speakDirectFallback(text, volume, start.seq, onStart, onUnavailable);
    }

    private void handleDirectStart(String id) {
        Runnable cb = directSpeakStarts.remove(id);
        Long seq = directSpeakSeqs.get(id);
        if (cb != null && seq != null && focusTracker.isActive(seq)) {
            cb.run();
        }
    }

    private void handleUtteranceFinished(String id, boolean success) {
        SynthJob job = synthJobs.remove(id);
        if (job != null) {
            if (!success || !job.tempFile.isFile() || job.tempFile.length() < MIN_VALID_WAV_BYTES) {
                safeDelete(job.tempFile);
                if (focusTracker.isActive(job.seq)) {
                    speakDirectFallback(job.text, job.volume, job.seq, job.onStart, job.onUnavailable);
                }
                return;
            }
            File playable = job.tempFile;
            if (job.targetFile != null) {
                if (job.targetFile.exists()) safeDelete(job.targetFile);
                if (job.tempFile.renameTo(job.targetFile)) {
                    playable = job.targetFile;
                    pruneCache();
                }
            }
            if (!focusTracker.isActive(job.seq)) {
                if (playable == job.tempFile) safeDelete(job.tempFile);
                return;
            }
            playWavWithLeadIn(playable, job.text, job.volume, job.seq,
                    job.newlyAcquiredFocus, job.focusRequestedAtMs, job.onStart, job.onUnavailable);
            return;
        }

        Long seq = directSpeakSeqs.remove(id);
        directSpeakStarts.remove(id);
        if (seq != null) {
            scheduleReleaseFocus(seq);
        }
    }

    private void playWavWithLeadIn(File wavFile, String fallbackText, float volume, long seq,
                                   boolean newlyAcquiredFocus, long focusRequestedAtMs,
                                   Runnable onStart, Runnable onUnavailable) {
        if (!focusTracker.isActive(seq)) return;
        GainProfile gain = computePlaybackGain(volume);
        MediaPlayer mp = new MediaPlayer();
        try {
            mp.setAudioAttributes(navSpeechAttrs);
            mp.setVolume(gain.playerVolume, gain.playerVolume);
            mp.setDataSource(wavFile.getAbsolutePath());
        } catch (IOException | RuntimeException e) {
            safeReleasePlayer(mp);
            speakDirectFallback(fallbackText, volume, seq, onStart, onUnavailable);
            return;
        }

        activePlayer = mp;
        mp.setOnPreparedListener(player -> {
            if (!focusTracker.isActive(seq) || activePlayer != player) {
                safeReleasePlayer(player);
                return;
            }
            attachLoudnessEnhancer(player, gain.gainMb);
            long elapsed = SystemClock.elapsedRealtime() - focusRequestedAtMs;
            long delay = computeDuckLeadInMs(newlyAcquiredFocus, elapsed);
            Runnable doStart = () -> {
                pendingStartRunnable = null;
                if (!focusTracker.isActive(seq) || activePlayer != player) {
                    return;
                }
                try {
                    if (onStart != null) onStart.run();
                    player.start();
                } catch (RuntimeException e) {
                    releaseActivePlayer();
                    speakDirectFallback(fallbackText, volume, seq, null, onUnavailable);
                }
            };
            if (delay > 0) {
                pendingStartRunnable = doStart;
                main.postDelayed(doStart, delay);
            } else {
                doStart.run();
            }
        });
        mp.setOnCompletionListener(player -> {
            if (activePlayer == player) releaseActivePlayer();
            else safeReleasePlayer(player);
            scheduleReleaseFocus(seq);
        });
        mp.setOnErrorListener((player, what, extra) -> {
            if (activePlayer == player) releaseActivePlayer();
            else safeReleasePlayer(player);
            if (focusTracker.isActive(seq)) {
                speakDirectFallback(fallbackText, volume, seq, onStart, onUnavailable);
            }
            return true;
        });
        try {
            mp.prepareAsync();
        } catch (RuntimeException e) {
            releaseActivePlayer();
            speakDirectFallback(fallbackText, volume, seq, onStart, onUnavailable);
        }
    }

    private void attachLoudnessEnhancer(MediaPlayer player, int gainMb) {
        releaseActiveEnhancer();
        if (gainMb <= 0) return;
        try {
            int sessionId = player.getAudioSessionId();
            if (sessionId != AudioManager.ERROR) {
                LoudnessEnhancer enhancer = new LoudnessEnhancer(sessionId);
                enhancer.setTargetGain(gainMb);
                enhancer.setEnabled(true);
                activeEnhancer = enhancer;
            }
        } catch (RuntimeException ignored) {
            // 裝置不支援 LoudnessEnhancer 時不影響 MediaPlayer 正常播報
        }
    }

    private void speakDirectFallback(String text, float volume, long seq, Runnable onStart, Runnable onUnavailable) {
        if (!focusTracker.isActive(seq)) return;
        if (tts == null || !ttsReady) {
            scheduleReleaseFocus(seq);
            if (onUnavailable != null) onUnavailable.run();
            return;
        }
        tts.setSpeechRate(GuardianService.SPEECH_RATE);
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, Math.max(0.2f, Math.min(1.0f, volume)));
        String directId = "direct-" + seq;
        directSpeakSeqs.put(directId, seq);
        if (onStart != null) directSpeakStarts.put(directId, onStart);
        int res = tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, directId);
        if (res != TextToSpeech.SUCCESS) {
            directSpeakSeqs.remove(directId);
            directSpeakStarts.remove(directId);
            scheduleReleaseFocus(seq);
            if (onUnavailable != null) onUnavailable.run();
        }
    }

    private void scheduleReleaseFocus(long seq) {
        if (!focusTracker.shouldScheduleRelease(seq)) return;
        if (pendingAbandonRunnable != null) main.removeCallbacks(pendingAbandonRunnable);
        pendingAbandonRunnable = () -> {
            pendingAbandonRunnable = null;
            if (focusTracker.shouldAbandonNow(seq)) {
                abandonFocusNow();
            }
        };
        main.postDelayed(pendingAbandonRunnable, FOCUS_RELEASE_DELAY_MS);
    }

    private void cancelPendingRunnables() {
        if (pendingStartRunnable != null) {
            main.removeCallbacks(pendingStartRunnable);
            pendingStartRunnable = null;
        }
        if (pendingAbandonRunnable != null) {
            main.removeCallbacks(pendingAbandonRunnable);
            pendingAbandonRunnable = null;
        }
    }

    private void releaseActivePlayer() {
        releaseActiveEnhancer();
        if (activePlayer != null) {
            MediaPlayer mp = activePlayer;
            activePlayer = null;
            safeReleasePlayer(mp);
        }
    }

    private void releaseActiveEnhancer() {
        if (activeEnhancer != null) {
            try { activeEnhancer.setEnabled(false); } catch (RuntimeException ignored) { }
            try { activeEnhancer.release(); } catch (RuntimeException ignored) { }
            activeEnhancer = null;
        }
    }

    private static void safeReleasePlayer(MediaPlayer mp) {
        if (mp == null) return;
        try { if (mp.isPlaying()) mp.stop(); } catch (RuntimeException ignored) { }
        try { mp.reset(); } catch (RuntimeException ignored) { }
        try { mp.release(); } catch (RuntimeException ignored) { }
    }

    @SuppressWarnings("deprecation")
    private void requestFocusNow() {
        try {
            if (audio == null) audio = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            if (audio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (focusRequest == null) {
                    focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                            .setAudioAttributes(navSpeechAttrs)
                            .setWillPauseWhenDucked(false)
                            .setAcceptsDelayedFocusGain(false)
                            .setOnAudioFocusChangeListener(focusListener, main)
                            .build();
                }
                audio.requestAudioFocus(focusRequest);
            } else {
                audio.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            }
        } catch (RuntimeException ignored) { }
    }

    @SuppressWarnings("deprecation")
    private void abandonFocusNow() {
        try {
            if (audio == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                if (focusRequest != null) audio.abandonAudioFocusRequest(focusRequest);
            } else {
                audio.abandonAudioFocus(focusListener);
            }
        } catch (RuntimeException ignored) { }
    }

    private File cacheFileFor(String text) {
        if (cacheDir == null) return null;
        return new File(cacheDir, cacheKey(GuardianService.SPEECH_RATE, text) + ".wav");
    }

    private void cleanupStaleTempFiles() {
        if (cacheDir == null || !cacheDir.isDirectory()) return;
        File[] files = cacheDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.getName().startsWith("tmp_")) safeDelete(f);
        }
    }

    private void pruneCache() {
        if (cacheDir == null || !cacheDir.isDirectory()) return;
        File[] files = cacheDir.listFiles((dir, name) -> name.startsWith("u_") && name.endsWith(".wav"));
        if (files == null || files.length <= MAX_CACHE_FILES) return;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified));
        for (int i = 0; i < files.length - MAX_CACHE_FILES; i++) {
            safeDelete(files[i]);
        }
    }

    private static void safeDelete(File f) {
        if (f == null) return;
        try { f.delete(); } catch (RuntimeException ignored) { }
    }
}
