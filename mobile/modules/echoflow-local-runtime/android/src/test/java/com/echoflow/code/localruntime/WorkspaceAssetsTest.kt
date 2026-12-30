package com.echoflow.code.localruntime

import java.io.FileNotFoundException
import org.junit.Assert.*
import org.junit.Test

class WorkspaceAssetsTest {
  private val root = "https://workspace.agentmates.invalid/"
  private val entry = """
    <!doctype html><html><head>
    <script>window.boot()</script>
    <script type="module" crossorigin src="./assets/app.js"></script>
    </head><body></body></html>
  """.trimIndent()

  @Test fun pairedAndStandalonePackagesRequireABundledDesktopEntry() {
    val ordinary = "com.echoflow.agentmates.mobile"
    val standalone = "$ordinary.standalone"
    assertFalse(WorkspaceAssets.available("unrelated") { error("Unexpected asset access") })
    for (name in listOf(ordinary, standalone)) {
      assertFalse(WorkspaceAssets.available(name) { throw FileNotFoundException() })
      assertFalse(WorkspaceAssets.available(name) { "".byteInputStream() })
      assertTrue(WorkspaceAssets.available(name) {
        assertEquals("desktop/index.html", it)
        entry.byteInputStream()
      })
    }
  }

  @Test fun onlyTheBundledMainDocumentReceivesTheBridgeBeforeDesktopStartup() {
    val opened = mutableListOf<String>()
    val assets = WorkspaceAssets { path ->
      opened.add(path)
      entry.byteInputStream()
    }
    assertFalse(assets.ownsDocument(root))
    val response = checkNotNull(assets.load("GET", root, true, "document"))
    assertEquals("text/html", response.mimeType)
    val html = response.body.bufferedReader().use { it.readText() }
    assertTrue("AgentMates" in html.substringBefore("window.boot()"))
    assertTrue("""<script nonce="${assets.nonce}">window.boot()""" in html)
    assertTrue("src=\"./assets/app.js\"" in html)
    assertTrue(assets.ownsDocument(root))
    assertFalse(assets.ownsDocument(null))
    assertFalse(assets.ownsDocument(root + "other.html"))
    assertFalse(assets.ownsDocument("https://example.org/"))
    assertNull(assets.load("GET", root, true, null))
    assertNull(assets.load("GET", root, false, null))
    assertEquals(listOf("desktop/index.html"), opened)

    val policy = assets.headers.getValue("Content-Security-Policy")
    assertTrue("'nonce-${assets.nonce}'" in policy)
    assertTrue("frame-src 'none'" in policy)
    assertTrue("form-action 'none'" in policy)
    assertTrue("object-src 'none'" in policy)
    assertTrue("worker-src 'none'" in policy)
    assertTrue("connect-src ${root}assets/" in policy)
    assertTrue("font-src 'self' data:" in policy)
    assertEquals("no-store", assets.headers["Cache-Control"])
    assertEquals("nosniff", assets.headers["X-Content-Type-Options"])
  }

  @Test fun aNewViewRequiresItsOwnEntryAndPortTransfer() {
    val first = WorkspaceAssets { entry.byteInputStream() }
    val next = WorkspaceAssets { entry.byteInputStream() }
    checkNotNull(first.load("GET", root, true, null)).body.close()
    assertFalse(next.ownsDocument(root))
    val page = checkNotNull(next.load("GET", root, true, null)).body.bufferedReader().use { it.readText() }
    assertTrue(next.ownsDocument(root))
    assertNotEquals(first.nonce, next.nonce)
    assertFalse(first.nonce in page)
    assertTrue(next.nonce in page)
  }

  @Test fun missingAndMalformedEntriesCannotEstablishTrust() {
    val missing = WorkspaceAssets { throw FileNotFoundException() }
    assertThrows(FileNotFoundException::class.java) { missing.load("GET", root, true, null) }
    assertFalse(missing.ownsDocument(root))
    val empty = WorkspaceAssets { "".byteInputStream() }
    assertNull(empty.load("GET", root, true, null))
    assertFalse(empty.ownsDocument(root))
  }

  @Test fun staticResourcesKeepTheirBytesAndBrowserMimeTypes() {
    val bytes = byteArrayOf(0, 1, -1)
    val files = mapOf(
      "assets/chunk-D_test.js" to "text/javascript",
      "assets/index-D59In_P-.js" to "text/javascript",
      "assets/theme.D2.css" to "text/css",
      "assets/pdfjs-5.7.284/wasm/openjpeg.wasm" to "application/wasm",
      "assets/inter-latin-ext-B_-bZUTo.woff2" to "font/woff2",
      "assets/KaTeX_Main-Regular-D2.ttf" to "font/ttf",
      "fonts/inter-latin.woff2" to "font/woff2",
      "icons/wechat-group-qr.png" to "image/png",
      "connectors/figma.svg" to "image/svg+xml",
      "app-icon.png" to "image/png",
      "site.webmanifest" to "application/manifest+json"
    )
    for ((path, mime) in files) {
      val assets = WorkspaceAssets {
        assertEquals("desktop/$path", it)
        bytes.inputStream()
      }
      val response = checkNotNull(assets.load("GET", root + path, false, null))
      assertEquals(path, mime, response.mimeType)
      assertArrayEquals(bytes, response.body.use { it.readBytes() })
    }
  }

  @Test fun rejectsOtherOriginsFramesAndNonStaticPathsBeforeOpeningAnything() {
    val assets = WorkspaceAssets { error("Unexpected asset access: $it") }
    val script = root + "assets/main.js"
    for (url in listOf(
      "http://workspace.agentmates.invalid/assets/main.js",
      "https://workspace.agentmates.invalid.evil.example/assets/main.js",
      "https://workspace.agentmates.invalid@evil.example/assets/main.js",
      "https://workspace.agentmates.invalid:8443/assets/main.js",
      root + "workspace/index.html", "file:///android_asset/desktop/index.html",
      "https://127.0.0.1/assets/main.js", "file:///android_asset/workspace/index.html",
      "content://provider/main.js", "javascript:alert(1)", "data:text/html,hello", "about:blank",
      root + "index.html", root + "assets/other.html", root + "assets/main.js.map",
      root + "assets/../main.js", root + "assets/./main.js", root + "assets//main.js",
      root + "assets/%2e%2e/main.js", root + "assets/%252e%252e/main.js",
      root + "assets/..%2fmain.js", root + "assets/..\\main.js", root + "assets/.private.js",
      root + "assets/main.js?file=main.js", root + "assets/main.js#x", root + "assets/%00.js",
      root + "fonts/main.js", root + "icons/app.js", root + "other/main.js", root + "main.js"
    )) {
      assertNull(url, assets.load("GET", url, false, null))
      assertNull(url, assets.load("GET", url, true, null))
    }
    for (destination in listOf("iframe", "frame", "object", "embed", "serviceworker", "worker")) {
      assertNull(assets.load("GET", script, false, destination))
      assertNull(assets.load("GET", root, true, destination))
    }
    assertNull(assets.load("POST", root, true, "document"))
    assertNull(assets.load("POST", script, false, "script"))
    assertNull(assets.load("GET", script, true, "document"))
    assertNull(assets.load("GET", root, false, "iframe"))
    assertFalse(assets.ownsDocument(root))
  }
}
