package test.rover.push;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.nio.charset.StandardCharsets;

/** No network permission. Install on a disposable emulator only. */
public final class Distributor extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        var prefs = context.getSharedPreferences("registration", 0);
        var token = prefs.getString("token", null);
        String action;
        switch (intent.getAction()) {
            case "org.unifiedpush.android.distributor.REGISTER":
                if (!"com.crackrammer.prismrover".equals(intent.getStringExtra("application"))) return;
                token = intent.getStringExtra("token");
                if (token == null || token.length() < 24) return;
                prefs.edit().putString("token", token).apply();
                action = "NEW_ENDPOINT";
                break;
            case "org.unifiedpush.android.distributor.UNREGISTER":
                if (token == null || !token.equals(intent.getStringExtra("token"))) return;
                prefs.edit().clear().apply();
                action = "UNREGISTERED";
                break;
            case "test.rover.push.SEND":
                if (token == null) { setResultCode(404); return; }
                action = "MESSAGE";
                break;
            default: return;
        }
        Intent reply = new Intent("org.unifiedpush.android.connector." + action);
        reply.setPackage("com.crackrammer.prismrover");
        reply.putExtra("token", token);
        if (action.equals("NEW_ENDPOINT")) reply.putExtra("endpoint","https://push.example.invalid/local");
        if (action.equals("MESSAGE")) {
            String host = intent.getStringExtra("host");
            if (host == null || !host.matches("[a-zA-Z0-9_-]+")) return;
            String data = "{\"device_id\":\"" + host + "\",\"event_type\":\"approval_waiting\",\"ts\":\"2026-01-01T00:00:00Z\"}";
            // Only on the dedicated offline test distributor. A payload with
            // business fields must not produce a notification or poison dedup.
            String sample = intent.getStringExtra("sample");
            if ("extra".equals(sample)) data = data.substring(0, data.length() - 1) + ",\"thread\":\"unexpected\"}";
            if ("malformed".equals(sample)) data = data.replace("2026-01-01T00:00:00Z", "invalid");
            if ("next".equals(sample)) data = data.replace("00:00:00Z", "00:01:00Z");
            reply.putExtra("bytesMessage", data.getBytes(StandardCharsets.UTF_8));
        }
        context.sendBroadcast(reply);
        setResultCode(200);
    }
}
