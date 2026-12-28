package com.echoflow.code.localruntime

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import expo.modules.interfaces.permissions.PermissionsResponse
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.AppContext

/** A result from a retired WebView must never satisfy the next page's input. */
internal class WorkspaceFileChooser<T>(private val readable: (T) -> Boolean) {
  private var requestCode = 0x4000
  private var owner: String? = null
  private var pending: ((List<T>?) -> Unit)? = null

  fun show(
    page: String,
    active: () -> Boolean,
    multiple: Boolean,
    reply: (List<T>?) -> Unit,
    launch: (Int) -> Unit
  ): Boolean {
    if (!active() || pending != null) return false
    // Use the lower 16 bits, outside Expo's document, folder and sharing request codes.
    requestCode = if (requestCode == 0x7fff) 0x4000 else requestCode + 1
    owner = page
    pending = { files ->
      reply(files?.takeIf { active() && it.isNotEmpty() && (multiple || it.size == 1) })
    }
    try {
      launch(requestCode)
    } catch (_: RuntimeException) {
      cancel(page)
    }
    return true
  }

  fun receive(code: Int, selection: () -> List<T>) {
    if (code != requestCode || pending == null) return
    val files = runCatching { selection().takeIf { it.all(readable) } }.getOrNull()
    finish(files)
  }

  fun cancel(page: String? = null) {
    if (page == null || page == owner) finish(null)
  }

  private fun finish(files: List<T>?) {
    val reply = pending ?: return
    pending = null
    owner = null
    reply(files)
  }
}

internal fun selectedDocuments(resultCode: Int, data: Intent?): List<Uri> {
  if (resultCode != Activity.RESULT_OK || data == null) return emptyList()
  val clip = data.clipData ?: return listOfNotNull(data.data)
  return List(clip.itemCount) { requireNotNull(clip.getItemAt(it).uri) }
}

internal fun canGrantWorkspaceMicrophone(
  result: Map<String, PermissionsResponse>,
  active: Boolean,
  shown: Boolean,
  systemGranted: Boolean
) = result[Manifest.permission.RECORD_AUDIO]?.status == PermissionsStatus.GRANTED &&
  active && shown && systemGranted

internal class WorkspaceChromeClient(
  private val appContext: AppContext,
  private val browser: WebView,
  private val nonce: String,
  private val active: () -> Boolean
) : WebChromeClient() {
  private var microphone: PermissionRequest? = null
  private val fileChooser = appContext.registry.getModule<LocalRuntimeModule>()?.fileChooser

  @Suppress("DEPRECATION")
  override fun onShowFileChooser(
    webView: WebView,
    filePathCallback: ValueCallback<Array<Uri>>,
    fileChooserParams: FileChooserParams
  ): Boolean {
    if (webView !== browser || !webView.isShown || fileChooser == null) return false
    val multiple = when (fileChooserParams.mode) {
      FileChooserParams.MODE_OPEN -> false
      FileChooserParams.MODE_OPEN_MULTIPLE -> true
      else -> return false
    }
    val activity = appContext.currentActivity ?: return false
    return fileChooser.show(nonce, active, multiple, { filePathCallback.onReceiveValue(it?.toTypedArray()) }) { code ->
      val types = fileChooserParams.acceptTypes.orEmpty().flatMap { it.split(',') }
        .map { it.trim() }.filter { '/' in it }.distinct()
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = types.singleOrNull() ?: "*/*"
        if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
      }
      activity.startActivityForResult(intent, code)
    }
  }

  override fun onPermissionRequest(request: PermissionRequest) {
    val permissions = appContext.permissions
    if (!active() || !browser.isShown || permissions == null || microphone != null ||
      request.origin.toString().removeSuffix("/") != WorkspaceAssets.ROOT.removeSuffix("/") ||
      request.resources.singleOrNull() != PermissionRequest.RESOURCE_AUDIO_CAPTURE
    ) {
      request.deny()
      return
    }
    microphone = request
    try {
      permissions.askForPermissions({ result ->
        if (microphone === request) {
          microphone = null
          val granted = canGrantWorkspaceMicrophone(
            result,
            active = active(),
            shown = browser.isShown,
            systemGranted = permissions.hasGrantedPermissions(Manifest.permission.RECORD_AUDIO)
          )
          if (granted) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
          } else request.deny()
        }
      }, Manifest.permission.RECORD_AUDIO)
    } catch (_: IllegalStateException) {
      microphone = null
      request.deny()
    }
  }

  override fun onPermissionRequestCanceled(request: PermissionRequest) {
    if (microphone === request) microphone = null
  }

  fun close() {
    fileChooser?.cancel(nonce)
    microphone?.deny()
    microphone = null
  }
}
