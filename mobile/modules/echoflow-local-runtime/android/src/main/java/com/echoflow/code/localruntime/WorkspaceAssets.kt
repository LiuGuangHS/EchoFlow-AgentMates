package com.echoflow.code.localruntime

import java.io.IOException
import java.io.InputStream
import java.util.UUID

/** One document per WebView. Interception runs off the UI thread. */
internal class WorkspaceAssets(private val open: (String) -> InputStream) {
  companion object {
    const val ROOT = "https://workspace.agentmates.invalid/"
    private const val INDEX = "desktop/index.html"

    fun available(packageName: String, open: (String) -> InputStream): Boolean {
      if (packageName != "com.echoflow.agentmates.mobile" && !packageName.endsWith(".standalone")) return false
      return try {
        open(INDEX).use { it.read() != -1 }
      } catch (_: IOException) {
        false
      }
    }

    private val safeSegment = Regex("[A-Za-z0-9_-][A-Za-z0-9_.-]*")
    private val staticDestinations = setOf("script", "style", "image", "font", "manifest", "empty")
    private val rootFiles = setOf(
      "app-icon.png", "app-icon.svg", "apple-touch-icon.png", "echoflowsihub-logo.png",
      "favicon-16x16.png", "favicon-32x32.png", "icon-192x192.png", "icon-512x512.png",
      "site.webmanifest"
    )
    private val types = mapOf(
      "js" to "text/javascript", "mjs" to "text/javascript", "css" to "text/css",
      "png" to "image/png", "svg" to "image/svg+xml", "webp" to "image/webp",
      "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "gif" to "image/gif", "avif" to "image/avif",
      "woff2" to "font/woff2", "woff" to "font/woff", "ttf" to "font/ttf", "otf" to "font/otf",
      "wasm" to "application/wasm", "webmanifest" to "application/manifest+json",
      "bcmap" to "application/octet-stream", "pfb" to "application/octet-stream",
      "icc" to "application/octet-stream"
    )
  }

  class Resource(val mimeType: String, val body: InputStream)

  @Volatile private var served = false
  val nonce = UUID.randomUUID().toString()
  val headers = mapOf(
    "Cache-Control" to "no-store",
    "X-Content-Type-Options" to "nosniff",
    "X-DNS-Prefetch-Control" to "off",
    "Content-Security-Policy" to (
      "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; " +
        "frame-ancestors 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; " +
        "script-src 'self' 'nonce-$nonce'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self' data:; img-src 'self' data: blob:; media-src blob:; " +
        "manifest-src 'self'; connect-src ${ROOT}assets/"
      )
  )

  fun ownsDocument(url: String?) = served && url == ROOT

  @Synchronized
  private fun document(): Resource? {
    if (served) return null
    val html = open(INDEX).bufferedReader().use { it.readText() }
    if (!html.contains("<head>")) return null
    // Grant a nonce only to inline scripts already in the packaged desktop entry.
    val document = html.replace("<script>", """<script nonce="$nonce">""")
      .replaceFirst("<head>", "<head>$bootstrap")
    served = true
    return Resource("text/html", document.byteInputStream())
  }

  fun load(method: String, url: String, mainFrame: Boolean, destination: String?): Resource? {
    if (method != "GET" || !url.startsWith(ROOT)) return null
    if (mainFrame) {
      if (url != ROOT || (destination != null && destination != "document")) return null
      return document()
    }

    if (destination != null && destination !in staticDestinations) return null
    // Match the encoded URL verbatim. Never decode separators, escapes or dot segments.
    val path = url.removePrefix(ROOT)
    if (!path.split('/').all { safeSegment.matches(it) }) return null
    val mime = types[path.substringAfterLast('.', "")] ?: return null
    val allowed = when (path.substringBefore('/')) {
      "assets" -> true
      "fonts" -> mime.startsWith("font/")
      "icons", "connectors" -> mime.startsWith("image/")
      else -> path in rootFiles
    }
    return if (allowed) Resource(mime, open("desktop/$path")) else null
  }

  // Desktop code can send hello before onPageFinished transfers the main frame's port.
  // Neither endpoint interprets application messages as JavaScript or JSON.
  private val bootstrap = """
    <script nonce="$nonce">
    (() => {
      if (window !== window.top || location.href !== '$ROOT') return
      let port
      const pending = []
      Object.defineProperty(window, 'AgentMates', { value: Object.freeze({
        postMessage(data) {
          if (typeof data !== 'string') throw new TypeError('Expected a string')
          if (port) port.postMessage(data)
          else pending.push(data)
        }
      }) })
      function connect(event) {
        if (event.data !== '$nonce' || event.ports.length !== 1) return
        event.stopImmediatePropagation()
        window.removeEventListener('message', connect, true)
        port = event.ports[0]
        port.onmessage = ({ data }) => window.dispatchEvent(new MessageEvent('message', { data }))
        for (const data of pending) port.postMessage(data)
        pending.length = 0
      }
      window.addEventListener('message', connect, true)
    })()
    </script>
  """.trimIndent()
}
