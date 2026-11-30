package onl.cortex.android

internal const val EVENT_PAGE_SIZE = 100
private const val MAX_EVENT_TEXT = 8_192

internal data class EventRow(val sequence: Long, val label: String, val detail: String) {
    constructor(event: HostEvent) : this(event.sequence, event.label.preview(), event.detail.preview())
}

internal data class EventPage(val rows: List<EventRow>, val mayHaveMore: Boolean) {
    fun endingAt(sequence: Long): EventPage {
        val older = rows.takeWhile { it.sequence <= sequence }
        val last = older.lastOrNull()?.sequence
        return EventPage(older, mayHaveMore && older.size == rows.size && last != null && last < sequence)
    }
}

internal data class EventTimeline(val after: Long, val recent: List<EventRow> = emptyList()) {
    fun append(page: EventPage): EventTimeline {
        val last = page.rows.lastOrNull() ?: return this
        return EventTimeline(last.sequence, (recent + page.rows).takeLast(EVENT_PAGE_SIZE))
    }

    companion object {
        fun startingAt(sequence: Long) = EventTimeline(sequence.coerceAtLeast(EVENT_PAGE_SIZE.toLong()) - EVENT_PAGE_SIZE)
    }
}

private fun String.preview(): String =
    if (length <= MAX_EVENT_TEXT) this else take(MAX_EVENT_TEXT) + "\n[Preview shortened]"
