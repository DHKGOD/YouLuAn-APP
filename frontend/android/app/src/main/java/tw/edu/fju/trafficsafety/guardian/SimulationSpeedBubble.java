package tw.edu.fju.trafficsafety.guardian;

import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.provider.Settings;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

// 與危險通知分開，關閉提醒仍可調速。只在離開有路安且已選 Google 模擬時顯示。
final class SimulationSpeedBubble {
    private static final int[] CHOICES = new int[]{1, 4, 10, 30};

    private final GuardianService service;
    private final WindowManager wm;
    private final WindowManager.LayoutParams params;
    private LinearLayout panel;
    private TextView header;
    private boolean expanded;
    private float downX, downY;
    private int startX, startY;
    private boolean dragging;

    SimulationSpeedBubble(GuardianService service) {
        this.service = service;
        wm = service.getSystemService(WindowManager.class);
        params = new WindowManager.LayoutParams(-2, -2, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.START;
        params.x = dp(12);
        params.y = dp(176);
    }

    private int dp(int n) {
        return Math.round(n * service.getResources().getDisplayMetrics().density);
    }

    void hide() {
        if (panel != null) {
            try { wm.removeViewImmediate(panel); } catch (Exception ignored) { }
        }
        panel = null;
        header = null;
        expanded = false;
    }

    void show(int rate) {
        if (panel != null) {
            refresh();
            return;
        }
        if (!Settings.canDrawOverlays(service)) return;
        panel = new LinearLayout(service);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);
        expanded = false;
        rebuild();
        try {
            wm.addView(panel, params);
        } catch (RuntimeException denied) {
            panel = null;
            header = null;
        }
    }

    void refresh() {
        if (panel == null || !panel.isAttachedToWindow()) return;
        rebuild();
    }

    private void rebuild() {
        if (panel == null) return;
        panel.removeAllViews();

        int rate = service.getSimulationRate();
        boolean paused = service.isSimulationPaused();
        boolean reversed = service.isSimulationReversed();

        if (!expanded) {
            panel.setPadding(0, 0, 0, 0);
            panel.setBackground(pillBackground(paused, reversed));
            if (Build.VERSION.SDK_INT >= 21) panel.setElevation(dp(8));

            header = makeText(statusLabel(rate, paused, reversed), 14, true, 0xffffffff);
            header.setContentDescription("模擬導航控制");
            header.setPadding(dp(14), 0, dp(14), 0);
            header.setMinWidth(dp(60));
            header.setOnClickListener(v -> {
                expanded = true;
                rebuild();
            });
            header.setOnTouchListener(this::drag);
            panel.addView(header, new LinearLayout.LayoutParams(-2, dp(44)));
            return;
        }

        // 展開態：深墨綠微透玻璃膠囊底板＋細亮邊框＋柔和陰影
        panel.setPadding(dp(6), dp(6), dp(6), dp(8));
        panel.setBackground(glassPanelBackground());
        if (Build.VERSION.SDK_INT >= 21) panel.setElevation(dp(12));

        header = makeText(statusLabel(rate, paused, reversed) + " ▴", 13, true, 0xffffffff);
        header.setContentDescription("收合模擬導航控制");
        header.setBackground(pillBackground(paused, reversed));
        header.setOnClickListener(v -> {
            expanded = false;
            rebuild();
        });
        header.setOnTouchListener(this::drag);
        LinearLayout.LayoutParams headLp = new LinearLayout.LayoutParams(dp(74), dp(36));
        headLp.bottomMargin = dp(6);
        panel.addView(header, headLp);

        // 控制按鈕 1：暫停 / 繼續
        TextView pauseBtn = makeActionButton(
                paused ? "▶ 繼續" : "❚❚ 暫停",
                paused ? 0xffd97706 : 0x26ffffff,
                paused ? 0xccfde68a : 0x33ffffff,
                0xffffffff
        );
        pauseBtn.setOnClickListener(v -> {
            service.toggleSimulationPause();
            rebuild();
        });
        panel.addView(pauseBtn, actionParams(dp(5)));

        // 控制按鈕 2：倒退 / 前進
        TextView revBtn = makeActionButton(
                reversed ? "▶ 前進" : "◀ 倒退",
                reversed ? 0xff0284c7 : 0x26ffffff,
                reversed ? 0xcc7dd3fc : 0x33ffffff,
                0xffffffff
        );
        revBtn.setOnClickListener(v -> {
            service.toggleSimulationReverse();
            rebuild();
        });
        panel.addView(revBtn, actionParams(dp(6)));

        // 細緻分隔線
        View divider = new View(service);
        divider.setBackgroundColor(0x33ffffff);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(dp(56), Math.max(1, dp(1)));
        divLp.bottomMargin = dp(6);
        panel.addView(divider, divLp);

        // 倍速藥丸區（目前選中的倍速用高對比亮綠白底標示）
        for (int choice : CHOICES) {
            boolean active = choice == rate;
            TextView speedBtn = makeText(
                    choice + "×",
                    13.5f,
                    active,
                    active ? 0xff064e3b : 0xd8ffffff
            );
            speedBtn.setBackground(speedPillBackground(active));
            speedBtn.setOnClickListener(v -> {
                service.setSimulationRate(choice);
                expanded = false;
                rebuild();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(74), dp(34));
            lp.bottomMargin = choice == CHOICES[CHOICES.length - 1] ? dp(6) : dp(4);
            panel.addView(speedBtn, lp);
        }

        // 底部分隔線＋結束模擬按鈕（柔和紅底高對比，不撐寬膠囊）
        View endDivider = new View(service);
        endDivider.setBackgroundColor(0x33ffffff);
        LinearLayout.LayoutParams endDivLp = new LinearLayout.LayoutParams(dp(56), Math.max(1, dp(1)));
        endDivLp.bottomMargin = dp(6);
        panel.addView(endDivider, endDivLp);

        TextView stopBtn = makeActionButton(
                "■ 結束",
                0xd9dc2626,
                0xccfca5a5,
                0xffffffff
        );
        stopBtn.setContentDescription("結束模擬");
        stopBtn.setOnClickListener(v -> service.stopSimulationFromBubble());
        panel.addView(stopBtn, actionParams(0));
    }

    private String statusLabel(int rate, boolean paused, boolean reversed) {
        if (paused) return "❚❚";
        if (reversed) return "◀ " + rate + "×";
        return rate + "×";
    }

    private TextView makeText(String label, float sp, boolean bold, int color) {
        TextView view = new TextView(service);
        view.setGravity(Gravity.CENTER);
        view.setText(label);
        view.setTextColor(color);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTypeface(Typeface.DEFAULT, bold ? Typeface.BOLD : Typeface.NORMAL);
        view.setSingleLine(true);
        return view;
    }

    private TextView makeActionButton(String label, int fill, int stroke, int textColor) {
        TextView view = makeText(label, 12.5f, true, textColor);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(fill);
        bg.setCornerRadius(dp(17));
        bg.setStroke(Math.max(1, dp(1)), stroke);
        view.setBackground(bg);
        return view;
    }

    private LinearLayout.LayoutParams actionParams(int bottomMargin) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(74), dp(34));
        lp.bottomMargin = bottomMargin;
        return lp;
    }

    private GradientDrawable pillBackground(boolean paused, boolean reversed) {
        int[] colors = paused
                ? new int[]{0xff92400e, 0xffd97706}
                : reversed
                ? new int[]{0xff1e3a8a, 0xff0284c7}
                : new int[]{0xff0b4f3b, 0xff16805c};
        int stroke = paused ? 0xccfde68a : reversed ? 0xcc7dd3fc : 0xaa5eead4;
        GradientDrawable bg = new GradientDrawable(GradientDrawable.Orientation.TL_BR, colors);
        bg.setCornerRadius(dp(22));
        bg.setStroke(Math.max(1, dp(1)), stroke);
        return bg;
    }

    private GradientDrawable glassPanelBackground() {
        GradientDrawable bg = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xe6091e1a, 0xee0f2b25}
        );
        bg.setCornerRadius(dp(22));
        bg.setStroke(Math.max(1, dp(1)), 0x665eead4);
        return bg;
    }

    private GradientDrawable speedPillBackground(boolean active) {
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(17));
        if (active) {
            bg.setColors(new int[]{0xffd1fae5, 0xff6ee7b7});
            bg.setOrientation(GradientDrawable.Orientation.LEFT_RIGHT);
            bg.setStroke(Math.max(1, dp(1)), 0xffecfdf5);
        } else {
            bg.setColor(0x16ffffff);
            bg.setStroke(Math.max(1, dp(1)), 0x22ffffff);
        }
        return bg;
    }

    private boolean drag(View view, MotionEvent e) {
        float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = e.getRawX();
                downY = e.getRawY();
                startX = params.x;
                startY = params.y;
                dragging = false;
                break;
            case MotionEvent.ACTION_MOVE:
                if (Math.hypot(dx, dy) < dp(6) && !dragging) break;
                dragging = true;
                params.x = Math.max(0, startX + Math.round(dx));
                params.y = Math.max(0, startY + Math.round(dy));
                if (panel != null && panel.isAttachedToWindow()) wm.updateViewLayout(panel, params);
                break;
            case MotionEvent.ACTION_UP:
                if (!dragging) view.performClick();
                break;
        }
        return true;
    }
}
