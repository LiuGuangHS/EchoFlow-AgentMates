package app.agentmates.duty

import java.math.BigInteger
import java.security.MessageDigest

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

/** Under the DutyStore lock. Persist bounded fingerprints, never session IDs or notification content. */
internal class DutyRunReceipts {
  private val posted = mutableMapOf<String, LinkedHashSet<String>>()
  private val pending = mutableMapOf<String, String>()
  private val limit = 64
  private val fingerprint = Regex("[a-f0-9]{64}")

  private fun key(tag: String): String {
    val bytes = MessageDigest.getInstance("SHA-256").digest(tag.toByteArray(Charsets.UTF_8))
    return BigInteger(1, bytes).toString(16).padStart(64, '0')
  }

  fun restore(hostId: String, saved: String?) {
    if (hostId in posted || saved.isNullOrEmpty() || saved.length > limit * 65) return
    val keys = saved.split(',')
    if (keys.size <= limit && keys.all { fingerprint.matches(it) }) {
      posted[hostId] = LinkedHashSet(keys)
    }
  }

  // A replacement may update a visible result, but a tap or dismissal must stay final.
  fun canPost(hostId: String, tag: String?, visible: (String) -> Boolean): Boolean =
    tag == null || posted[hostId]?.contains(key(tag)) != true || visible(tag)

  fun record(hostId: String, tag: String): String {
    val recent = posted.getOrPut(hostId) { linkedSetOf() }
    val id = key(tag)
    recent.remove(id)
    recent.add(id)
    if (recent.size > limit) recent.remove(recent.first())
    val saved = recent.joinToString(",")
    pending[hostId] = saved
    return saved
  }

  fun flush(hostId: String, persist: (String) -> Unit) {
    val saved = pending[hostId] ?: return
    persist(saved)
    pending.remove(hostId)
  }

  fun forget(hostId: String) {
    posted.remove(hostId)
    pending.remove(hostId)
  }

  fun retain(hostIds: Set<String>) {
    posted.keys.retainAll(hostIds)
    pending.keys.retainAll(hostIds)
  }
}
