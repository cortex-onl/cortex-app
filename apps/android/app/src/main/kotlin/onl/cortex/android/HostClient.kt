package onl.cortex.android

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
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

    fun events(id: String, after: Long): EventPage {
        require(sessionId.matches(id))
        var limit = EVENT_PAGE_SIZE
        while (true) {
            try {
                val reply = call("/v1/sessions/$id/events?after=$after&limit=$limit")
                val items = reply.getJSONArray("events")
                if (items.length() > limit) throw HostFailure("The host returned too many events.")
                val rows = List(items.length()) { EventRow(HostEvent.decode(items.getJSONObject(it))) }
                return EventPage(rows, rows.size == limit)
            } catch (error: HostResponseTooLarge) {
                if (limit == 1) throw error
                limit /= 2
            }
        }
    }

    fun approvals(session: String): List<Approval> =
        call("/v1/permissions").items("permissions", Approval::decode).filter { it.sessionId == session }

    fun decide(approval: Approval, decision: String) {
        require(approvalId.matches(approval.id))
        if (!approval.offers(decision)) throw HostFailure("This approval does not offer that decision.")
        call("/v1/permissions/${approval.id}", JSONObject().put("decision", decision))
    }

    fun changes(id: String): Changes {
        require(sessionId.matches(id))
        return Changes.decode(call("/v1/sessions/$id/changes"))
    }

    private fun call(path: String, body: JSONObject? = null): JSONObject {
        if (PairingInvite.parseOrigin(origin.toASCIIString()) == null) {
            throw HostFailure(PairingInvite.refusal(origin.toASCIIString()))
        }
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
                val error = connection.errorStream?.use { it.readHostText() }
                val details = error?.let { runCatching { JSONObject(it).optJSONObject("error") }.getOrNull() }
                val message = details?.text("message") ?: "The host answered HTTP $status."
                throw HostFailure(listOfNotNull(message, details?.text("fix")).joinToString(" "))
            }
            return connection.inputStream.use { JSONObject(it.readHostText()) }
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

internal open class HostFailure(message: String) : IOException(message)
internal class HostResponseTooLarge : HostFailure("The host response is too large to load on Android.")

internal fun InputStream.readHostText(maxBytes: Int = 2 * 1024 * 1024): String {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val count = read(buffer, 0, minOf(buffer.size, maxBytes - output.size() + 1))
        if (count == -1) return String(output.toByteArray(), Charsets.UTF_8)
        if (count > maxBytes - output.size()) throw HostResponseTooLarge()
        output.write(buffer, 0, count)
    }
}
