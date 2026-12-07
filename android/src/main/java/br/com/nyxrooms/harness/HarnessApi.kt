package br.com.nyxrooms.harness

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.net.URLEncoder
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

const val ORIGIN = "https://nyxrooms.com"
const val BASE = "$ORIGIN/codex-agent"
private const val COOKIE = "__Secure-codex_session"
private const val BIOMETRIC_KEY = "harness_biometric_session_v1"

fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
fun obj(vararg pairs: Pair<String, Any?>) = JSONObject().apply { pairs.forEach { (k, v) -> put(k, v ?: JSONObject.NULL) } }
fun JSONArray?.objects() = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
fun JSONArray?.strings() = if (this == null) emptyList() else (0 until length()).mapNotNull { opt(it)?.toString() }
fun JSONObject.str(key: String) = if (isNull(key)) "" else optString(key)

class HarnessHttpError(val status: Int, message: String) : IllegalStateException(message)

class SessionExpired : Exception("Sua sessão expirou. Entre novamente.")

/** HTTPS client for the Harness API. The session cookie is kept encrypted with an Android Keystore key. */
class HarnessApi(context: Context) {
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return (store.getKey(COOKIE, null) as? SecretKey) ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(COOKIE, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            generateKey()
        }
    }

    companion object { @Volatile private var unlockedCookie = "" }
    fun biometricEnabled() = prefs.getBoolean("biometric_enabled", false)
    fun biometricLocked() = biometricEnabled() && cookie.isEmpty()

    private var cookie = if (biometricEnabled()) unlockedCookie else runCatching {
        val bytes = Base64.decode(prefs.getString("encrypted", "") ?: "", Base64.NO_WRAP)
        if (bytes.size < 13) "" else Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            String(doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
        }
    }.getOrDefault("")

    /** Cookie string for the in-app WebView preview (same session, never logged). */
    /** Cookie request header for the background event stream. */
    fun cookieHeader() = if (cookie.isEmpty()) "" else "$COOKIE=$cookie"

    fun sessionCookie() = if (cookie.isEmpty()) "" else "$COOKIE=$cookie; Secure; Path=/codex-agent"

    private fun biometricKey(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(BIOMETRIC_KEY, null) as? SecretKey)?.let { return it }
        check(create) { "Chave biométrica indisponível. Entre com senha novamente." }
        val builder = KeyGenParameterSpec.Builder(BIOMETRIC_KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
        if (android.os.Build.VERSION.SDK_INT >= 30) builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
        else @Suppress("DEPRECATION") builder.setUserAuthenticationValidityDurationSeconds(-1)
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run { init(builder.build()); generateKey() }
    }

    fun biometricCipherForEnable(): Cipher {
        check(cookie.isNotEmpty()) { "Entre na sua conta antes de ativar a biometria." }
        return Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, biometricKey(true)) }
    }

    fun enableBiometric(cipher: Cipher) {
        check(cookie.isNotEmpty()) { "Sua sessão não está disponível." }
        val encrypted = cipher.iv + cipher.doFinal(cookie.toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString("biometric_encrypted", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .putBoolean("biometric_enabled", true).remove("encrypted").commit()) { "Não consegui salvar a configuração." }
        unlockedCookie = cookie
    }

    fun biometricCipherForUnlock(): Cipher {
        val bytes = Base64.decode(prefs.getString("biometric_encrypted", "") ?: "", Base64.NO_WRAP)
        check(bytes.size > 12) { "Sessão biométrica indisponível. Entre com senha novamente." }
        return Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, biometricKey(false), GCMParameterSpec(128, bytes.copyOfRange(0, 12))) }
    }

    fun unlockBiometric(cipher: Cipher) {
        val bytes = Base64.decode(prefs.getString("biometric_encrypted", "") ?: "", Base64.NO_WRAP)
        val value = String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
        check(value.isNotEmpty()) { "Sessão biométrica vazia." }
        cookie = value; unlockedCookie = value
    }

    fun disableBiometric() {
        check(cookie.isNotEmpty()) { "Desbloqueie a sessão antes de alterar a configuração." }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val encrypted = cipher.iv + cipher.doFinal(cookie.toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString("encrypted", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .remove("biometric_encrypted").putBoolean("biometric_enabled", false).commit()) { "Não consegui salvar a configuração." }
        unlockedCookie = ""
        runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(BIOMETRIC_KEY) } }
    }

    fun clear() {
        cookie = ""; unlockedCookie = ""
        prefs.edit().remove("encrypted").remove("biometric_encrypted").remove("biometric_enabled").commit()
        runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(BIOMETRIC_KEY) } }
    }

    private fun open(path: String, method: String, data: JSONObject?, ifNoneMatch: String? = null): javax.net.ssl.HttpsURLConnection {
        val conn = URL(BASE + path).openConnection() as javax.net.ssl.HttpsURLConnection
        if (ifNoneMatch != null) conn.setRequestProperty("If-None-Match", ifNoneMatch)
        conn.instanceFollowRedirects = false
        conn.connectTimeout = 12000
        conn.readTimeout = if (path.startsWith("/api/server-health")) 65000 else 25000
        // Every header must be set before the body is written (that opens the connection).
        conn.setRequestProperty("Accept", if (path.startsWith("/api/local-files") || path.startsWith("/api/images")) "*/*" else "application/json")
        if (path.startsWith("/api/") && cookie.isNotEmpty()) conn.setRequestProperty("Cookie", "$COOKIE=$cookie")
        if (method != "GET") {
            conn.requestMethod = method
            conn.setRequestProperty("Origin", ORIGIN)
        }
        if (data != null) {
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.doOutput = true
            conn.outputStream.use { it.write(data.toString().toByteArray(Charsets.UTF_8)) }
        }
        return conn
    }

    /** path -> ETag of the last conditional response this process received. */
    private val etags = object : LinkedHashMap<String, String>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > 40
    }

    /**
     * Conditional GET: returns null when the server answers 304 (nothing changed since the
     * previous conditional call for this path), saving the download and the JSON parse.
     */
    fun callIfChanged(path: String): JSONObject? {
        val previous = synchronized(etags) { etags[path] }
        val conn = open(path, "GET", null, previous)
        try {
            if (conn.responseCode == 304) return null
        } catch (error: Exception) { conn.disconnect(); throw error }
        return finish(conn, path).also { conn.getHeaderField("ETag")?.let { tag -> synchronized(etags) { etags[path] = tag } } }
    }

    fun forgetEtag(path: String) { synchronized(etags) { etags.remove(path) } }

    fun call(path: String, data: JSONObject? = null, method: String = if (data != null) "POST" else "GET"): JSONObject =
        finish(open(path, method, data), path)

    private fun finish(conn: javax.net.ssl.HttpsURLConnection, path: String): JSONObject {
        try {
            val status = conn.responseCode
            val raw = (if (status in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = runCatching { JSONObject(raw) }.getOrNull()
            if (status == 401 && !path.startsWith("/api/auth/")) {
                clear()
                throw SessionExpired()
            }
            if (status !in 200..299) throw HarnessHttpError(status, json?.str("error")?.ifBlank { null } ?: "Servidor respondeu HTTP $status.")
            if (path == "/api/auth/login/verify") {
                val value = conn.headerFields.entries.filter { it.key.equals("Set-Cookie", true) }
                    .flatMap { it.value }.map { it.substringBefore(';') }
                    .firstOrNull { it.startsWith("$COOKIE=") }?.substringAfter('=') ?: error("O servidor não enviou a sessão.")
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key())
                val encrypted = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
                prefs.edit().putString("encrypted", Base64.encodeToString(encrypted, Base64.NO_WRAP)).apply()
                cookie = value
            }
            return json ?: error("Resposta inesperada do servidor.")
        } finally { conn.disconnect() }
    }

    /** Raw bytes (images from /api/local-files, /api/images). Limited to 8 MB like the server. */
    fun bytes(path: String): ByteArray {
        val conn = open(path, "GET", null)
        try {
            val status = conn.responseCode
            if (status == 401) { clear(); throw SessionExpired() }
            if (status !in 200..299) error("HTTP $status")
            val length = conn.contentLengthLong
            if (length > 8L * 1024 * 1024) error("Imagem grande demais.")
            return conn.inputStream.use { it.readBytes() }
        } finally { conn.disconnect() }
    }
}
