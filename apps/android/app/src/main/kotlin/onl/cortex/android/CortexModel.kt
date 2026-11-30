package onl.cortex.android

import android.app.Application
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import java.util.concurrent.Executors

internal class CortexModel(
    application: Application,
    private val savedState: SavedStateHandle,
) : AndroidViewModel(application) {
    private val handler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()
    private val store by lazy { PairingStore(application) }

    var credential by mutableStateOf<Credential?>(null)
        private set
    var actionProblem by mutableStateOf<String?>(null)
        private set
    var readProblem by mutableStateOf<String?>(null)
        private set
    var busy by mutableStateOf(false)
        private set
    var invite by mutableStateOf<PairingInvite?>(null)
        private set
    var pairingForm by mutableStateOf(false)
        private set
    var sessions by mutableStateOf<List<Session>?>(null)
        private set
    var session by mutableStateOf<Session?>(null)
        private set
    private var timeline by mutableStateOf(EventTimeline.startingAt(0))
    private var history by mutableStateOf<EventPage?>(null)
    val events get() = history?.rows ?: timeline.recent.asReversed()
    val showingHistory get() = history != null
    val hasOlderEvents get() = timeline.recent.firstOrNull()?.sequence?.let { it > 1 } ?: (timeline.after > 0)
    val hasMoreHistory get() = history?.mayHaveMore == true
    var approvals by mutableStateOf(emptyList<Approval>())
        private set
    var showingChanges by mutableStateOf(false)
        private set
    var changes by mutableStateOf<Changes?>(null)
        private set

    private var foreground = false
    private var reading = false
    private var closed = false
    private var view = 0
    private val poll = Runnable { refresh() }

    init {
        runCatching { store.load() }
            .onSuccess { credential = it }
            .onFailure {
                actionProblem = if (it is HostFailure) describe(it) else "The saved pairing could not be read. Pair again."
            }
        savedState.get<String>(PENDING_INVITE)?.let { sealed ->
            invite = runCatching { PairingInvite.parse(store.unseal(sealed)) }.getOrNull()
            if (invite == null) {
                clearInvite()
                actionProblem = "The pending pairing link could not be restored. Open or paste it again."
            }
        }
    }

    fun setForeground(value: Boolean) {
        foreground = value
        schedule(0)
    }

    fun showPairingForm(value: Boolean) {
        if (busy) return
        pairingForm = value
        actionProblem = null
    }

    fun offerInvite(link: String) {
        if (busy) return
        clearInvite()
        val parsed = PairingInvite.parse(link)
        if (parsed == null) {
            actionProblem = "Open or paste a current Cortex pairing link for an HTTPS host."
            return
        }
        runCatching { store.seal(link) }.onSuccess { sealed ->
            savedState[PENDING_INVITE] = sealed
            invite = parsed
            actionProblem = null
        }.onFailure {
            actionProblem = "The pairing link could not be saved. Open or paste it again."
        }
    }

    fun dismissInvite(displayed: PairingInvite) {
        if (!busy && invite === displayed) clearInvite()
    }

    fun pair(displayed: PairingInvite) {
        if (invite !== displayed) return
        act({
            HostClient.claim(displayed).also(store::save)
        }) {
            credential = it
            clearInvite()
            pairingForm = false
            sessions = null
            openSession(null)
        }
    }

    private fun clearInvite() {
        savedState.remove<String>(PENDING_INVITE)
        invite = null
    }

    fun disconnect() = act({ store.clear() }) {
        credential = null
        sessions = null
        openSession(null)
    }

    fun openSession(selected: Session?) {
        view++
        session = selected
        timeline = EventTimeline.startingAt(selected?.sequence ?: 0)
        history = null
        approvals = emptyList()
        showingChanges = false
        changes = null
        actionProblem = null
        readProblem = null
        schedule(0)
    }

    fun decide(approval: Approval, decision: String) {
        val current = credential ?: return
        if ("approve" !in current.scopes || approval !in approvals || !approval.offers(decision)) return
        act({ HostClient(current).decide(approval, decision) }) {
            approvals = approvals.filterNot { it.id == approval.id }
        }
    }

    fun openHistory() {
        val current = credential ?: return
        val selected = session ?: return
        val after = history?.rows?.lastOrNull()?.sequence ?: 0L
        val through = timeline.recent.firstOrNull()?.sequence?.minus(1) ?: timeline.after
        act({
            HostClient(current).events(selected.id, after).endingAt(through)
        }) { history = it }
    }

    fun closeHistory() {
        history = null
        actionProblem = null
        schedule(0)
    }

    fun openChanges() {
        if (busy) return
        val current = credential ?: return
        val selected = session ?: return
        view++
        showingChanges = true
        changes = null
        act({ HostClient(current).changes(selected.id) }) { changes = it }
    }

    fun closeChanges() {
        if (busy) return
        showingChanges = false
        changes = null
        actionProblem = null
        schedule(0)
    }

    private fun schedule(delay: Long) {
        handler.removeCallbacks(poll)
        if (foreground && credential != null && !showingChanges) handler.postDelayed(poll, delay)
    }

    private data class Snapshot(
        val sessions: List<Session>? = null,
        val events: Result<EventPage>? = null,
        val approvals: List<Approval> = emptyList(),
    )

    private fun refresh() {
        val current = credential ?: return
        if (!foreground || reading || busy || showingChanges) return
        reading = true
        val selected = session
        val requestedView = view
        val after = timeline.after
        val showRecent = !showingHistory
        submit({
            val host = HostClient(current)
            if (selected == null) Snapshot(sessions = host.sessions())
            else Snapshot(
                events = if (showRecent) runCatching { host.events(selected.id, after) } else null,
                approvals = host.approvals(selected.id),
            )
        }) { result ->
            reading = false
            if (requestedView != view) {
                schedule(0)
                return@submit
            }
            var delay = REFRESH_MS
            result.onSuccess { snapshot ->
                snapshot.sessions?.let { sessions = it }
                // An action queued behind this read may have changed the answer by the time it returns.
                if (selected != null && !busy) approvals = snapshot.approvals
                readProblem = null
                snapshot.events?.onSuccess { page ->
                    if (!showingHistory && !busy) {
                        timeline = timeline.append(page)
                        if (page.mayHaveMore) delay = 0
                    }
                }?.onFailure { readProblem = describe(it) }
            }.onFailure { readProblem = describe(it) }
            schedule(delay)
        }
    }

    private fun <T> act(work: () -> T, onSuccess: (T) -> Unit) {
        if (busy) return
        busy = true
        actionProblem = null
        submit(work) { result ->
            busy = false
            result.onSuccess(onSuccess).onFailure { actionProblem = describe(it) }
            schedule(0)
        }
    }

    private fun <T> submit(work: () -> T, finish: (Result<T>) -> Unit) {
        executor.execute {
            val result = runCatching(work)
            handler.post { if (!closed) finish(result) }
        }
    }

    private fun describe(error: Throwable): String =
        if (error is HostFailure) error.message.orEmpty() else "Cortex could not complete the request."

    override fun onCleared() {
        closed = true
        handler.removeCallbacksAndMessages(null)
        executor.shutdownNow()
    }

    private companion object {
        const val PENDING_INVITE = "pendingPairing"
        const val REFRESH_MS = 2500L
    }
}
