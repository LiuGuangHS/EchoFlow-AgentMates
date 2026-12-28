package app.agentmates.duty

/** One computer the service pulls from; mirrors `DutyHost` in `src/state/backgroundDuty.ts`. */
internal data class DutyHost(
  val hostId: String,
  val hostName: String,
  val origin: String,
  val headers: Map<String, String>,
  val token: String
) {
  fun canRetire(id: String, oldOrigin: String, proof: String, credential: String, pending: String?): Boolean =
    hostId == id && origin == oldOrigin && credential.startsWith("native_") &&
      headers["Authorization"] == "Bearer $credential" && proof.isNotEmpty() &&
      (pending == null || pending == proof)

  fun sameBinding(previous: DutyHost?): Boolean =
    previous != null && hostId == previous.hostId && token == previous.token &&
      headers - "Origin" == previous.headers - "Origin"
}
