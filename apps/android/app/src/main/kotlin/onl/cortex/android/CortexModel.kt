package onl.cortex.android

import android.app.Application
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import java.util.concurrent.Executors

internal class CortexModel(application: Application) : AndroidViewModel(application) {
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
    var events by mutableStateOf(emptyList<HostEvent>())
        private set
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
            .onFailure { actionProblem = "The saved pairing could not be read. Pair again." }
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
        val parsed = PairingInvite.parse(link)
        invite = parsed
        actionProblem = if (parsed == null) "Open or paste a current Cortex pairing link." else null
    }

    fun dismissInvite() {
        if (!busy) invite = null
    }

    fun pair() {
        val current = invite ?: return
        act({
            HostClient.claim(current).also(store::save)
        }) {
            credential = it
            invite = null
            pairingForm = false
            sessions = null
            openSession(null)
        }
    }

    fun disconnect() = act({ store.clear() }) {
        credential = null
        sessions = null
        openSession(null)
    }

    fun openSession(selected: Session?) {
        view++
        session = selected
        events = emptyList()
        approvals = emptyList()
        showingChanges = false
        changes = null
        actionProblem = null
        readProblem = null
        schedule(0)
    }

    fun decide(approval: Approval, allow: Boolean) {
        val current = credential ?: return
        if ("approve" !in current.scopes || approval !in approvals) return
        act({ HostClient(current).decide(approval.id, allow) }) {
            approvals = approvals.filterNot { it.id == approval.id }
        }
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
        val events: List<HostEvent> = emptyList(),
        val approvals: List<Approval> = emptyList(),
    )

    private fun refresh() {
        val current = credential ?: return
        if (!foreground || reading || busy || showingChanges) return
        reading = true
        val selected = session
        val requestedView = view
        val after = events.lastOrNull()?.sequence ?: 0L
        submit({
            val host = HostClient(current)
            if (selected == null) Snapshot(sessions = host.sessions())
            else Snapshot(events = host.events(selected.id, after, PAGE_SIZE), approvals = host.approvals(selected.id))
        }) { result ->
            reading = false
            if (requestedView != view) {
                schedule(0)
                return@submit
            }
            var delay = REFRESH_MS
            result.onSuccess { snapshot ->
                snapshot.sessions?.let { sessions = it }
                if (selected != null) {
                    events = events + snapshot.events
                    // An action queued behind this read may have changed the answer by the time it returns.
                    if (!busy) approvals = snapshot.approvals
                }
                if (snapshot.events.size == PAGE_SIZE) delay = 0
                readProblem = null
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
        const val PAGE_SIZE = 100
        const val REFRESH_MS = 2500L
    }
}
