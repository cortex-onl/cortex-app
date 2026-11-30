package onl.cortex.android

import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject.text(name: String): String? =
    (opt(name) as? String)?.takeIf { it.isNotEmpty() }

internal fun <T> JSONObject.items(name: String, decode: (JSONObject) -> T): List<T> =
    objects(name) { decode(getJSONObject(it)) }

internal fun <T> JSONObject.objects(name: String, decode: JSONArray.(Int) -> T): List<T> {
    val array = getJSONArray(name)
    return List(array.length()) { array.decode(it) }
}

internal data class Session(val id: String, val title: String, val agent: String, val state: String, val sequence: Long) {
    companion object {
        fun decode(json: JSONObject) = Session(
            json.getString("id"), json.getString("title"), json.getString("agent"), json.getString("state"),
            json.optLong("seq", 0),
        )
    }
}

internal data class HostEvent(val sequence: Long, val type: String, val data: JSONObject) {
    val label: String
        get() = when (type) {
            "turn.started" -> "Prompt"
            "message.completed" -> "Agent response"
            "permission.requested" -> "Approval requested"
            "permission.resolved" -> "Approval answered"
            "turn.failed" -> "Turn failed"
            else -> data.text("title") ?: type
        }
    val detail: String
        get() = when (type) {
            "turn.started", "message.completed" -> data.text("text").orEmpty()
            "permission.requested" -> data.text("title").orEmpty()
            "permission.resolved" -> listOfNotNull(data.text("decision"), data.text("note")).joinToString("\n")
            "turn.failed" -> listOfNotNull(data.text("message"), data.text("fix")).joinToString("\n")
            else -> data.text("output") ?: if (data.length() == 0) "" else data.toString(2)
        }

    companion object {
        fun decode(json: JSONObject) = HostEvent(
            json.getLong("seq"), json.getString("type"), json.getJSONObject("data"),
        )
    }
}

internal data class Approval(
    val id: String, val sessionId: String, val title: String, val tool: String, val input: String,
    val cwd: String?, private val decisions: Set<String>,
) {
    fun offers(decision: String): Boolean = decision in supportedDecisions && decision in decisions

    companion object {
        private val supportedDecisions = setOf("allow", "deny")

        fun decode(json: JSONObject) = Approval(
            json.getString("id"), json.getString("session_id"), json.getString("title"),
            json.getString("tool"), if (json.isNull("input")) "" else json.get("input").toString(),
            json.text("cwd"),
            if (!json.has("decisions")) supportedDecisions else json.optJSONArray("decisions")?.let { choices ->
                List(choices.length()) { choices.opt(it) as? String }.filterNotNull().toSet()
            }.orEmpty(),
        )
    }
}

internal data class ChangedFile(val path: String, val change: String)
internal data class Changes(val summary: String, val patch: String, val files: List<ChangedFile>) {
    companion object {
        fun decode(json: JSONObject) = Changes(
            json.getString("summary"), json.getString("patch"),
            json.items("files") { ChangedFile(it.getString("path"), it.getString("change")) },
        )
    }
}
