package com.crackrammer.prismrover

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val PUSH_PREFS = "prismrover_push_prefs"
private const val REGISTRATION = "push_registration_v2"
private const val WAKE_PREFIX = "pending_host_v2."
private val wakeLock = Any()
private const val PREF_PUSH_ENDPOINT = "unifiedpush_endpoint"
private const val PREF_KEEP_ALIVE = "foreground_keep_alive"
private const val PREF_DISTRIBUTOR = "unifiedpush_distributor"
private const val RECENT_WAKEUPS = "recent_host_events"
private const val APPROVAL_CHANNEL_ID = "prismrover_approvals"
private const val KEEPALIVE_CHANNEL_ID = "prismrover_keepalive"
private const val EXTRA_WAKEUP_DEVICE_ID = "prismrover_wakeup_device_id"
private const val EXTRA_WAKEUP_EVENT_TYPE = "prismrover_wakeup_event_type"
private const val REQ_POST_NOTIFICATIONS = 4201

private object AndroidVaultKeystore {
  private const val TAG = "PrismRoverVault"
  private const val KEY_ALIAS = "prismrover_vault_kek_v1"
  private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val GCM_IV_BYTES = 12
  private const val GCM_TAG_BITS = 128

  private fun getOrCreateMasterKey(): SecretKey {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
    if (existing != null) return existing
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    gen.init(spec)
    return gen.generateKey()
  }

  fun loadOrCreateKek(context: Context): ByteArray? {
    return try {
      val vaultDir = File(context.filesDir, "vault").apply { mkdirs() }
      val wrappedFile = File(vaultDir, "vault.kek.android")
      val master = getOrCreateMasterKey()
      if (wrappedFile.isFile && wrappedFile.length() > GCM_IV_BYTES + 16) {
        val blob = wrappedFile.readBytes()
        val iv = blob.copyOfRange(0, GCM_IV_BYTES)
        val ciphertext = blob.copyOfRange(GCM_IV_BYTES, blob.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, master, GCMParameterSpec(GCM_TAG_BITS, iv))
        val plain = cipher.doFinal(ciphertext)
        if (plain.size == 32) return plain
      }
      val kek = ByteArray(32).also { SecureRandom().nextBytes(it) }
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, master)
      val iv = cipher.iv
      val ciphertext = cipher.doFinal(kek)
      val out = ByteArray(iv.size + ciphertext.size)
      System.arraycopy(iv, 0, out, 0, iv.size)
      System.arraycopy(ciphertext, 0, out, iv.size, ciphertext.size)
      val tmp = File(vaultDir, "vault.kek.android.tmp")
      tmp.writeBytes(out)
      tmp.renameTo(wrappedFile)
      kek
    } catch (e: Throwable) {
      Log.w(TAG, "AndroidKeyStore KEK unavailable, falling back to app-private vault KEK", e)
      null
    }
  }
}

/**
 * Standard UnifiedPush connector receiver (compatible with self-hosted ntfy,
 * NextPush, Sunup, etc.). Receives strictly zero-content blind wakeup payloads
 * even when PrismRover has been killed by the OS, posts a high-priority approval
 * notification, and wakes MainActivity to reconnect directly over P2P.
 */
class UnifiedPushReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val prefs = context.getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
    val token = prefs.getString(REGISTRATION, null) ?: return
    if (intent.getStringExtra("token") != token) return
    when (intent.action) {
      "org.unifiedpush.android.connector.NEW_ENDPOINT" -> {
        val endpoint = intent.getStringExtra("endpoint")?.trim().orEmpty()
        if (!endpoint.startsWith("https://") || endpoint.length > 4096) return
        prefs.edit().putString(PREF_PUSH_ENDPOINT, endpoint).apply()
        MainActivity.dispatchPushEndpoint(endpoint)
      }
      "org.unifiedpush.android.connector.UNREGISTERED" -> {
        prefs.edit().remove(PREF_PUSH_ENDPOINT).apply()
        MainActivity.dispatchPushEndpoint("")
      }
      "org.unifiedpush.android.connector.MESSAGE" -> {
        val rawBytes = intent.getByteArrayExtra("bytesMessage")
        val rawStr = rawBytes?.toString(Charsets.UTF_8)
          ?: intent.getStringExtra("message").orEmpty()
        if (rawStr.length > 2048) return
        val obj = runCatching { JSONObject(rawStr) }.getOrNull() ?: return
        val deviceId = obj.optString("device_id", "")
        val eventType = obj.optString("event_type", "")
        if (!deviceId.matches(Regex("[A-Za-z0-9._:-]{1,128}")) ||
            eventType !in setOf("approval_waiting", "quota_exhausted", "agent_blocked", "agent_done")) return
        val key = WAKE_PREFIX + deviceId
        synchronized(wakeLock) {
          val ts = obj.optString("ts", "")
          val prior = prefs.getString(key, null)
          val recent = org.json.JSONArray(prefs.getString(RECENT_WAKEUPS, "[]")!!)
          val eventKey = "$deviceId/$eventType/$ts"
          if (ts.isNotEmpty() && (0 until recent.length()).any { recent.optString(it) == eventKey }) return
          if (prior == null && prefs.all.keys.count { it.startsWith(WAKE_PREFIX) } >= 64) return
          if (ts.isNotEmpty()) {
            if (recent.length() >= 64) recent.remove(0)
            recent.put(eventKey)
          }
          prefs.edit().putString(RECENT_WAKEUPS, recent.toString())
            .putString(key, JSONObject().put("deviceId", deviceId)
            .put("clicked", prior != null && JSONObject(prior).optBoolean("clicked"))
            .put("ts", ts).put("id", java.util.UUID.randomUUID().toString()).toString()).apply()
        }
        MainActivity.dispatchBlindWakeup(deviceId, eventType)
        postBlindWakeupNotification(context, deviceId, eventType)
      }
    }
  }

  private fun postBlindWakeupNotification(
    context: Context,
    deviceId: String,
    eventType: String
  ) {
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        APPROVAL_CHANNEL_ID,
        "PrismRover Approvals",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Zero-content wakeup alerts when a host Agent waits for approval"
      }
      nm.createNotificationChannel(channel)
    }
    if (Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
    val launch = Intent(context, MainActivity::class.java).apply {
      action = "com.crackrammer.prismrover.WAKE.$deviceId"
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      val prefs = context.getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val nonce = java.util.UUID.randomUUID().toString()
      prefs.edit().putString("notification." + deviceId, nonce).apply()
      putExtra("wake_nonce", nonce)
      putExtra(EXTRA_WAKEUP_DEVICE_ID, deviceId)
      putExtra(EXTRA_WAKEUP_EVENT_TYPE, eventType)
    }
    val pi = PendingIntent.getActivity(
      context,
      deviceId.hashCode(),
      launch,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val title = "PrismRover · 主机状态更新"
    val body = "点按直连已配对主机，查看最新状态"
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, APPROVAL_CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }
    val notif = builder
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .setContentIntent(pi)
      .build()
    try {
      nm.notify(deviceId, 2042, notif)
    } catch (e: SecurityException) {
      Log.w("PrismRoverPush", "POST_NOTIFICATIONS not granted yet", e)
    }
  }
}

/**
 * Optional foreground keep-alive service for Android users without a UnifiedPush
 * distributor (ntfy / NextPush). Explicitly user-controlled in Settings.
 */
class KeepAliveService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm != null) {
      val ch = NotificationChannel(
        KEEPALIVE_CHANNEL_ID,
        "PrismRover Connection Keep-Alive",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Keeps direct P2P/LAN connection alive in background for instant approval alerts"
      }
      nm.createNotificationChannel(ch)
    }
    val launch = Intent(this, MainActivity::class.java).apply {
      this.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
    }
    val pi = PendingIntent.getActivity(
      this,
      1002,
      launch,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, KEEPALIVE_CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    val notif = builder
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("PrismRover 后台保活运行中")
      .setContentText("保持宿主机直连以即时接收审批提醒")
      .setOngoing(true)
      .setContentIntent(pi)
      .build()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(2043, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(2043, notif)
    }
    return START_STICKY
  }
}

class MainActivity : TauriActivity() {
  companion object {
    @Volatile
    private var activeActivity: MainActivity? = null

    fun dispatchPushEndpoint(endpoint: String) {
      val act = activeActivity ?: return
      val escaped = JSONObject.quote(endpoint)
      act.runOnUiThread {
        act.browser?.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('prismrover-push-endpoint', { detail: { endpoint: $escaped } }))",
          null
        )
      }
    }

    fun dispatchBlindWakeup(deviceId: String, eventType: String) {
      val act = activeActivity ?: return
      val devQ = JSONObject.quote(deviceId)
      val typeQ = JSONObject.quote(eventType)
      act.runOnUiThread {
        act.browser?.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('prismrover-blind-wakeup', { detail: { deviceId: $devQ, eventType: $typeQ } }))",
          null
        )
      }
    }

    fun dispatchNotificationPermission(granted: Boolean) {
      val act = activeActivity ?: return
      act.runOnUiThread {
        act.browser?.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('prismrover-notification-permission', { detail: { granted: $granted } }))",
          null
        )
      }
    }
  }

  private fun hasPostNotificationsPermission(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
    return ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
  }

  private fun ensureNotificationPermission() {
    if (hasPostNotificationsPermission()) {
      dispatchNotificationPermission(true)
      return
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      runOnUiThread {
        ActivityCompat.requestPermissions(
          this,
          arrayOf(Manifest.permission.POST_NOTIFICATIONS),
          REQ_POST_NOTIFICATIONS
        )
      }
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == REQ_POST_NOTIFICATIONS) {
      val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
      dispatchNotificationPermission(granted)
    }
  }

  private var browser: WebView? = null
  private var dispatching = false

  private external fun nativeSetVaultKek(kek: ByteArray)

  private fun bootstrapAndroidVaultKek() {
    val kek = AndroidVaultKeystore.loadOrCreateKek(this) ?: return
    try {
      System.loadLibrary("prism_rover_native_lib")
      nativeSetVaultKek(kek)
    } catch (e: Throwable) {
      Log.w("PrismRoverVault", "nativeSetVaultKek skipped", e)
    } finally {
      kek.fill(0)
    }
  }

  private inner class AndroidPushBridge {
    @JavascriptInterface
    fun getEndpoint(): String {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getString(PREF_PUSH_ENDPOINT, "")
        .orEmpty()
    }

    @JavascriptInterface
    fun getDistributor(): String {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getString(PREF_DISTRIBUTOR, "io.heckel.ntfy")
        .orEmpty()
    }

    @JavascriptInterface
    fun hasNotificationPermission(): Boolean {
      return hasPostNotificationsPermission()
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
      ensureNotificationPermission()
    }

    @JavascriptInterface
    fun registerUnifiedPush(distributorPkg: String) {
      ensureNotificationPermission()
      val pkg = distributorPkg.trim().ifEmpty { "io.heckel.ntfy" }
      val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val token = if (pkg == getDistributor()) prefs.getString(REGISTRATION, null) else null
      val registration = token ?: java.util.UUID.randomUUID().toString()
      if (token == null) {
        prefs.edit().remove(PREF_PUSH_ENDPOINT).apply()
        dispatchPushEndpoint("")
      }
      prefs.edit()
        .putString(REGISTRATION, registration)
        .putString(PREF_DISTRIBUTOR, pkg)
        .apply()
      val reg = Intent("org.unifiedpush.android.distributor.REGISTER").apply {
        setPackage(pkg)
        addFlags(Intent.FLAG_INCLUDE_STOPPED_PACKAGES)
        putExtra("application", packageName)
        putExtra("token", registration)
      }
      sendBroadcast(reg)
    }

    @JavascriptInterface
    fun unregisterUnifiedPush() {
      val pkg = getDistributor()
      val registration = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).getString(REGISTRATION, null) ?: return
      val unreg = Intent("org.unifiedpush.android.distributor.UNREGISTER").apply {
        if (pkg.isNotEmpty()) setPackage(pkg)
        putExtra("token", registration)
      }
      sendBroadcast(unreg)
      getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .edit()
        .remove(PREF_PUSH_ENDPOINT).remove(REGISTRATION)
        .apply()
      dispatchPushEndpoint("")
    }

    @JavascriptInterface
    fun pendingWakeups(): String = synchronized(wakeLock) {
      val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val entries = org.json.JSONArray()
      prefs.all.filterKeys { it.startsWith(WAKE_PREFIX) }.values.forEach {
        if (it is String) entries.put(JSONObject(it))
      }
      entries.toString()
    }

    @JavascriptInterface
    fun acknowledgeWakeup(deviceId: String, id: String) {
      synchronized(wakeLock) {
        val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        val key = WAKE_PREFIX + deviceId
        val raw = prefs.getString(key, null) ?: return
        if (JSONObject(raw).optString("id") == id) prefs.edit().remove(key).apply()
      }
    }

    @JavascriptInterface
    fun isKeepAliveEnabled(): Boolean {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getBoolean(PREF_KEEP_ALIVE, false)
    }

    @JavascriptInterface
    fun setKeepAlive(enabled: Boolean) {
      if (enabled) {
        ensureNotificationPermission()
      }
      getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(PREF_KEEP_ALIVE, enabled)
        .apply()
      runOnUiThread { applyKeepAliveState(enabled) }
    }
  }

  private fun applyKeepAliveState(enabled: Boolean) {
    val svcIntent = Intent(this, KeepAliveService::class.java)
    try {
      if (enabled) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          startForegroundService(svcIntent)
        } else {
          startService(svcIntent)
        }
      } else {
        stopService(svcIntent)
      }
    } catch (e: Throwable) {
      Log.w("PrismRoverPush", "KeepAliveService transition failed", e)
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    browser = webView
    webView.addJavascriptInterface(AndroidPushBridge(), "AndroidPush")
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handleWakeupIntent(intent)
  }

  private fun handleWakeupIntent(intent: Intent?) {
    val devId = intent?.getStringExtra(EXTRA_WAKEUP_DEVICE_ID).orEmpty()
    val evType = intent?.getStringExtra(EXTRA_WAKEUP_EVENT_TYPE).orEmpty()
    if (devId.isNotEmpty()) {
      val nonce = intent?.getStringExtra("wake_nonce") ?: return
      val notifications = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      if (notifications.getString("notification." + devId, null) != nonce) return
      notifications.edit().remove("notification." + devId).apply()
      synchronized(wakeLock) {
        val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        val key = WAKE_PREFIX + devId
        val entry = JSONObject(prefs.getString(key, "{}")!!)
          .put("deviceId", devId).put("clicked", true)
          .put("id", java.util.UUID.randomUUID().toString())
        prefs.edit().putString(key, entry.toString()).apply()
      }
      intent?.removeExtra(EXTRA_WAKEUP_DEVICE_ID)
      intent?.removeExtra(EXTRA_WAKEUP_EVENT_TYPE)
      dispatchBlindWakeup(devId, evType)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    activeActivity = this
    bootstrapAndroidVaultKek()
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if (getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).getBoolean(PREF_KEEP_ALIVE, false)) {
      applyKeepAliveState(true)
    }
    handleWakeupIntent(intent)
    // Edge-to-edge WebViews can keep the full layout viewport behind the IME.
    // Resize the actual content frame so fixed popovers track the composer too.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      if (view.paddingBottom != bottom) view.setPadding(0, 0, 0, bottom)
      insets
    }
    ViewCompat.requestApplyInsets(content)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (dispatching) return
        val page = browser
        if (page == null) {
          fallback()
          return
        }
        dispatching = true
        // A cancelled DOM event means the top layer consumed this press,
        // including close guards which are still pending.
        page.evaluateJavascript(
          "window.dispatchEvent(new Event('prismrover-back', {cancelable:true}))"
        ) { unhandled ->
          dispatching = false
          if (unhandled == "true" && !isFinishing && !isDestroyed && browser === page) fallback()
        }
      }

      private fun fallback() {
        isEnabled = false
        try {
          onBackPressedDispatcher.onBackPressed()
        } finally {
          isEnabled = true
        }
      }
    })
  }

  override fun onDestroy() {
    if (activeActivity === this) activeActivity = null
    browser = null
    super.onDestroy()
  }
}
