package com.echoflow.code.localruntime

import android.Manifest
import expo.modules.interfaces.permissions.PermissionsResponse
import expo.modules.interfaces.permissions.PermissionsStatus
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceChromeClientTest {
  private val granted = mapOf(Manifest.permission.RECORD_AUDIO to PermissionsResponse(PermissionsStatus.GRANTED))

  @Test fun anExistingSystemGrantCannotOverrideTheCurrentExpoResult() {
    val denied = mapOf(Manifest.permission.RECORD_AUDIO to PermissionsResponse(PermissionsStatus.DENIED))
    val undecided = mapOf(Manifest.permission.RECORD_AUDIO to PermissionsResponse(PermissionsStatus.UNDETERMINED))
    val camera = mapOf(Manifest.permission.CAMERA to PermissionsResponse(PermissionsStatus.GRANTED))
    for (result in listOf(denied, undecided, camera, emptyMap())) {
      assertFalse(canGrantWorkspaceMicrophone(result, active = true, shown = true, systemGranted = true))
    }
  }

  @Test fun aGrantRequiresTheCurrentVisiblePageAndLiveSystemPermission() {
    assertFalse(canGrantWorkspaceMicrophone(granted, active = false, shown = true, systemGranted = true))
    assertFalse(canGrantWorkspaceMicrophone(granted, active = true, shown = false, systemGranted = true))
    assertFalse(canGrantWorkspaceMicrophone(granted, active = true, shown = true, systemGranted = false))
    assertTrue(canGrantWorkspaceMicrophone(granted, active = true, shown = true, systemGranted = true))
  }
}
