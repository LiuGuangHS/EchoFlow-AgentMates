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
  const val ADDRESS_PREFIX = "address:"
  private const val KEY_ALIAS = "agentmates_duty_config"
  private const val LEGACY_KEY_ALIAS = "cchaha_duty_config"

  fun host(item: JSONObject): DutyHost? {
    val origin = item.optString("origin")
    val token = item.optString("token")
    val hostId = item.optString("hostId")
    if (hostId.isEmpty() || token.isEmpty() || !(origin.startsWith("http://") || origin.startsWith("https://"))) return null
    val headers = mutableMapOf<String, String>()
    item.optJSONObject("headers")?.let { values ->
      values.keys().forEach { key -> headers[key] = values.optString(key) }
    }
    return DutyHost(hostId, item.optString("hostName").ifEmpty { "电脑" }, origin.trimEnd('/'), headers, token)
  }

  @Synchronized
  fun update(context: Context, change: (List<DutyHost>) -> List<DutyHost>): List<DutyHost> {
    val previous = load(context)
    val next = change(previous)
    save(context, next)
    val pending = pendingAddresses(context)
    if (pending.isNotEmpty()) {
      val current = next.associateBy { it.hostId }
      val original = previous.associateBy { it.hostId }
      for ((id, proof) in pending) {
        val host = current[id]
        if (host == null || !host.sameBinding(original[id])) {
          confirmAddress(context, id, proof)
        }
      }
    }
    return next
  }

  fun preferences(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  @Synchronized
  fun retireAddress(context: Context, id: String, origin: String, proof: String, credential: String): List<DutyHost>? {
    val hosts = load(context)
    val pending = preferences(context).getString(ADDRESS_PREFIX + id, null)
    val old = hosts.singleOrNull { it.canRetire(id, origin, proof, credential, pending) } ?: return null
    val remaining = hosts - old
    save(context, remaining)
    return remaining
  }

  @Synchronized
  fun keepAddress(context: Context, host: DutyHost, proof: String) {
    if (host !in load(context)) return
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
  fun load(context: Context): List<DutyHost> {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val stored = prefs.getString(CONFIG, null) ?: readLegacy(context)
    if (stored == null) return emptyList()
    val fromLegacy = prefs.getString(CONFIG, null) == null
    return try {
      val sealed = Base64.decode(stored, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key(context, fromLegacy), GCMParameterSpec(128, sealed, 0, 12))
      val hosts = JSONArray(String(cipher.doFinal(sealed, 12, sealed.size - 12), Charsets.UTF_8))
      val parsed = (0 until hosts.length()).mapNotNull { index -> hosts.optJSONObject(index)?.let(::host) }
      if (fromLegacy && parsed.isNotEmpty()) {
        save(context, parsed)
        context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).edit().remove(CONFIG).apply()
      }
      parsed
    } catch (_: Exception) {
      prefs.edit().remove(CONFIG).apply()
      emptyList()
    }
  }

  private fun readLegacy(context: Context): String? =
    context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).getString(CONFIG, null)

  private fun save(context: Context, hosts: List<DutyHost>) {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    if (hosts.isEmpty()) {
      prefs.edit().remove(CONFIG).apply()
      return
    }
    val json = JSONArray(hosts.map { host ->
      JSONObject().put("hostId", host.hostId).put("hostName", host.hostName).put("origin", host.origin)
        .put("headers", JSONObject(host.headers)).put("token", host.token)
    }).toString()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key(context))
    val sealed = cipher.iv + cipher.doFinal(json.toByteArray(Charsets.UTF_8))
    prefs.edit().putString(CONFIG, Base64.encodeToString(sealed, Base64.NO_WRAP)).apply()
  }

  private fun key(context: Context, allowLegacy: Boolean = false): SecretKey {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    if (allowLegacy) (keyStore.getKey(LEGACY_KEY_ALIAS, null) as? SecretKey)?.let { return it }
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
