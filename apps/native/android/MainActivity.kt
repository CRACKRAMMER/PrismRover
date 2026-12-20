package com.crackrammer.prismrover

import android.os.Bundle
import android.webkit.WebView
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var browser: WebView? = null
  private var dispatching = false

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    browser = webView
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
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
    browser = null
    super.onDestroy()
  }
}
