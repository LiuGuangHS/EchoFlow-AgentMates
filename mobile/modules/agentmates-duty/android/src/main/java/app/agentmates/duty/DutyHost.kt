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
