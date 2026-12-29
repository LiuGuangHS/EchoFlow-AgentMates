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
}
