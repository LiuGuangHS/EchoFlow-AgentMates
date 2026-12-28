package com.echoflow.code.localruntime

import org.junit.Assert.assertEquals
import org.junit.Test

class WorkspaceViewTest {
  @Test fun keyboardOnlyInsetsThePartStillCoveringTheSafeArea() {
    assertEquals(0, keyboardOverlap(top = 40, height = 940, windowHeight = 1000, imeHeight = 0))
    assertEquals(280, keyboardOverlap(top = 40, height = 940, windowHeight = 1000, imeHeight = 300))
    assertEquals(0, keyboardOverlap(top = 40, height = 660, windowHeight = 1000, imeHeight = 300))
    assertEquals(80, keyboardOverlap(top = 40, height = 660, windowHeight = 1000, imeHeight = 380))
  }
}
