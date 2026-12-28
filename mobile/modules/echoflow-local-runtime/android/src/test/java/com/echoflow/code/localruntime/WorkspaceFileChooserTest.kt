package com.echoflow.code.localruntime

import org.junit.Assert.*
import org.junit.Test

class WorkspaceFileChooserTest {
  private var active = true
  private var code = 0
  private val chooser = WorkspaceFileChooser<String> { it.startsWith("granted:") }
  private val results = mutableListOf<List<String>?>()
  private val files = listOf("granted:first", "granted:second")

  private fun show(page: String = "page", multiple: Boolean = true, launch: (Int) -> Unit = { code = it }) =
    chooser.show(page, { active }, multiple, { results.add(it) }, launch)

  @Test fun aRequestReceivesTheSelectedDocumentsExactlyOnce() {
    assertTrue(show())
    assertFalse(show { fail() })
    chooser.receive(code) { files }
    chooser.receive(code) { files }
    assertEquals(listOf(files), results)
  }

  @Test fun cancellationAndLaunchFailureReleaseTheCallbackForTheNextInput() {
    assertTrue(show { error("No document picker") })
    assertTrue(show())
    chooser.receive(code) { emptyList() }
    assertTrue(show(multiple = false))
    chooser.receive(code) { files.take(1) }
    assertEquals(listOf(null, null, files.take(1)), results)
  }

  @Test fun aFormerPageCannotLaunchOrReceiveDocuments() {
    assertTrue(show())
    active = false
    chooser.receive(code) { files }
    assertFalse(show { fail() })
    assertEquals(listOf(null), results)
  }

  @Test fun aLateResultOrCloseFromAnotherPageCannotCompleteANewRequest() {
    assertTrue(show())
    val old = code
    chooser.cancel("page")
    assertTrue(show("new"))
    chooser.cancel("page")
    chooser.receive(old) { files }
    chooser.receive(4137) { files }
    assertEquals(listOf(null), results)
    chooser.receive(code) { files.take(1) }
    assertEquals(listOf(null, files.take(1)), results)
  }

  @Test fun activityDestructionAndUnreadableResultsCancelThePendingCallback() {
    assertTrue(show())
    chooser.cancel()
    chooser.receive(code) { files }
    assertTrue(show())
    chooser.receive(code) { error("Invalid picker result") }
    assertEquals(listOf(null, null), results)
  }

  @Test fun aSingleInputRejectsMultipleFilesAndASelectionRequiresEveryReadGrant() {
    assertTrue(show(multiple = false))
    chooser.receive(code) { files }
    assertTrue(show())
    chooser.receive(code) { files + "unreadable" }
    assertEquals(listOf(null, null), results)
  }
}
