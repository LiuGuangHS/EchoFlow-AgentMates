package com.echoflow.code.localruntime

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.IOException

internal fun keyboardOverlap(top: Int, height: Int, windowHeight: Int, imeHeight: Int): Int {
  if (imeHeight == 0) return 0
  return (top + height - (windowHeight - imeHeight)).coerceIn(0, height)
}

class WorkspaceView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true
  private val onMessage by EventDispatcher<Map<String, String>>()
  private val onFailure by EventDispatcher<Map<String, String>>()
  private val ui = Handler(Looper.getMainLooper())
  private var destroyed = false
  @Volatile private var current: Page? = null

  init {
    // Edge-to-edge windows can still cover the composer after adjustResize.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val position = IntArray(2)
      var imeHeight = 0
      fun fitKeyboard() {
        getLocationInWindow(position)
        val bottom = keyboardOverlap(position[1], height, rootView.height, imeHeight)
        if (paddingBottom != bottom) setPadding(paddingLeft, paddingTop, paddingRight, bottom)
      }
      setOnApplyWindowInsetsListener { _, insets ->
        imeHeight = insets.getInsets(WindowInsets.Type.ime()).bottom
        fitKeyboard()
        insets
      }
      addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> fitKeyboard() }
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    requestApplyInsets()
    // Screens temporarily detaches covered routes. Keep their document, drafts and
    // ports until Expo drops this view. A replacement host gets a new view.
    if (destroyed || current != null) return
    // The system WebView provider may be absent, disabled or mid-update.
    runCatching {
      check(context.workspaceAvailable)
      val page = Page(WebView(context))
      current = page
      page.start()
    }.onFailure {
      destroy()
      onFailure(mapOf("message" to "Workspace WebView unavailable"))
    }
  }

  fun destroy() {
    destroyed = true
    val page = current ?: return
    current = null
    page.close()
  }

  fun postMessage(data: String) {
    current?.send(data)
  }

  private inner class Page(private val browser: WebView) : WebViewClient() {
    private val assets = WorkspaceAssets { context.assets.open(it) }
    private val chrome = WorkspaceChromeClient(appContext, browser, assets.nonce) {
      current === this && browser.isAttachedToWindow && assets.ownsDocument(browser.url)
    }
    private var nativePort: WebMessagePort? = null
    private var pagePort: WebMessagePort? = null
    private var started = false

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    fun start() {
      browser.settings.apply {
        allowFileAccess = false
        allowContentAccess = false
        allowFileAccessFromFileURLs = false
        allowUniversalAccessFromFileURLs = false
        // Chromium still calls shouldInterceptRequest for HTTPS in cache-only mode.
        blockNetworkLoads = true
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        cacheMode = WebSettings.LOAD_NO_CACHE
        domStorageEnabled = false
        setGeolocationEnabled(false)
        javaScriptCanOpenWindowsAutomatically = false
        // WebChromeClient rejects new windows, including target="_blank".
        setSupportMultipleWindows(true)
        javaScriptEnabled = true
      }
      browser.isSaveFromParentEnabled = false
      browser.isFocusable = true
      browser.isFocusableInTouchMode = true
      browser.setDownloadListener { _, _, _, _, _ -> }
      browser.webViewClient = this
      browser.webChromeClient = chrome
      addView(browser, LinearLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

      val (local, remote) = browser.createWebMessageChannel()
      nativePort = local
      pagePort = remote
      local.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
        override fun onMessage(port: WebMessagePort, message: WebMessage) {
          if (current !== this@Page || !assets.ownsDocument(browser.url)) return
          val data = message.data ?: return
          this@WorkspaceView.onMessage(mapOf("data" to data))
        }
      })
      browser.loadUrl(WorkspaceAssets.ROOT)
    }

    fun send(data: String) {
      // Messages sent before transfer queue on this page's private endpoint.
      if (pagePort == null && !assets.ownsDocument(browser.url)) return
      try {
        nativePort?.postMessage(WebMessage(data))
      } catch (_: RuntimeException) {
        fail("Workspace message delivery failed")
      }
    }

    fun close() {
      runCatching { chrome.close() }
      // The JS endpoint belongs to WebView after transfer. Close only ports we still own.
      runCatching { nativePort?.close() }
      runCatching { pagePort?.close() }
      removeView(browser)
      browser.destroy()
    }

    private fun fail(message: String) {
      if (current !== this) return
      destroy()
      onFailure(mapOf("message" to message))
    }

    // loadUrl above is the only navigation. App-initiated loads bypass this callback.
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
      if (started || url != WorkspaceAssets.ROOT) fail("Unexpected workspace navigation")
      started = true
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
      val url = request.url.toString()
      val destination = request.requestHeaders.orEmpty().entries.firstOrNull {
        it.key.equals("Sec-Fetch-Dest", ignoreCase = true)
      }?.value
      val resource = try {
        if (current === this) {
          assets.load(request.method, url, request.isForMainFrame, destination)
        } else null
      } catch (_: IOException) {
        null
      }
      if (resource == null) {
        // WebView can omit Fetch Metadata, including for module imports.
        val bundle = url.startsWith(WorkspaceAssets.ROOT + "assets/") &&
          (url.endsWith(".js") || url.endsWith(".mjs") || url.endsWith(".css"))
        if (request.isForMainFrame || bundle) {
          ui.post { fail("Workspace resource unavailable") }
        }
        // Returning null would delegate the request to WebView's network stack.
        return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)
      }
      val encoding = if (resource.mimeType.startsWith("text/")) "UTF-8" else null
      return WebResourceResponse(resource.mimeType, encoding, 200, "OK", assets.headers, resource.body)
    }

    override fun onPageFinished(view: WebView, url: String) {
      if (current !== this) return
      if (url != WorkspaceAssets.ROOT || !assets.ownsDocument(view.url)) {
        fail("Unexpected workspace document")
        return
      }
      val remote = pagePort ?: return
      try {
        // postWebMessage targets the main frame and checks its origin at delivery.
        view.postWebMessage(WebMessage(assets.nonce, arrayOf(remote)), Uri.parse(WorkspaceAssets.ROOT))
        pagePort = null
      } catch (_: RuntimeException) {
        fail("Workspace channel unavailable")
      }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
      if (request.isForMainFrame) fail("Workspace load failed")
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
      if (request.isForMainFrame) fail("Workspace document unavailable")
    }

    override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
      fail("Workspace renderer stopped")
      return true
    }
  }
}
