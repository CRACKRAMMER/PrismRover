package test.rover.vault;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;

/**
 * Signed only with the ephemeral emulator test certificate. No key material,
 * tokens, UI contents or application paths ever leave the emulator.
 */
public final class Probe extends Instrumentation {
    private String scenario;
    private static final byte[] MARKER = {3, 4, 5};

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        scenario = arguments.getString("scenario", "");
        start();
    }

    private static void require(boolean condition) {
        if (!condition) throw new AssertionError();
    }

    @Override public void onStart() {
        Bundle status = new Bundle();
        try {
            Context app = getTargetContext();
            File dir = new File(app.getFilesDir(), "vault");
            File wrapped = new File(dir, "vault.kek.android");
            File envelope = new File(dir, "secrets.enc.json");
            File fallback = new File(dir, "vault.kek");
            SharedPreferences prefs = app.getSharedPreferences("prismrover_push_prefs", Context.MODE_PRIVATE);
            require(!fallback.exists());
            require((app.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_ALLOW_BACKUP)==0);
            switch (scenario) {
                case "truncate":
                case "missing":
                case "blocked":
                    require(!envelope.exists() && !wrapped.exists());
                    require(dir.isDirectory() || dir.mkdir());
                    if (scenario.equals("blocked")) require(wrapped.mkdir());
                    else Files.write((scenario.equals("missing") ? envelope : wrapped).toPath(), MARKER,
                            StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
                    break;
                case "check-truncate":
                    require(wrapped.isFile() && wrapped.length() == MARKER.length);
                    break;
                case "check-missing":
                    require(!wrapped.exists() && envelope.length() == MARKER.length);
                    break;
                case "check-blocked":
                    require(wrapped.isDirectory() && !new File(dir, "vault.kek.android.tmp").exists());
                    break;
                case "keep-alive":
                    require(prefs.edit().putBoolean("foreground_keep_alive", true).commit());
                    break;
                case "check-fresh":
                    require(wrapped.isFile() && wrapped.length() == 60);
                    require(!prefs.getBoolean("foreground_keep_alive", true));
                    break;
                default:
                    throw new AssertionError();
            }
            status.putString("probe", "pass");
            finish(Activity.RESULT_OK, status);
        } catch (Throwable e) {
            status.putString("probe", "fail");
            finish(Activity.RESULT_CANCELED, status);
        }
    }
}
