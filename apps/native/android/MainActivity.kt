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
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.time.Instant
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.LinkOption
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
private const val REQ_POST_NOTIFICATIONS = 4201

private const val NOTIFICATION_PREFIX = "notification."
private const val PUSH_WEB_ORIGIN = "http://tauri.localhost"
private val distributorName = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)+")
private val deviceName = Regex("[A-Za-z0-9._:-]{1,128}")
private val blindEvents = setOf("approval_waiting", "quota_exhausted", "agent_blocked", "agent_done")

private fun validEndpoint(value: String): Boolean {
  if (value.length > 4096) return false
  val uri = runCatching { URI(value) }.getOrNull() ?: return false
  return uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.userInfo == null &&
    uri.fragment == null && (uri.port == -1 || uri.port in 1..65535)
}

private fun decodeWake(raw: String?): JSONObject? =
  raw?.let { runCatching { JSONObject(it) }.getOrNull() }

private fun clearRegistration(context: Context) = synchronized(wakeLock) {
  val prefs = context.getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
  val editor = prefs.edit().remove(PREF_PUSH_ENDPOINT).remove(REGISTRATION).remove(RECENT_WAKEUPS)
  val manager = context.getSystemService(NotificationManager::class.java)
  for (key in prefs.all.keys) {
    if (key.startsWith(NOTIFICATION_PREFIX)) {
      manager?.cancel(key.removePrefix(NOTIFICATION_PREFIX), 2042)
      editor.remove(key)
    } else if (key.startsWith(WAKE_PREFIX)) {
      editor.remove(key)
    }
  }
  editor.apply()
}

private object AndroidVaultKeystore {
  private const val TAG = "PrismRoverVault"
  private const val KEY_ALIAS = "prismrover_vault_kek_v1"
  private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val GCM_IV_BYTES = 12
  private const val GCM_TAG_BITS = 128

  private fun masterKey(create: Boolean): SecretKey {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
    if (existing != null) return existing
    check(create && !ks.containsAlias(KEY_ALIAS))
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

  // Publish a complete file once. Never replace a damaged envelope, a
  // concurrent writer's file or the only key for an existing vault.
  private fun publish(dir: File, file: File, bytes: ByteArray) {
    val tmp = File.createTempFile(".vault.", ".tmp", dir)
    try {
      FileOutputStream(tmp).use {
        it.write(bytes)
        it.fd.sync()
      }
      // Android's app sandbox can forbid hard links. The bootstrap file
      // lock covers the existence check and same-directory atomic rename.
      check(Files.notExists(file.toPath(), LinkOption.NOFOLLOW_LINKS))
      Os.rename(tmp.absolutePath, file.absolutePath)
      val fd = Os.open(dir.absolutePath, OsConstants.O_RDONLY, 0)
      try { Os.fsync(fd) } finally { Os.close(fd) }
    } finally {
      tmp.delete()
    }
  }

  @Synchronized
  fun loadOrCreateKek(context: Context): ByteArray? {
    return try {
      val dir = File(context.filesDir, "vault")
      check(dir.isDirectory || dir.mkdirs())
      RandomAccessFile(File(dir, ".bootstrap.lock"), "rw").use { owner ->
        owner.channel.lock().use { loadLocked(dir) }
      }
    } catch (_: Exception) {
      Log.w(TAG, "Android Keystore unavailable. Existing vault left untouched.")
      null
    }
  }

  private fun loadLocked(dir: File): ByteArray? {
    val file = File(dir, "vault.kek.android")
    val cipher = Cipher.getInstance(TRANSFORMATION)
    if (!Files.notExists(file.toPath(), LinkOption.NOFOLLOW_LINKS)) {
      check(Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS) && file.length() == (GCM_IV_BYTES + 32 + GCM_TAG_BITS / 8).toLong())
      val blob = file.readBytes()
      val iv = blob.copyOfRange(0, GCM_IV_BYTES)
      cipher.init(Cipher.DECRYPT_MODE, masterKey(false), GCMParameterSpec(GCM_TAG_BITS, iv))
      return cipher.doFinal(blob, GCM_IV_BYTES, blob.size - GCM_IV_BYTES).also { check(it.size == 32) }
    }
    if (File(dir, "secrets.enc.json").exists()) return null
    cipher.init(Cipher.ENCRYPT_MODE, masterKey(true))
    check(cipher.iv.size == GCM_IV_BYTES)
    val kek = ByteArray(32).also { SecureRandom().nextBytes(it) }
    return try {
      publish(dir, file, cipher.iv + cipher.doFinal(kek))
      kek
    } catch (e: Throwable) {
      kek.fill(0)
      throw e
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
        if (!validEndpoint(endpoint)) return
        prefs.edit().putString(PREF_PUSH_ENDPOINT, endpoint).apply()
        MainActivity.pushChanged()
      }
      "org.unifiedpush.android.connector.REGISTRATION_FAILED",
      "org.unifiedpush.android.connector.UNREGISTERED" -> {
        clearRegistration(context)
        MainActivity.pushChanged()
      }
      "org.unifiedpush.android.connector.MESSAGE" -> {
        val rawBytes = intent.getByteArrayExtra("bytesMessage")
        if (rawBytes != null && rawBytes.size > 2048) return
        val raw = rawBytes?.toString(Charsets.UTF_8) ?: intent.getStringExtra("message") ?: return
        if (raw.length > 2048) return
        val obj = decodeWake(raw) ?: return
        if (obj.length() != 3) return
        val deviceId = obj.opt("device_id") as? String ?: return
        val eventType = obj.opt("event_type") as? String ?: return
        val ts = obj.opt("ts") as? String ?: return
        if (!deviceName.matches(deviceId) || eventType !in blindEvents || ts.length > 40) return
        val instant = runCatching { Instant.parse(ts) }.getOrNull() ?: return
        val key = WAKE_PREFIX + deviceId
        synchronized(wakeLock) {
          val prior = decodeWake(prefs.getString(key, null))
          val recent = runCatching { JSONArray(prefs.getString(RECENT_WAKEUPS, "[]")) }
            .getOrElse { JSONArray() }
          val eventKey = "$deviceId/$eventType/$instant"
          if ((0 until recent.length()).any { recent.optString(it) == eventKey }) return
          if (prior == null && prefs.all.keys.count { it.startsWith(WAKE_PREFIX) } >= 64) return
          while (recent.length() >= 64) recent.remove(0)
          recent.put(eventKey)
          prefs.edit().putString(RECENT_WAKEUPS, recent.toString())
            .putString(key, JSONObject().put("deviceId", deviceId)
            .put("clicked", prior?.optBoolean("clicked") == true)
            .put("id", java.util.UUID.randomUUID().toString()).toString()).apply()
        }
        postBlindWakeupNotification(context, deviceId)
        MainActivity.pushChanged()
      }
    }
  }

  private fun postBlindWakeupNotification(
    context: Context,
    deviceId: String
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
      val key = NOTIFICATION_PREFIX + deviceId
      if (!prefs.contains(key) && prefs.all.keys.count { it.startsWith(NOTIFICATION_PREFIX) } >= 64) return
      prefs.edit().putString(key, nonce).apply()
      putExtra("wake_nonce", nonce)
      putExtra(EXTRA_WAKEUP_DEVICE_ID, deviceId)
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

  private fun stopKeepAlive() {
    stopSelf()
    getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).edit()
      .putBoolean(PREF_KEEP_ALIVE, false).apply()
    MainActivity.pushChanged()
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopKeepAlive()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (!getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).getBoolean(PREF_KEEP_ALIVE, false)) {
      stopSelf()
      return START_NOT_STICKY
    }
    return try {
      connect()
      START_STICKY
    } catch (_: RuntimeException) {
      stopKeepAlive()
      START_NOT_STICKY
    }
  }

  private fun connect() {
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
  }
}

class MainActivity : TauriActivity() {
  companion object {
    @Volatile
    private var activeActivity: MainActivity? = null

    fun pushChanged() {
      val activity = activeActivity ?: return
      activity.runOnUiThread { activity.publishPushState() }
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
      publishPushState()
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
      publishPushState()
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
    fun getEndpoint(): String {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getString(PREF_PUSH_ENDPOINT, "")
        .orEmpty()
    }

    fun getDistributor(): String {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getString(PREF_DISTRIBUTOR, "io.heckel.ntfy")
        .orEmpty()
    }

    fun hasNotificationPermission(): Boolean {
      return hasPostNotificationsPermission()
    }

    fun requestNotificationPermission() {
      ensureNotificationPermission()
    }

    fun registerUnifiedPush(distributorPkg: String) {
      val pkg = distributorPkg.trim()
      if (pkg.length > 255 || !distributorName.matches(pkg)) return
      ensureNotificationPermission()
      val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val token = if (pkg == getDistributor()) prefs.getString(REGISTRATION, null) else null
      val registration = token ?: java.util.UUID.randomUUID().toString()
      if (token == null) unregisterUnifiedPush()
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

    fun unregisterUnifiedPush() {
      val pkg = getDistributor()
      val registration = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).getString(REGISTRATION, null)
      clearRegistration(this@MainActivity)
      if (registration == null || !distributorName.matches(pkg)) return
      val unreg = Intent("org.unifiedpush.android.distributor.UNREGISTER").apply {
        setPackage(pkg)
        putExtra("token", registration)
      }
      sendBroadcast(unreg)
    }

    fun pendingWakeups(): JSONArray = synchronized(wakeLock) {
      val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val entries = JSONArray()
      for ((key, raw) in prefs.all) {
        if (!key.startsWith(WAKE_PREFIX) || raw !is String) continue
        val event = decodeWake(raw) ?: continue
        val deviceId = key.removePrefix(WAKE_PREFIX)
        if (!deviceName.matches(deviceId) || event.optString("deviceId") != deviceId) continue
        val id = event.optString("id")
        if (id.length != 36) continue
        entries.put(JSONObject().put("deviceId", deviceId).put("id", id)
          .put("clicked", event.optBoolean("clicked")))
      }
      entries
    }

    fun acknowledgeWakeup(deviceId: String, id: String) {
      synchronized(wakeLock) {
        val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        val key = WAKE_PREFIX + deviceId
        val raw = prefs.getString(key, null) ?: return
        if (deviceName.matches(deviceId) && id.length == 36 && decodeWake(raw)?.optString("id") == id)
          prefs.edit().remove(key).apply()
      }
    }

    fun isKeepAliveEnabled(): Boolean {
      return getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
        .getBoolean(PREF_KEEP_ALIVE, false)
    }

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
    } catch (_: RuntimeException) {
      getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).edit()
        .putBoolean(PREF_KEEP_ALIVE, false).apply()
      publishPushState()
      Log.w("PrismRoverPush", "Keep-alive service unavailable")
    }
  }

  // Only the bundled top-level document may register a distributor, read a
  // wakeup or control the foreground service. The reply belongs to that exact
  // document, so a navigation can never inherit an in-flight state notification.
  private val push = AndroidPushBridge()
  private var pushReply: JavaScriptReplyProxy? = null

  private fun publishPushState() {
    val reply = pushReply ?: return
    val state = JSONObject()
      .put("endpoint", push.getEndpoint())
      .put("distributor", push.getDistributor())
      .put("registered", getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE).contains(REGISTRATION))
      .put("granted", push.hasNotificationPermission())
      .put("keepAlive", push.isKeepAliveEnabled())
      .put("pending", push.pendingWakeups())
    runCatching { reply.postMessage(state.toString()) }.onFailure { pushReply = null }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    browser = webView
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(webView, "PrismPush", setOf(PUSH_WEB_ORIGIN)) {
      view, message, sourceOrigin, isMainFrame, reply ->
      if (!isMainFrame || sourceOrigin.toString().removeSuffix("/") != PUSH_WEB_ORIGIN || view !== browser ||
          message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
      val raw = message.data ?: return@addWebMessageListener
      if (raw.length > 1024) return@addWebMessageListener
      val command = decodeWake(raw) ?: return@addWebMessageListener
      when (command.optString("op")) {
        "state" -> pushReply = reply
        "register" -> push.registerUnifiedPush(command.optString("distributor"))
        "unregister" -> push.unregisterUnifiedPush()
        "permission" -> push.requestNotificationPermission()
        "keepAlive" -> (command.opt("enabled") as? Boolean)?.let { push.setKeepAlive(it) }
        "ack" -> push.acknowledgeWakeup(command.optString("deviceId"), command.optString("id"))
        else -> return@addWebMessageListener
      }
      publishPushState()
    }
  }

  override fun onResume() {
    super.onResume()
    publishPushState()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handleWakeupIntent(intent)
  }

  private fun handleWakeupIntent(intent: Intent?) {
    val devId = intent?.getStringExtra(EXTRA_WAKEUP_DEVICE_ID).orEmpty()
    if (!deviceName.matches(devId)) return
    val nonce = intent?.getStringExtra("wake_nonce") ?: return
    synchronized(wakeLock) {
      val prefs = getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
      val notification = NOTIFICATION_PREFIX + devId
      if (!prefs.contains(REGISTRATION) || prefs.getString(notification, null) != nonce) return
      val entry = JSONObject().put("deviceId", devId).put("clicked", true)
        .put("id", java.util.UUID.randomUUID().toString())
      prefs.edit().remove(notification).putString(WAKE_PREFIX + devId, entry.toString()).apply()
    }
    intent.removeExtra("wake_nonce")
    intent.removeExtra(EXTRA_WAKEUP_DEVICE_ID)
    publishPushState()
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
    pushReply = null
    browser = null
    super.onDestroy()
  }
}
