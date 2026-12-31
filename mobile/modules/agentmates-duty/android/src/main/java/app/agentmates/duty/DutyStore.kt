package app.agentmates.duty

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The host list survives process death and reboots so the service can restart on
 * its own. It holds connection credentials, so it is sealed with a Keystore key,
 * like the app's SecureStore entries. Every change is a read-modify-write under
 * one lock: the app and the service's own threads both edit it.
 */
internal object DutyStore {
  private const val PREFS = "agentmates_duty"
  private const val LEGACY_PREFS = "cchaha_duty"
  private const val CONFIG = "config"
  private const val RUN_RECEIPTS = "posted-runs:v1:"
  const val ADDRESS_PREFIX = "address:"
  private const val KEY_ALIAS = "agentmates_duty_config"
  private const val LEGACY_KEY_ALIAS = "cchaha_duty_config"

  fun host(item: JSONObject, forUpdate: Boolean = true): DutyHost? {
    // Both shipped formats are unversioned. Keep reading other hosts but never rewrite a future format.
    if (item.has("version") || item.has("schemaVersion")) {
      check(!forUpdate) { "Unsupported duty configuration version" }
      return null
    }
    val origin = item.opt("origin") as? String ?: return null
    val token = item.opt("token") as? String ?: return null
    val hostId = item.opt("hostId") as? String ?: return null
    if (hostId.isEmpty() || token.isEmpty() || !(origin.startsWith("http://") || origin.startsWith("https://"))) return null
    val headers = mutableMapOf<String, String>()
    val values = item.optJSONObject("headers") ?: return null
    for (key in values.keys()) headers[key] = values.opt(key) as? String ?: return null
    return DutyHost(hostId, item.optString("hostName").ifEmpty { "电脑" }, origin.trimEnd('/'), headers, token)
  }

  @Synchronized
  fun update(context: Context, change: (List<DutyHost>) -> List<DutyHost>): List<DutyHost> {
    val snapshot = read(context)
    val previous = snapshot.hosts
    val next = change(previous)
    if (next != previous) save(context, next, snapshot)
    val pending = pendingAddresses(context)
    if (pending.isNotEmpty()) {
      val current = next.associateBy { it.hostId }
      val original = previous.associateBy { it.hostId }
      for ((id, proof) in pending) {
        if (id !in original && id !in current) continue
        val host = current[id]
        if (host == null || !host.sameBinding(original[id])) {
          confirmAddress(context, id, proof)
        }
      }
    }
    return next
  }

  fun preferences(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun postedRuns(context: Context, id: String): String? =
    preferences(context).all[RUN_RECEIPTS + id] as? String

  fun keepPostedRuns(context: Context, id: String, saved: String) {
    val prefs = preferences(context)
    val key = RUN_RECEIPTS + id
    val original = prefs.getString(key, null)
    if (!prefs.edit().putString(key, saved).commit()) {
      // A failed commit still updates the cache. Force a real write on retry.
      prefs.edit().putString(key, original).apply()
      error("Could not persist duty receipts")
    }
  }

  @Synchronized
  fun retireAddress(context: Context, id: String, matches: (DutyHost, String?) -> Boolean): List<DutyHost>? {
    val pending = preferences(context).getString(ADDRESS_PREFIX + id, null)
    val snapshot = read(context)
    val old = snapshot.hosts.singleOrNull { it.hostId == id } ?: return null
    if (!matches(old, pending)) return null
    val remaining = snapshot.hosts - old
    save(context, remaining, snapshot)
    return remaining
  }

  @Synchronized
  fun keepAddress(context: Context, host: DutyHost, proof: String) {
    if (host !in read(context).hosts) return
    check(preferences(context).edit().putString(ADDRESS_PREFIX + host.hostId, proof).commit())
  }

  fun pendingAddresses(context: Context): Map<String, String> =
    preferences(context).all.entries.mapNotNull { (key, value) ->
      if (key.startsWith(ADDRESS_PREFIX) && value is String) key.removePrefix(ADDRESS_PREFIX) to value else null
    }.toMap()

  @Synchronized
  fun confirmAddress(context: Context, id: String, proof: String) {
    val prefs = preferences(context)
    val key = ADDRESS_PREFIX + id
    if (prefs.getString(key, null) == proof) prefs.edit().remove(key).apply()
  }

  @Synchronized
  fun load(context: Context): List<DutyHost> = try {
    read(context, forUpdate = false).hosts
  } catch (_: Exception) {
    emptyList()
  }

  // A temporarily unreadable store must never become an empty input to a write.
  private fun snapshot(records: JSONArray, forUpdate: Boolean = true) =
    DutyRecords<Any>(List(records.length()) { records.get(it) }) { row ->
      (row as? JSONObject)?.let { host(it, forUpdate) }
    }

  private fun read(context: Context, forUpdate: Boolean = true): DutyRecords<Any> {
    val current = preferences(context).getString(CONFIG, null)
    val stored = current ?: readLegacy(context) ?: return snapshot(JSONArray())
    val sealed = Base64.decode(stored, Base64.NO_WRAP)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    val alias = if (current == null) LEGACY_KEY_ALIAS else KEY_ALIAS
    cipher.init(Cipher.DECRYPT_MODE, key(alias), GCMParameterSpec(128, sealed, 0, 12))
    val records = JSONArray(String(cipher.doFinal(sealed, 12, sealed.size - 12), Charsets.UTF_8))
    val snapshot = snapshot(records, forUpdate)
    if (current == null && snapshot.complete && snapshot.hosts.isNotEmpty()) {
      save(context, snapshot.hosts, snapshot)
    }
    return snapshot
  }

  private fun readLegacy(context: Context): String? =
    context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).getString(CONFIG, null)

  private fun save(context: Context, hosts: List<DutyHost>, snapshot: DutyRecords<Any>) {
    val rows = snapshot.rewrite(hosts) { host ->
      JSONObject().put("hostId", host.hostId).put("hostName", host.hostName).put("origin", host.origin)
        .put("headers", JSONObject(host.headers)).put("token", host.token)
    }
    // Keep the legacy ciphertext intact. An encrypted [] prevents re-import after the last removal.
    val changed = snapshot.changedBindings(hosts)
    if (rows.isEmpty() && readLegacy(context) == null) {
      commitConfig(context, null, changed)
      return
    }
    val json = JSONArray(rows).toString()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key(KEY_ALIAS, create = true))
    val sealed = cipher.iv + cipher.doFinal(json.toByteArray(Charsets.UTF_8))
    commitConfig(context, Base64.encodeToString(sealed, Base64.NO_WRAP), changed)
  }

  private fun commitConfig(context: Context, value: String?, changed: Set<String>) {
    val prefs = preferences(context)
    val original = prefs.getString(CONFIG, null)
    // Discard old receipts in the same transaction as removing or replacing a pairing.
    val previous = prefs.all
    val edit = prefs.edit().putString(CONFIG, value)
    for (id in changed) edit.remove(RUN_RECEIPTS + id)
    if (!edit.commit()) {
      // A failed commit can still change the memory cache. A retry must see the original binding.
      val restore = prefs.edit().putString(CONFIG, original)
      for (id in changed) {
        val key = RUN_RECEIPTS + id
        (previous[key] as? String)?.let { restore.putString(key, it) }
      }
      restore.apply()
      error("Could not persist duty configuration")
    }
  }

  private fun key(alias: String, create: Boolean = false): SecretKey {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (keyStore.getKey(alias, null) as? SecretKey)?.let { return it }
    check(create)
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }
}
