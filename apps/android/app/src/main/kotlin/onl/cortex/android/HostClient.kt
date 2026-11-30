package onl.cortex.android

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import javax.net.ssl.SSLException

internal data class Credential(val origin: URI, val token: String, val scopes: Set<String>)

internal class HostClient private constructor(private val origin: URI, private val token: String?) {
    constructor(credential: Credential) : this(credential.origin, credential.token)

    companion object {
        private val tokenFormat = Regex("[A-Za-z0-9_-]{43}")
        private val sessionId = Regex("ses_[0-9a-f]{12}")
        private val approvalId = Regex("perm_[0-9a-f]{12}")

        fun claim(invite: PairingInvite): Credential {
            val reply = HostClient(invite.origin, null).call("/v1/pair", JSONObject().put("code", invite.code))
            val token = reply.getString("token")
            require(tokenFormat.matches(token)) { "The host returned an invalid device token." }
            return Credential(invite.origin, token, reply.objects("scopes") { getString(it) }.toSet())
        }
    }

    fun sessions(): List<Session> = call("/v1/sessions").items("sessions", Session::decode)

    fun events(id: String, after: Long, limit: Int): List<HostEvent> {
        require(sessionId.matches(id))
        return call("/v1/sessions/$id/events?after=$after&limit=$limit").items("events", HostEvent::decode)
    }

    fun approvals(session: String): List<Approval> =
        call("/v1/permissions").items("permissions", Approval::decode).filter { it.sessionId == session }

    fun decide(id: String, allow: Boolean) {
        require(approvalId.matches(id))
        call("/v1/permissions/$id", JSONObject().put("decision", if (allow) "allow" else "deny"))
    }

    fun changes(id: String): Changes {
        require(sessionId.matches(id))
        return Changes.decode(call("/v1/sessions/$id/changes"))
    }

    private fun call(path: String, body: JSONObject? = null): JSONObject {
        val connection = origin.resolve(path).toURL().openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 5000
            connection.readTimeout = 8000
            connection.setRequestProperty("Accept", "application/json")
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                val bytes = body.toString().toByteArray(Charsets.UTF_8)
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            val status = connection.responseCode
            if (status in 300..399) throw HostFailure("The host redirected the request. Use its final address to pair.")
            if (status !in 200..299) {
                val error = connection.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                val details = error?.let { runCatching { JSONObject(it).optJSONObject("error") }.getOrNull() }
                val message = details?.text("message") ?: "The host answered HTTP $status."
                throw HostFailure(listOfNotNull(message, details?.text("fix")).joinToString(" "))
            }
            return connection.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
        } catch (error: SSLException) {
            throw HostFailure("Could not verify the host's HTTPS connection.")
        } catch (error: IOException) {
            if (error is HostFailure) throw error
            throw HostFailure("Could not reach the Cortex host. Check its address and your connection.")
        } finally {
            connection.disconnect()
        }
    }
}

internal class HostFailure(message: String) : IOException(message)
