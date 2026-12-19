package tw.edu.fju.trafficsafety.guardian;

// 與 backend/app/geo.py 的 RouteIndex 使用相同投影，才能直接比較 along_m。
final class RouteProgress {
    private static final double M = Math.PI * 6371000 / 180;
    private final double[] x, y, along;
    private final double eastScale;
    private double last = Double.NaN;
    private long lastAt;

    RouteProgress(double[][] path) {
        int n = path.length;
        x = new double[n];
        y = new double[n];
        along = new double[n];
        double sum = 0;
        for (double[] point : path) sum += point[0];
        eastScale = M * Math.cos(Math.toRadians(sum / n));
        for (int i = 0; i < n; i++) {
            x[i] = path[i][1] * eastScale;
            y[i] = path[i][0] * M;
            if (i > 0) along[i] = along[i-1] + Math.hypot(x[i]-x[i-1], y[i]-y[i-1]);
        }
    }

    // 只接受方向一致、距離近、進度連續的路段。重疊路段無法區分時退回 GPS。
    double match(double lat, double lon, double dx, double dy, double speed, long now, boolean timer) {
        double px = lon * eastScale, py = lat * M;
        double dt = (now - lastAt) / 1000.;
        boolean recent = Double.isFinite(last) && dt >= 0 && dt <= 4;
        double best = Double.POSITIVE_INFINITY, result = Double.NaN;
        boolean ambiguous = false;
        for (int i = 1; i < x.length; i++) {
            double length = along[i] - along[i-1];
            if (length < .1) continue;
            double vx = x[i]-x[i-1], vy = y[i]-y[i-1];
            double cosine = (vx*dx + vy*dy) / length;
            if (cosine < .75) continue;
            double a = px-x[i-1], b = py-y[i-1];
            double t = Math.max(0, Math.min(1, (a*vx+b*vy)/(length*length)));
            double ex = a-t*vx, ey = b-t*vy;
            if (ex*ex + ey*ey > 100) continue;
            double progress = along[i-1] + t*length;
            double delta = recent ? progress - last : 0;
            if (recent && (delta < -10 || delta > 15 + (speed+5)*dt)) continue;
            double score = Math.hypot(ex,ey) + 10*(1-cosine);
            if (Math.abs(result-progress) > 30 && Math.abs(score-best) < 3) ambiguous = true;
            if (score < best) {
                if (best-score >= 3) ambiguous = false;
                best = score;
                result = progress;
            }
        }
        if (ambiguous) return Double.NaN;
        if (!timer && Double.isFinite(result)) {
            last = result;
            lastAt = now;
        }
        return result;
    }
}
