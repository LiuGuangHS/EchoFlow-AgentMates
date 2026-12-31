package app.agentmates.duty

/** One computer the service pulls from; mirrors `DutyHost` in `src/state/backgroundDuty.ts`. */
internal data class DutyHost(
  val hostId: String,
  val hostName: String,
  val origin: String,
  val headers: Map<String, String>,
  val token: String
) {
  private fun matchesPairing(id: String, credential: String): Boolean =
    hostId == id && credential.startsWith("native_") && headers["Authorization"] == "Bearer $credential"

  fun canRetire(id: String, oldOrigin: String, proof: String, credential: String, pending: String?): Boolean =
    matchesPairing(id, credential) && origin == oldOrigin && proof.isNotEmpty() && (pending == null || pending == proof)

  // After process death only the committed origin is known. A pending proof is mandatory here.
  fun canRetireAfterRestart(id: String, currentOrigin: String, proof: String, credential: String, pending: String?): Boolean =
    matchesPairing(id, credential) && proof.isNotEmpty() && pending == proof &&
      currentOrigin.startsWith("https://") && origin != currentOrigin

  fun sameBinding(previous: DutyHost?): Boolean =
    previous != null && hostId == previous.hostId && token == previous.token &&
      headers - "Origin" == previous.headers - "Origin"
}

/** Keep the original rows, including unreadable records and fields owned by newer clients. */
internal class DutyRecords<T>(private val rows: List<T>, parse: (T) -> DutyHost?) {
  private val parsed = rows.map(parse)
  val hosts = parsed.filterNotNull()
  val complete = hosts.size == rows.size

  fun changedBindings(next: List<DutyHost>): Set<String> {
    val previous = hosts.associateBy { it.hostId }
    val current = next.associateBy { it.hostId }
    return (previous.keys + current.keys).filterTo(mutableSetOf()) { id ->
      current[id]?.sameBinding(previous[id]) != true
    }
  }

  fun rewrite(next: List<DutyHost>, encode: (DutyHost) -> T): List<T> {
    // An opaque row could own the same ID as a new registration. Only prune known bindings.
    val added = next.filterNot { it in hosts }
    check(complete || added.isEmpty())
    val kept = rows.filterIndexed { index, _ ->
      val host = parsed[index]
      host == null || host in next
    }
    return kept + added.map(encode)
  }
}

/** One live worker. Renew and retire run under the store lock; a pull only reads the generation. */
internal class DutyRegistration {
  @Volatile var generation = 0L
    private set

  fun renew() {
    generation++
  }

  fun retire(pullGeneration: Long, remove: () -> Unit): Boolean {
    if (generation != pullGeneration) return false
    remove()
    return true
  }
}
