package com.echoflow.code.localruntime

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

internal val Context.workspaceAvailable: Boolean
  get() = WorkspaceAssets.available(packageName) { assets.open(it) }

class LocalRuntimeModule : Module() {
  private val manager = LocalRuntime()
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
  private val binary: File
    get() = File(context.applicationInfo.nativeLibraryDir, "libagentmates-sidecar.so")
  internal val fileChooser = WorkspaceFileChooser<Uri> { uri ->
    // Only documents with an explicit read grant from the system picker.
    uri.scheme == ContentResolver.SCHEME_CONTENT && !uri.authority.isNullOrEmpty() &&
      context.checkUriPermission(
        uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION
      ) == PackageManager.PERMISSION_GRANTED
  }

  override fun definition() = ModuleDefinition {
    Name("EchoFlowLocalRuntime")

    Property("available") { binary.isFile }
    Property("workspaceAvailable") { context.workspaceAvailable }

    View(WorkspaceView::class) {
      Events("onMessage", "onFailure")
      AsyncFunction("postMessage") { view: WorkspaceView, data: String ->
        view.postMessage(data)
      }
      OnViewDestroys { view -> view.destroy() }
    }

    AsyncFunction("start") Coroutine { -> manager.start(binary, context.noBackupFilesDir) }
    AsyncFunction("stop") Coroutine { instanceId: String -> manager.stop(instanceId) }
    AsyncFunction("getWorkspaceItem") { key: String ->
      WorkspaceState.read(context.noBackupFilesDir, key)
    }
    AsyncFunction("setWorkspaceItem") { key: String, value: String? ->
      WorkspaceState.write(context.noBackupFilesDir, key, value)
    }

    OnActivityResult { _, (code, result, data) ->
      fileChooser.receive(code) { selectedDocuments(result, data) }
    }
    OnActivityDestroys {
      fileChooser.cancel()
      if (appContext.currentActivity?.isChangingConfigurations != true) manager.stopCurrent()
    }
    OnDestroy { manager.destroy() }
  }
}
