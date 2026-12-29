package com.echoflow.code.localruntime

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class WorkspaceStateTest {
  @get:Rule val temp = TemporaryFolder()

  @Test fun separatesAppearanceDevicesAndAttachments() {
    val parent = temp.root
    val image = "x".repeat(3 * 1024 * 1024)
    WorkspaceState.write(parent, "@ui", "繁體中文")
    WorkspaceState.write(parent, "@phone", "local")
    WorkspaceState.write(parent, "work", "old")
    WorkspaceState.write(parent, "work.1", image)
    WorkspaceState.write(parent, "work", "new")
    WorkspaceState.write(parent, "work-2", "other")
    assertEquals("new", WorkspaceState.read(parent, "work"))
    assertEquals(image, WorkspaceState.read(parent, "work.1"))
    WorkspaceState.write(parent, "work", null)
    assertNull(WorkspaceState.read(parent, "work.1"))
    assertNull(WorkspaceState.read(parent, "work"))
    assertEquals("other", WorkspaceState.read(parent, "work-2"))
    assertEquals("local", WorkspaceState.read(parent, "@phone"))
    assertEquals("繁體中文", WorkspaceState.read(parent, "@ui"))
  }

  @Test fun restrictsKeysAndLeavesThePreviousDocumentAfterAnInterruptedWrite() {
    val parent = temp.root
    WorkspaceState.write(parent, "work", "saved")
    val directory = File(parent, "workspace-state")
    File(directory, "work.tmp").writeText("interrupted")
    for (key in listOf("../work", "", "work.tmp", ".1", "work.-1", "work.a", "A/B")) {
      assertThrows(IllegalArgumentException::class.java) { WorkspaceState.write(parent, key, "bad") }
    }
    assertEquals("saved", WorkspaceState.read(parent, "work"))
    WorkspaceState.write(parent, "work", "updated")
    assertEquals("updated", WorkspaceState.read(parent, "work"))
    assertFalse(File(directory, "work.tmp").exists())
    assertFalse(File(parent, "work").exists())
  }
}
