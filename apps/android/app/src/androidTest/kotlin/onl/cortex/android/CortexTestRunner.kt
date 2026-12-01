package onl.cortex.android

import android.app.Activity
import android.app.Application
import android.app.Instrumentation
import android.os.Bundle
import androidx.lifecycle.SavedStateHandle
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URI

// These unit cases run against Android's JSONObject with the platform instrumentation runner.
class CortexTestRunner : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val cases = listOf(
            "parsesHostGeneratedPairingLinks" to ::parsesHostGeneratedPairingLinks,
            "acceptsTheHostHttpLinkAndOtherLocalOrigins" to ::acceptsTheHostHttpLinkAndOtherLocalOrigins,
            "refusesPublicHttpOrigins" to ::refusesPublicHttpOrigins,
            "refusesConflictingOrMalformedPairingLinks" to ::refusesConflictingOrMalformedPairingLinks,
            "refusesAHostThatIsNotAnHttpsOrigin" to ::refusesAHostThatIsNotAnHttpsOrigin,
            "localHttpOpensASocketAndPublicHttpDoesNot" to ::localHttpOpensASocketAndPublicHttpDoesNot,
            "loadsASavedLocalHttpOriginAndRefusesAPublicOne" to ::loadsASavedLocalHttpOriginAndRefusesAPublicOne,
            "stalePairingConfirmationCannotClaimAReplacementInvite" to ::stalePairingConfirmationCannotClaimAReplacementInvite,
            "restoresOnlyAnEncryptedPendingInvite" to ::restoresOnlyAnEncryptedPendingInvite,
            "decodesStoredEventsAndApprovalResults" to ::decodesStoredEventsAndApprovalResults,
            "keepsPayloadsForNewEventTypes" to ::keepsPayloadsForNewEventTypes,
            "distinguishesIdenticalRelativeApprovalsByTheirDirectory" to ::distinguishesIdenticalRelativeApprovalsByTheirDirectory,
            "refusesDecisionsTheApprovalDoesNotOffer" to ::refusesDecisionsTheApprovalDoesNotOffer,
            "capsHostResponseBytesBeforeDecoding" to ::capsHostResponseBytesBeforeDecoding,
            "retainsBoundedRecentEventsAndPagesOlderEvents" to ::retainsBoundedRecentEventsAndPagesOlderEvents,
        )

        var failures = 0
        for ((index, case) in cases.withIndex()) {
            val (name, run) = case
            val status = Bundle().apply {
                putString("id", "Cortex")
                putString("class", javaClassName)
                putString("test", name)
                putInt("numtests", cases.size)
                putInt("current", index + 1)
            }
            sendStatus(1, status)
            try {
                run()
                sendStatus(0, status)
            } catch (failure: Throwable) {
                failures++
                status.putString("stack", failure.stackTraceToString())
                sendStatus(-2, status)
            }
        }
        val summary = if (failures == 0) "OK (${cases.size} tests)" else "FAILURES!!! $failures of ${cases.size} tests"
        finish(if (failures == 0) Activity.RESULT_OK else Activity.RESULT_CANCELED, Bundle().apply {
            putString("stream", "\n$summary\n")
        })
    }

    private val javaClassName = CortexTestRunner::class.java.name

    private fun parsesHostGeneratedPairingLinks() {
        val https = PairingInvite.parse("cortex://pair?url=https%3A%2F%2Foffice.example%3A7717&code=0123-ABCD")
        check(https?.origin?.toASCIIString() == "https://office.example:7717")
        check(https?.code == "0123-ABCD")

        val ipv6 = PairingInvite.parse("cortex://pair?code=ABCD-0123&url=https%3A%2F%2F%5B%3A%3A1%5D%3A7717")
        check(ipv6?.origin?.toASCIIString() == "https://[::1]:7717")
    }

    private fun acceptsTheHostHttpLinkAndOtherLocalOrigins() {
        val hostLink = PairingInvite.parse("cortex://pair?url=http%3A%2F%2F127.0.0.1%3A7739&code=5QFF-5GP6")
        check(hostLink?.origin?.toASCIIString() == "http://127.0.0.1:7739")
        check(hostLink?.code == "5QFF-5GP6")
        check(PairingInvite.cleartextWarning(hostLink!!.origin) == PairingInvite.CLEARTEXT_WARNING)

        val office = PairingInvite.parse("cortex://pair?url=http%3A%2F%2Foffice.local%3A7717&code=0123-ABCD")
        check(office?.origin?.toASCIIString() == "http://office.local:7717")

        val tailscale = PairingInvite.parse("cortex://pair?url=http%3A%2F%2F100.100.0.1%3A7717&code=0123-ABCD")
        check(tailscale?.origin?.host == "100.100.0.1")

        val privateAddress = PairingInvite.parse("cortex://pair?url=http%3A%2F%2F192.168.0.10%3A7717&code=0123-ABCD")
        check(privateAddress?.origin?.host == "192.168.0.10")

        val loopbackV6 = PairingInvite.parse("cortex://pair?code=ABCD-0123&url=http%3A%2F%2F%5B%3A%3A1%5D%3A7717")
        check(loopbackV6?.origin?.toASCIIString() == "http://[::1]:7717")

        val https = PairingInvite.parse("cortex://pair?url=https%3A%2F%2Foffice.example%3A7717&code=0123-ABCD")
        check(PairingInvite.cleartextWarning(https!!.origin) == null)

        for (host in listOf(
            "10.1.2.3", "172.16.5.5", "172.31.255.255", "169.254.1.1",
            "100.64.0.1", "100.127.255.255", "localhost", "my-mac",
            "fe80::1", "[fe80::1]", "fc00::1", "fd00::1", "FE80::1",
        )) check(PairingInvite.isLocalAddress(host)) { host }
    }

    private fun refusesPublicHttpOrigins() {
        check(PairingInvite.parse("cortex://pair?url=http%3A%2F%2Fexample.com&code=0123-ABCD") == null)
        check(PairingInvite.parse("cortex://pair?url=http%3A%2F%2F8.8.8.8%3A7717&code=0123-ABCD") == null)
        check(PairingInvite.problem("cortex://pair?url=http%3A%2F%2Fexample.com&code=0123-ABCD") == PairingInvite.PUBLIC_HTTP_REFUSAL)
        check(PairingInvite.problem("cortex://pair?url=http%3A%2F%2F8.8.8.8&code=0123-ABCD") == PairingInvite.PUBLIC_HTTP_REFUSAL)
        for (host in listOf(
            "example.com", "8.8.8.8", "1.2.3.4", "11.0.0.1",
            "172.15.255.255", "172.32.0.1", "100.128.0.1", "100.63.255.255",
            "192.169.0.1", "2001:db8::1", "[2001:db8::1]", "134744072", "127.1",
            "evil.local.com",
        )) check(!PairingInvite.isLocalAddress(host)) { host }
        check(PairingInvite.parse("cortex://pair?url=https%3A%2F%2Fexample.com&code=0123-ABCD")?.origin?.scheme == "https")
    }

    private fun refusesConflictingOrMalformedPairingLinks() {
        val link = "cortex://pair?url=https%3A%2F%2Foffice.example&code=0123-ABCD"
        for (invalid in listOf(
            "$link&code=AAAA-BBBB",
            "$link&url=https://other.example",
            "$link#another",
            link.replace("0123-ABCD", "invalid"),
            link.replace("0123-ABCD", "%zz"),
            link.replace("code=0123-ABCD", "token=owner"),
            link.replace("cortex://pair", "cortex://attacker@pair"),
            link.replace("cortex://pair", "cortex://pair/elsewhere"),
        )) check(PairingInvite.parse(invalid) == null)
    }

    private fun refusesAHostThatIsNotAnHttpsOrigin() {
        for (badHost in listOf(
            "file%3A%2F%2Foffice.example",
            "http%3A%2F%2Foffice.example",
            "http%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D%3A7717",
            "https%3A%2F%2Fuser%40office.example",
            "https%3A%2F%2Foffice.example%2Fother",
            "https%3A%2F%2Foffice.example%3Fq%3Dx",
            "https%3A%2F%2Foffice.example%23fragment",
            "https%3A%2F%2Foffice.example%3A65536",
        )) check(PairingInvite.parse("cortex://pair?code=0123-ABCD&url=$badHost") == null)
    }

    private fun loopback() = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))

    private fun localHttpOpensASocketAndPublicHttpDoesNot() {
        loopback().use { socket ->
            socket.soTimeout = 3000
            val worker = Thread {
                try {
                    val accepted = socket.accept()
                    accepted.soTimeout = 3000
                    val input = accepted.getInputStream()
                    val header = StringBuilder()
                    while ("\r\n\r\n" !in header && header.length < 8192) {
                        val next = input.read()
                        if (next < 0) break
                        header.append(next.toChar())
                    }
                    val body = "{\"sessions\":[]}".toByteArray(Charsets.US_ASCII)
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                        .toByteArray(Charsets.US_ASCII)
                    accepted.getOutputStream().write(head)
                    accepted.getOutputStream().write(body)
                    accepted.getOutputStream().flush()
                    accepted.close()
                } catch (_: Exception) {
                }
            }
            worker.isDaemon = true
            worker.start()
            val origin = URI("http://127.0.0.1:${socket.localPort}")
            val sessions = HostClient(Credential(origin, "A".repeat(43), setOf("read"))).sessions()
            worker.join(4000)
            check(sessions.isEmpty())
        }
        for (origin in listOf("http://example.com:7717", "http://8.8.8.8:7717")) {
            val failure = runCatching {
                HostClient(Credential(URI(origin), "A".repeat(43), setOf("read"))).sessions()
            }.exceptionOrNull()
            check(failure is HostFailure && failure.message == PairingInvite.PUBLIC_HTTP_REFUSAL) { origin }
        }
    }

    private fun loadsASavedLocalHttpOriginAndRefusesAPublicOne() = onMain {
        val store = PairingStore(targetContext)
        store.clear()
        try {
            val local = Credential(URI("http://127.0.0.1:7717"), "A".repeat(43), setOf("read"))
            store.save(local)
            val loaded = checkNotNull(store.load())
            check(loaded.origin.scheme == "http" && loaded.origin.host == "127.0.0.1")
            check(loaded.token == local.token)
            store.save(Credential(URI("http://example.com"), "B".repeat(43), setOf("read")))
            val failure = runCatching { store.load() }.exceptionOrNull()
            check(failure is HostFailure && failure.message == PairingInvite.PUBLIC_HTTP_REFUSAL)
        } finally {
            store.clear()
        }
    }

    private fun assertNoConnection(socket: ServerSocket) {
        socket.soTimeout = 100
        check(runCatching { socket.accept().close() }.exceptionOrNull() is SocketTimeoutException)
    }

    private fun onMain(run: () -> Unit) {
        var result: Result<Unit>? = null
        runOnMainSync { result = runCatching(run) }
        checkNotNull(result).getOrThrow()
    }

    private fun stalePairingConfirmationCannotClaimAReplacementInvite() {
        loopback().use { first ->
            loopback().use { second ->
                onMain {
                    val model = CortexModel(targetContext.applicationContext as Application, SavedStateHandle())
                    model.offerInvite("cortex://pair?url=https://127.0.0.1:${first.localPort}&code=0123-ABCD")
                    val displayed = checkNotNull(model.invite)
                    model.offerInvite("cortex://pair?url=https://127.0.0.1:${second.localPort}&code=ABCD-0123")
                    model.pair(displayed)
                    model.dismissInvite(displayed)
                    check(!model.busy)
                    check(model.invite?.origin?.port == second.localPort)
                }
                assertNoConnection(second)
            }
        }
    }

    private fun restoresOnlyAnEncryptedPendingInvite() = onMain {
        val application = targetContext.applicationContext as Application
        val link = "cortex://pair?url=https://office.example&code=0123-ABCD"
        val state = SavedStateHandle()
        val model = CortexModel(application, state)
        model.offerInvite(link)
        val snapshot = state.keys().associateWith { state.get<String>(it) }
        check(snapshot.size == 1)
        check(snapshot.values.none { it == null || it.contains("office.example") || it.contains("0123-ABCD") })

        val restoredState = SavedStateHandle(snapshot)
        val restored = CortexModel(application, restoredState)
        val invite = checkNotNull(restored.invite)
        check(invite == PairingInvite.parse(link))
        restored.dismissInvite(invite)
        check(restoredState.keys().isEmpty())
        check(CortexModel(application, restoredState).invite == null)
    }

    private fun decodesStoredEventsAndApprovalResults() {
        val reply = JSONObject("""
            {"events":[
                {"session_id":"ses_0123456789ab","seq":2147483648,"type":"message.completed","data":{"text":"Read the file."}},
                {"session_id":"ses_0123456789ab","seq":2147483649,"type":"permission.requested","data":{"title":"Write notes"}},
                {"session_id":"ses_0123456789ab","seq":2147483650,"type":"permission.resolved","data":{"decision":"deny","note":null}}
            ],"next_after":2147483650}
        """.trimIndent())
        val events = reply.items("events", HostEvent::decode)
        check(events.map(HostEvent::sequence) == listOf(2147483648L, 2147483649L, 2147483650L))
        check(events.map(HostEvent::label) == listOf("Agent response", "Approval requested", "Approval answered"))
        check(events.map(HostEvent::detail) == listOf("Read the file.", "Write notes", "deny"))
    }

    private fun keepsPayloadsForNewEventTypes() {
        val event = HostEvent.decode(JSONObject("""{"seq":9,"type":"new.event","data":{"extra":["a",42]}}"""))
        check(event.label == "new.event")
        check(event.detail.contains("extra"))
        check(event.data.getJSONArray("extra").getInt(1) == 42)
    }

    private fun approvalJson() = JSONObject("""
        {"id":"perm_0123456789ab","session_id":"ses_0123456789ab","title":"Write notes",
         "tool":"write_file","input":{"path":"demo.txt"}}
    """.trimIndent())

    private fun distinguishesIdenticalRelativeApprovalsByTheirDirectory() {
        val first = Approval.decode(approvalJson().put("cwd", "/work/one"))
        val second = Approval.decode(approvalJson().put("cwd", "/work/two"))
        check(first.input == second.input && first.title == second.title)
        check(first.cwd == "/work/one" && second.cwd == "/work/two")
    }

    private fun refusesDecisionsTheApprovalDoesNotOffer() {
        val ordinary = Approval.decode(approvalJson())
        check(ordinary.offers("allow") && ordinary.offers("deny") && !ordinary.offers("allow_session"))

        val denyOnly = Approval.decode(approvalJson().put("decisions", JSONArray(listOf("deny"))))
        check(!denyOnly.offers("allow") && denyOnly.offers("deny"))
        val empty = Approval.decode(approvalJson().put("decisions", JSONArray()))
        check(!empty.offers("allow") && !empty.offers("deny"))

        loopback().use { socket ->
            val origin = URI("https://127.0.0.1:${socket.localPort}")
            val client = HostClient(Credential(origin, "A".repeat(43), setOf("approve")))
            val refused = runCatching { client.decide(denyOnly, "allow") }.exceptionOrNull()
            check(refused is HostFailure && refused.message == "This approval does not offer that decision.")
            assertNoConnection(socket)
        }
    }

    private fun capsHostResponseBytesBeforeDecoding() {
        check("éé".toByteArray().inputStream().readHostText(maxBytes = 4) == "éé")
        val oversized = ByteArray(20).inputStream()
        check(runCatching { oversized.readHostText(maxBytes = 4) }.exceptionOrNull() is HostResponseTooLarge)
        check(oversized.available() == 15)
    }

    private fun retainsBoundedRecentEventsAndPagesOlderEvents() {
        val opened = EventTimeline.startingAt(350)
        check(opened.after == 250L)
        fun page(range: LongRange) = EventPage(range.map { EventRow(it, "Event", "") }, true)
        val timeline = opened.append(page(251L..350L)).append(page(351L..360L))
        check(timeline.recent.map(EventRow::sequence) == (261L..360L).toList())
        check(timeline.after == 360L)

        val older = page(201L..300L).endingAt(260)
        check(older.rows.map(EventRow::sequence) == (201L..260L).toList())
        check(!older.mayHaveMore)
        check(page(1L..100L).endingAt(260).mayHaveMore)

        val detail = "x".repeat(20_000)
        val row = EventRow(HostEvent(361, "message.completed", JSONObject().put("text", detail)))
        check(row.detail.length < detail.length && row.detail.endsWith("[Preview shortened]"))
    }
}
