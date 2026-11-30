package onl.cortex.android

import android.app.Activity
import android.app.Instrumentation
import android.os.Bundle
import org.json.JSONObject

// These unit cases run against Android's JSONObject with the platform instrumentation runner.
class CortexTestRunner : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val cases = listOf(
            "parsesHostGeneratedPairingLinks" to ::parsesHostGeneratedPairingLinks,
            "refusesConflictingOrMalformedPairingLinks" to ::refusesConflictingOrMalformedPairingLinks,
            "refusesAHostThatIsNotAnHttpOrigin" to ::refusesAHostThatIsNotAnHttpOrigin,
            "decodesStoredEventsAndApprovalResults" to ::decodesStoredEventsAndApprovalResults,
            "keepsPayloadsForNewEventTypes" to ::keepsPayloadsForNewEventTypes,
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

        val http = PairingInvite.parse("cortex://pair?code=ABCD-0123&url=http%3A%2F%2F%5B%3A%3A1%5D%3A7717")
        check(http?.origin?.toASCIIString() == "http://[::1]:7717")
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

    private fun refusesAHostThatIsNotAnHttpOrigin() {
        for (badHost in listOf(
            "file%3A%2F%2Foffice.example",
            "https%3A%2F%2Fuser%40office.example",
            "https%3A%2F%2Foffice.example%2Fother",
            "https%3A%2F%2Foffice.example%3Fq%3Dx",
            "https%3A%2F%2Foffice.example%23fragment",
            "https%3A%2F%2Foffice.example%3A65536",
        )) check(PairingInvite.parse("cortex://pair?code=0123-ABCD&url=$badHost") == null)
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
}
