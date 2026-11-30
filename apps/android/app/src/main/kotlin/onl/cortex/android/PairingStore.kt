package onl.cortex.android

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

internal class PairingStore(context: Context) {
    private val preferences = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)
    private val alias = "cortex-device"
    private val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun load(): Credential? {
        val encoded = preferences.getString("sealed", null) ?: return null
        val data = JSONObject(unseal(encoded))
        val origin = PairingInvite.parseOrigin(data.getString("origin"))
            ?: throw HostFailure("The saved pairing requires a valid HTTPS origin. Pair again over HTTPS.")
        return Credential(origin, data.getString("token"), data.objects("scopes") { getString(it) }.toSet())
    }

    fun save(credential: Credential) {
        val data = JSONObject().put("origin", credential.origin.toASCIIString())
            .put("token", credential.token).put("scopes", JSONArray(credential.scopes))
        check(preferences.edit().putString("sealed", seal(data.toString())).commit())
    }

    fun unseal(encoded: String): String {
        val bytes = Base64.decode(encoded, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val key = keyStore.getKey(alias, null) as? SecretKey ?: error("The stored pairing key is unavailable.")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, IV_SIZE))
        return String(cipher.doFinal(bytes, IV_SIZE, bytes.size - IV_SIZE), Charsets.UTF_8)
    }

    fun seal(value: String): String {
        val key = keyStore.getKey(alias, null) as? SecretKey ?: KeyGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build())
            }.generateKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        check(cipher.iv.size == IV_SIZE)
        val encrypted = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(encrypted, Base64.NO_WRAP)
    }

    fun clear() {
        check(preferences.edit().remove("sealed").commit())
    }

    private companion object {
        const val IV_SIZE = 12
    }
}
