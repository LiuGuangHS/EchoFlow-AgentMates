package app.agentmates.duty

private val scheduledRunId = Regex("[A-Za-z0-9_-]{1,200}")

/** A null target rejects the whole packet. Only an accepted ordinary alert has a null tag. */
internal data class DutyPostTarget(val runTag: String?)

internal fun dutyPostTarget(
  hostId: String,
  resultCategory: Boolean,
  deliveryId: String?,
  fieldCount: Int,
  has: (String) -> Boolean,
  field: (String) -> Any?
): DutyPostTarget? {
  if (has("runId")) {
    val tag = scheduledDutyResultTag(hostId, resultCategory, deliveryId, fieldCount, field) ?: return null
    return DutyPostTarget(tag)
  }
  if (has("hostId") && field("hostId") != hostId) return null
  val event = field("eventType")
  if (resultCategory || event == "completed" || event == "error") {
    if (has("requestId") || has("requestInstanceId") || has("notificationAction") || has("notificationTap")) return null
  }
  return DutyPostTarget(null)
}

/** Only a plain result from this pairing can claim a separate notification for a run. */
internal fun scheduledDutyResultTag(
  hostId: String,
  resultCategory: Boolean,
  deliveryId: String?,
  fieldCount: Int,
  field: (String) -> Any?
): String? {
  if (!resultCategory || deliveryId.isNullOrBlank() || fieldCount != 4) return null
  if (hostId.isBlank() || field("hostId") != hostId) return null
  val event = field("eventType")
  if (event != "completed" && event != "error") return null
  val sessionId = field("sessionId") as? String ?: return null
  val runId = field("runId") as? String ?: return null
  if (sessionId.isBlank() || !scheduledRunId.matches(runId)) return null

  // The host length disambiguates colons in host or session IDs. Run IDs cannot contain a colon.
  return "agentmates-run:${hostId.length}:$hostId:$sessionId:$runId"
}

/** Process-local, under the DutyStore lock. Keep only posted run tags, scoped to a pairing. */
internal class DutyRunReceipts {
  private val posted = mutableMapOf<String, LinkedHashSet<String>>()

  // A replacement may update a visible result, but a tap or dismissal must stay final.
  fun canPost(hostId: String, tag: String?, visible: (String) -> Boolean): Boolean =
    tag == null || posted[hostId]?.contains(tag) != true || visible(tag)

  fun record(hostId: String, tag: String) {
    val recent = posted.getOrPut(hostId) { linkedSetOf() }
    recent.remove(tag)
    recent.add(tag)
    if (recent.size > 64) recent.remove(recent.first())
  }

  fun forget(hostId: String) {
    posted.remove(hostId)
  }

  fun retain(hostIds: Set<String>) {
    posted.keys.retainAll(hostIds)
  }
}
