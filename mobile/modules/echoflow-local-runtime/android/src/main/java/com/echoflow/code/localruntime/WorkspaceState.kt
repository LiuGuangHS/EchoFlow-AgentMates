package com.echoflow.code.localruntime

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING

/** Only Expo knows the device id. Never use a project path or session title as a file name. */
internal object WorkspaceState {
  private val keyPattern = Regex("""(?:@phone|@ui|[A-Za-z0-9_-]{1,100})(?:\.[0-9]+)?""")

  private fun item(parent: File, key: String): File {
    require(keyPattern.matches(key))
    return File(File(parent, "workspace-state"), key)
  }

  @Synchronized fun read(parent: File, key: String): String? {
    val target = item(parent, key)
    return if (target.exists()) target.readText() else null
  }

  @Synchronized fun write(parent: File, key: String, value: String?) {
    val target = item(parent, key)
    val directory = checkNotNull(target.parentFile)
    if (value == null) {
      // Unpairing a device also retires its attachments, including interrupted saves.
      if ('.' !in key && directory.exists()) {
        for (file in checkNotNull(directory.listFiles())) {
          if (file.name.startsWith("$key.") && keyPattern.matches(file.name.removeSuffix(".tmp"))) {
            Files.deleteIfExists(file.toPath())
          }
        }
      }
      Files.deleteIfExists(target.toPath())
      return
    }
    check(directory.isDirectory || directory.mkdirs())
    val pending = File(directory, "$key.tmp")
    try {
      FileOutputStream(pending).use { stream ->
        stream.write(value.toByteArray())
        stream.fd.sync()
      }
      Files.move(pending.toPath(), target.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
    } finally {
      pending.delete()
    }
  }
}
