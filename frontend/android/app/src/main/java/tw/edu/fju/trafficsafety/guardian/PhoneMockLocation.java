package tw.edu.fju.trafficsafety.guardian;

import android.content.Context;
import android.location.Criteria;
import android.location.Location;
import android.location.LocationManager;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;

/** 讓讀取 Android GPS 或網路定位的 App 也收到模擬位置。 */
final class PhoneMockLocation {
    private final LocationManager manager;
    private final List<String> providers = new ArrayList<>();

    PhoneMockLocation(Context context) {
        manager = context.getSystemService(LocationManager.class);
    }

    @SuppressWarnings("deprecation")
    void start() {
        add(LocationManager.GPS_PROVIDER, false, true, Criteria.ACCURACY_FINE);
        add(LocationManager.NETWORK_PROVIDER, true, false, Criteria.ACCURACY_COARSE);
    }

    @SuppressWarnings("deprecation")
    private void add(String name, boolean network, boolean satellite, int accuracy) {
        manager.addTestProvider(name, network, satellite, false, false,
                true, true, true, Criteria.POWER_LOW, accuracy);
        providers.add(name);
        manager.setTestProviderEnabled(name, true);
    }

    void send(Location fix) {
        for (String provider : providers) {
            Location copy = new Location(fix);
            copy.setProvider(provider);
            manager.setTestProviderLocation(provider, copy);
        }
    }

    void stop() {
        for (String provider : providers) remove(provider);
        providers.clear();
    }

    // 服務被系統回收時，新的服務實例也能撤掉上次留下的測試來源。
    void recover() {
        remove(LocationManager.GPS_PROVIDER);
        remove(LocationManager.NETWORK_PROVIDER);
    }

    private void remove(String provider) {
        try {
            manager.removeTestProvider(provider);
        } catch (IllegalArgumentException ignored) {
            // 來源已被系統移除。
        } catch (SecurityException error) {
            Log.w("PhoneMockLocation", "無法移除測試定位來源", error);
        }
    }
}
