package tw.edu.fju.trafficsafety;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "EmergencyDial")
public class EmergencyDialPlugin extends Plugin {
    @PluginMethod
    public void openDialer(PluginCall call) {
        String number = call.getString("number");
        if (!"110".equals(number) && !"119".equals(number)) {
            call.reject("不支援的緊急電話");
            return;
        }

        Intent intent = new Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", number, null));
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(intent);
                call.resolve();
            } catch (ActivityNotFoundException | SecurityException error) {
                call.reject("無法開啟系統撥號介面");
            }
        });
    }
}
