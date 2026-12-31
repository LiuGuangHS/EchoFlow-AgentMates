package app.agentmates.duty

fun main() {
  val origin = "https://old.fixture.invalid"
  val credential = "native_fixture"
  val proof = "A".repeat(64)
  val headers = mapOf("Authorization" to "Bearer $credential", "Origin" to origin)
  val previous = DutyHost("laptop", "Laptop", origin, headers, "fixture-pull-token")
  val nextOrigin = "https://new.fixture.invalid"
  val moved = previous.copy(origin = nextOrigin, headers = headers + ("Origin" to nextOrigin))
  val pairedAgain = previous.copy(headers = headers + ("Authorization" to "Bearer native_replacement"))
  fun accepts(host: DutyHost, pending: String?) =
    host.canRetire(previous.hostId, origin, proof, credential, pending)

  check(accepts(previous, proof))
  check(accepts(previous, null))
  check(!accepts(previous, "B".repeat(64)))
  check(!accepts(previous.copy(hostId = "office"), proof))
  check(!accepts(moved, proof))
  check(!accepts(pairedAgain, proof))
  check(!accepts(pairedAgain, null))
  check(moved.sameBinding(previous))
  check(!pairedAgain.sameBinding(previous))
  check(!previous.copy(token = "another-pull-token").sameBinding(previous))

  fun afterRestart(host: DutyHost, pending: String? = proof) =
    host.canRetireAfterRestart(previous.hostId, nextOrigin, proof, credential, pending)

  check(afterRestart(previous))
  check(!afterRestart(previous, null))
  check(!afterRestart(previous, "B".repeat(64)))
  check(!afterRestart(previous.copy(hostId = "office")))
  check(!afterRestart(moved))
  check(!afterRestart(pairedAgain))
  check(!previous.canRetireAfterRestart(previous.hostId, "", proof, credential, proof))
  check(!previous.canRetireAfterRestart(previous.hostId, nextOrigin, "", credential, ""))

  // A 404 from a pull started before re-registration cannot retire the new
  // registration, even with identical host, credentials and pull token.
  val registration = DutyRegistration()
  val firstPull = registration.generation
  registration.renew()
  var removals = 0
  check(!registration.retire(firstPull) { removals++ })
  check(removals == 0)
  val nextPull = registration.generation
  check(runCatching { registration.retire(nextPull) { error("store unavailable") } }.isFailure)
  check(registration.retire(nextPull) { removals++ })
  check(removals == 1)

  // A broken row must survive removal of a different, readable binding.
  val office = previous.copy(hostId = "office")
  val rows = listOf("laptop", "broken", "office-with-extra-fields")
  fun snapshot(records: List<String>) = DutyRecords(records) { row ->
    when (row) {
      "laptop" -> previous
      "office-with-extra-fields" -> office
      else -> null
    }
  }
  val mixed = snapshot(rows)
  check(mixed.hosts == listOf(previous, office))
  check(mixed.changedBindings(listOf(moved, office)).isEmpty())
  check(mixed.changedBindings(listOf(pairedAgain, office)) == setOf("laptop"))
  check(mixed.changedBindings(listOf(previous.copy(token = "new"), office)) == setOf("laptop"))
  check(mixed.changedBindings(listOf(office)) == setOf("laptop"))
  check(mixed.changedBindings(listOf(previous.copy(hostName = "renamed"), office)).isEmpty())
  check(snapshot(emptyList()).changedBindings(listOf(previous)) == setOf("laptop"))
  val kept = mixed.rewrite(listOf(office)) { _, _ -> error("unexpected registration") }
  check(kept == rows.drop(1))
  val restarted = snapshot(kept)
  check(restarted.hosts == listOf(office))
  check(restarted.rewrite(emptyList()) { _, _ -> error("unexpected registration") } == listOf("broken"))
  check(runCatching { mixed.rewrite(listOf(moved, office)) { _, _ -> "replacement" } }.isFailure)
  check(snapshot(listOf("laptop")).rewrite(listOf(moved)) { _, _ -> "replacement" } == listOf("replacement"))

  val renamed = previous.copy(hostName = "Renamed")
  val relocated = moved.copy(hostName = renamed.hostName)
  val laptopRow = mapOf(
    "hostId" to "laptop",
    "hostName" to "Laptop",
    "origin" to origin,
    "headers" to headers,
    "token" to "fixture-pull-token",
    "future" to mapOf("display" to listOf("compact", "quiet"))
  )
  val officeRow = office.toRecord(null) + mapOf("future" to mapOf("office" to true))
  fun readRows(saved: List<Map<String, Any>>) = DutyRecords(saved) { row ->
    val storedHeaders = row.getValue("headers") as Map<*, *>
    DutyHost(
      row.getValue("hostId") as String,
      row.getValue("hostName") as String,
      row.getValue("origin") as String,
      storedHeaders.entries.associate { (key, value) -> (key as String) to (value as String) },
      row.getValue("token") as String
    )
  }

  val original = readRows(listOf(laptopRow, officeRow))
  val afterRename = original.rewrite(listOf(office, renamed), DutyHost::toRecord)
  check(afterRename == listOf(officeRow, laptopRow + ("hostName" to renamed.hostName)))
  val afterMove = readRows(afterRename).rewrite(listOf(office, relocated), DutyHost::toRecord)
  check(afterMove == listOf(officeRow, afterRename.last() + mapOf("origin" to nextOrigin, "headers" to moved.headers)))
  val reloaded = readRows(afterMove)
  check(reloaded.hosts == listOf(office, relocated))
  val withoutOrigin = relocated.copy(headers = relocated.headers - "Origin")
  val removedHeader = reloaded.rewrite(listOf(office, withoutOrigin), DutyHost::toRecord)
  check(removedHeader == listOf(officeRow, afterMove.last() + ("headers" to withoutOrigin.headers)))
  for (replacement in listOf(pairedAgain, previous.copy(token = "another-pull-token"))) {
    val replaced = reloaded.rewrite(listOf(office, replacement), DutyHost::toRecord)
    check(replaced.first() == officeRow && "future" !in replaced.last())
    check(readRows(replaced).hosts == listOf(office, replacement))
  }
}
