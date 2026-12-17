package tw.edu.fju.trafficsafety.guardian;

import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

// 與危險通知分開，關閉提醒仍可調速。只在離開有路安且已選 Google 模擬時顯示。
final class SimulationSpeedBubble {
    private final GuardianService service;
    private final WindowManager wm;
    private final WindowManager.LayoutParams params;
    private LinearLayout panel;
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
        params.y = dp(180);
    }

    private int dp(int n) {
        return Math.round(n * service.getResources().getDisplayMetrics().density);
    }

    void hide() {
        if (panel != null && panel.isAttachedToWindow()) wm.removeViewImmediate(panel);
        panel = null;
    }

    void show(int rate) {
        if (panel != null || !Settings.canDrawOverlays(service)) return;
        panel = new LinearLayout(service);
        panel.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xff15594e);
        bg.setCornerRadius(dp(25));
        panel.setBackground(bg);
        TextView ball = button(rate + "×");
        ball.setContentDescription("模擬導航調速");
        ball.setOnClickListener(v -> {
            boolean open = panel.getChildCount() > 1;
            panel.removeViews(1, panel.getChildCount() - 1);
            if (open) return;
            for (int choice : new int[]{1, 4, 10, 30}) {
                button(choice + "×").setOnClickListener(item -> {
                    service.setSimulationRate(choice);
                    if (panel != null) {
                        ball.setText(choice + "×");
                        panel.removeViews(1, panel.getChildCount() - 1);
                    }
                });
            }
        });
        ball.setOnTouchListener(this::drag);
        try { wm.addView(panel, params); }
        catch (RuntimeException denied) { panel = null; }
    }

    private TextView button(String label) {
        TextView view = new TextView(service);
        view.setGravity(Gravity.CENTER);
        view.setText(label);
        view.setTextColor(0xffffffff);
        view.setTextSize(15);
        panel.addView(view, dp(50), dp(50));
        return view;
    }

    private boolean drag(View view, MotionEvent e) {
        float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = e.getRawX(); downY = e.getRawY();
                startX = params.x; startY = params.y;
                dragging = false;
                break;
            case MotionEvent.ACTION_MOVE:
                if (Math.hypot(dx, dy) < dp(6) && !dragging) break;
                dragging = true;
                params.x = Math.max(0, startX + Math.round(dx));
                params.y = Math.max(0, startY + Math.round(dy));
                wm.updateViewLayout(panel, params);
                break;
            case MotionEvent.ACTION_UP:
                if (!dragging) view.performClick();
                break;
        }
        return true;
    }
}
