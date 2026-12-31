package app.agentmates.duty

fun main() {
  val legacy = mapOf("hostId" to "desk", "sessionId" to "chat", "eventType" to "completed")
  val first = legacy + ("runId" to "R_one")
  val second = legacy + mapOf("runId" to "R-two", "eventType" to "error")
  fun tag(
    data: Map<String, Any?>,
    host: String = "desk",
    resultCategory: Boolean = true,
    deliveryId: String? = "delivery-1"
  ) = scheduledDutyResultTag(host, resultCategory, deliveryId, data.size, data::get)

  // A pull can contain two results completed at the same millisecond. A later
  // delivery for the same run replaces just its entry, even with a fresh ID.
  val completedAt = 1_798_675_200_000L
  val visible = mutableMapOf<String, Long>()
  val firstTag = checkNotNull(tag(first))
  val secondTag = checkNotNull(tag(second, deliveryId = "delivery-2"))
  visible[firstTag] = completedAt
  visible[secondTag] = completedAt
  check(visible.size == 2)
  visible[checkNotNull(tag(first, deliveryId = "delivery-3"))] = completedAt + 5_000
  check(visible.size == 2 && visible[firstTag] == completedAt + 5_000 && visible[secondTag] == completedAt)
  check(tag(first + ("eventType" to "error")) == firstTag)
  check(checkNotNull(tag(first + ("sessionId" to "other"))) != firstTag)
  check(checkNotNull(tag(first + ("hostId" to "other"), host = "other")) != firstTag)
  check(tag(first + ("sessionId" to "a:b")) != tag(first + mapOf("hostId" to "desk:a", "sessionId" to "b"), host = "desk:a"))
  check(!firstTag.startsWith("agentmates:"))

  check(tag(legacy) == null)
  check(tag(first, resultCategory = false) == null)
  check(tag(first, host = "other") == null)
  for (delivery in listOf(null, "", " ")) check(tag(first, deliveryId = delivery) == null)
  for (key in first.keys) check(tag((first - key) + ("unknown" to "value")) == null)
  for (key in listOf("requestId", "requestInstanceId", "notificationAction", "preview", "completedAt")) {
    check(tag(first + (key to "")) == null)
  }
  for (value in listOf(null, 17, true, "", " ")) {
    check(tag(first + ("sessionId" to value)) == null)
    check(tag(first + ("hostId" to value)) == null)
  }
  for (event in listOf("decision", "test", "host_address", "failed", "timeout", "completed ")) {
    check(tag(first + ("eventType" to event)) == null)
  }
  check(tag(first + ("runId" to "a")) != null)
  check(tag(first + ("runId" to "Z9_-".repeat(50))) != null)
  for (id in listOf(null, 1, true, "", " ", "x\n", "x/y", "x?y", "x&y", "x:y", "a.b", "任务", "a".repeat(201))) {
    check(tag(first + ("runId" to id)) == null)
  }

  fun target(data: Map<String, Any?>, result: Boolean = true, id: String? = "delivery-1") =
    dutyPostTarget("desk", result, id, data.size, data::containsKey, data::get)

  check(checkNotNull(target(legacy)).runTag == null)
  check(checkNotNull(target(first)).runTag == firstTag)
  check(target(first, id = null) == null)
  check(target(first, result = false) == null)
  val decision = legacy + mapOf("eventType" to "decision", "requestId" to "approve", "requestInstanceId" to "one")
  check(checkNotNull(target(decision, result = false)).runTag == null)
  check(target(decision + ("runId" to "mixed"), result = false) == null)
  check(target(decision + ("hostId" to "other"), result = false) == null)
  check(target(mapOf("eventType" to "test", "hostId" to "desk")) != null)
  check(target(mapOf("eventType" to "host_address", "hostId" to "desk", "addressProof" to "fixture")) != null)
  for (data in listOf(legacy, first)) {
    check(target(data + ("hostId" to "other")) == null)
    for (key in listOf("requestId", "requestInstanceId", "notificationAction", "notificationTap")) {
      check(target(data + (key to "approve")) == null)
      check(target(data + (key to ""), result = false) == null)
    }
  }
  for (id in listOf(null, 7, "", "bad/id", "x".repeat(201))) {
    check(target(first + ("runId" to id)) == null)
  }

  val receipts = DutyRunReceipts()
  fun canPost(tag: String?, shown: Set<String> = emptySet()) = receipts.canPost("desk", tag, shown::contains)
  check(receipts.canPost("desk", null) { error("ordinary alerts must not inspect the tray") })
  check(receipts.canPost("desk", firstTag) { error("first delivery must not inspect the tray") })
  val saved = receipts.record("desk", firstTag)
  check(!saved.contains(firstTag) && !saved.contains("desk") && !saved.contains("chat"))
  // A failed preference commit can be retried after the user dismissed the result.
  var persisted: String? = null
  val denied = SecurityException("storage denied")
  check(runCatching { receipts.flush("desk") { throw denied } }.exceptionOrNull() === denied)
  check(!canPost(firstTag))
  receipts.flush("other") { error("a different host cannot inherit a pending receipt") }
  receipts.flush("desk") { persisted = it }
  check(persisted == saved)
  receipts.flush("desk") { error("a successful write is final") }
  // A result was dismissed after notify(), and the service died before sending its next ACK.
  val restarted = DutyRunReceipts()
  restarted.restore("desk", saved)
  check(!restarted.canPost("desk", firstTag) { false })
  check(restarted.canPost("desk", firstTag) { it == firstTag })
  check(restarted.canPost("desk", secondTag) { false })
  check(restarted.canPost("other", firstTag) { false })
  check(restarted.canPost("desk", null) { error("ordinary alert") })
  val secondSaved = restarted.record("desk", secondTag)
  restarted.restore("desk", saved)
  check(!restarted.canPost("desk", secondTag) { false })
  check(restarted.record("desk", secondTag) == secondSaved)
  for (delivery in listOf("delivery-1", "replacement")) {
    val sameRun = checkNotNull(target(first, id = delivery)).runTag
    check(canPost(sameRun, setOf(firstTag, secondTag)))
    check(!canPost(sameRun, setOf(secondTag)))
  }
  check(canPost(secondTag))
  check(canPost(tag(first + ("sessionId" to "other"))))
  val other = checkNotNull(tag(first + ("hostId" to "other"), host = "other"))
  receipts.record("other", other)
  receipts.retain(setOf("desk"))
  receipts.flush("other") { error("removed pairing") }
  check(receipts.canPost("other", other) { false } && !canPost(firstTag))
  receipts.record("desk", firstTag)
  receipts.forget("desk")
  receipts.flush("desk") { error("replaced pairing") }
  check(canPost(firstTag))
  repeat(65) { receipts.record("desk", "tag-$it") }
  check(canPost("tag-0") && !canPost("tag-1") && !canPost("tag-64"))
  val recent = receipts.record("desk", "tag-64")
  val fresh = DutyRunReceipts()
  fresh.restore("desk", recent)
  check(fresh.canPost("desk", "tag-0") { false })
  check(!fresh.canPost("desk", "tag-1") { false })
  check(!fresh.canPost("desk", "tag-64") { false })
  fresh.restore("bad", "not a receipt")
  check(fresh.canPost("bad", firstTag) { false })
}
