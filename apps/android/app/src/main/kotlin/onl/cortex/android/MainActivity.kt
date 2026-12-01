package onl.cortex.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

class MainActivity : ComponentActivity() {
    private val model by viewModels<CortexModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) receive(intent)
        setContent {
            val colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()
            MaterialTheme(colorScheme = colors) {
                Surface(modifier = Modifier.fillMaxSize()) { CortexScreen(model) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        receive(intent)
    }

    override fun onStart() {
        super.onStart()
        model.setForeground(true)
    }

    override fun onStop() {
        model.setForeground(false)
        super.onStop()
    }

    private fun receive(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) {
            intent.dataString?.let(model::offerInvite)
        }
    }
}

@Composable
private fun CortexScreen(model: CortexModel) {
    val session = model.session
    val credential = model.credential
    val pairing = credential == null || model.pairingForm
    BackHandler(enabled = model.busy || (credential != null && (pairing || session != null))) {
        if (!model.busy) {
            when {
                pairing -> model.showPairingForm(false)
                model.showingChanges -> model.closeChanges()
                model.showingHistory -> model.closeHistory()
                else -> model.openSession(null)
            }
        }
    }

    Column(
        modifier = Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when {
            pairing -> Header("Pair with Cortex", if (credential != null) ({ model.showPairingForm(false) }) else null)
            model.showingChanges -> Header("Changes", model::closeChanges, model.busy)
            session != null -> Header(session.title, { model.openSession(null) }, model.busy)
            else -> Header("Sessions")
        }
        if (model.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (model.invite == null) model.actionProblem?.let { Problem(it) }
        if (!pairing && !model.showingChanges) model.readProblem?.let { Problem(it) }

        when {
            pairing -> PairingForm(model)
            model.showingChanges -> ChangesView(model)
            session != null -> SessionView(model)
            credential != null -> SessionsView(model, credential)
        }
    }

    model.invite?.let { invite ->
        AlertDialog(
            onDismissRequest = { model.dismissInvite(invite) },
            title = { Text("Pair this device?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(invite.origin.toASCIIString())
                    PairingInvite.cleartextWarning(invite.origin)?.let { warning -> Text(warning) }
                    model.actionProblem?.let { Problem(it) }
                }
            },
            confirmButton = {
                TextButton(onClick = { model.pair(invite) }, enabled = !model.busy) {
                    Text("Pair")
                }
            },
            dismissButton = {
                TextButton(onClick = { model.dismissInvite(invite) }, enabled = !model.busy) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun Header(title: String, back: (() -> Unit)? = null, busy: Boolean = false) {
    if (back != null) TextButton(onClick = back, enabled = !busy) { Text("Back") }
    Text(title, style = MaterialTheme.typography.headlineSmall)
}

@Composable
private fun Problem(message: String) {
    Text(message, color = MaterialTheme.colorScheme.error)
}

@Composable
private fun PairingForm(model: CortexModel) {
    var link by remember { mutableStateOf("") }
    Text("Open the host’s pairing QR with a scanner that opens Cortex links, or paste the phone link below.")
    OutlinedTextField(
        value = link,
        onValueChange = { link = it.take(2048) },
        label = { Text("Pairing link") },
        enabled = !model.busy,
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
    )
    Button(onClick = { model.offerInvite(link); link = "" }, enabled = !model.busy && link.isNotBlank()) {
        Text("Review pairing")
    }
}

@Composable
private fun SessionsView(model: CortexModel, credential: Credential) {
    Text(credential.origin.toASCIIString(), style = MaterialTheme.typography.bodySmall)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = { model.showPairingForm(true) }, enabled = !model.busy) { Text("Pair another host") }
        TextButton(onClick = model::disconnect, enabled = !model.busy) { Text("Disconnect") }
    }
    val sessions = model.sessions
    if (sessions == null) {
        if (model.readProblem == null) Text("Loading sessions…")
        return
    }
    if (sessions.isEmpty()) Text("No sessions on this host.")
    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items(sessions, key = Session::id) { session ->
            Card(
                onClick = { model.openSession(session) },
                enabled = !model.busy,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp)) {
                    Text(session.title, style = MaterialTheme.typography.titleMedium)
                    Text("${session.agent} · ${session.state}", style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

@Composable
private fun SessionView(model: CortexModel) {
    val canApprove = model.credential?.scopes?.contains("approve") == true
    TextButton(onClick = model::openChanges, enabled = !model.busy) { Text("View changes") }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        items(model.approvals, key = Approval::id) { approval ->
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(approval.title, style = MaterialTheme.typography.titleMedium)
                    Text(approval.tool, style = MaterialTheme.typography.bodySmall)
                    if (approval.cwd != null) {
                        Text("Working directory", style = MaterialTheme.typography.bodySmall)
                        Text(approval.cwd, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                    }
                    if (approval.input.isNotEmpty()) {
                        Text(approval.input, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                    }
                    if (!canApprove) {
                        Text("This device needs the approve scope to answer.")
                    } else if (!approval.offers("allow") && !approval.offers("deny")) {
                        Text("No supported decision is available on Android.")
                    } else {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (approval.offers("allow")) {
                                Button(onClick = { model.decide(approval, "allow") }, enabled = !model.busy) { Text("Allow") }
                            }
                            if (approval.offers("deny")) {
                                TextButton(onClick = { model.decide(approval, "deny") }, enabled = !model.busy) { Text("Deny") }
                            }
                        }
                    }
                }
            }
        }
        item {
            Text(if (model.showingHistory) "Older events" else "Events", style = MaterialTheme.typography.titleMedium)
            if (model.showingHistory) {
                TextButton(onClick = model::closeHistory, enabled = !model.busy) { Text("Recent events") }
            } else if (model.hasOlderEvents) {
                TextButton(onClick = model::openHistory, enabled = !model.busy) { Text("Browse from first event") }
            }
        }
        if (model.events.isEmpty() && model.readProblem == null) item {
            Text(if (model.showingHistory) "No older events on this page." else "Waiting for events…")
        }
        items(model.events, key = EventRow::sequence) { event ->
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(event.label, style = MaterialTheme.typography.titleSmall)
                val detail = event.detail
                if (detail.isNotEmpty()) Text(detail)
                HorizontalDivider()
            }
        }
        if (model.hasMoreHistory) item {
            TextButton(onClick = model::openHistory, enabled = !model.busy) { Text("Next page") }
        }
    }
}

@Composable
private fun ChangesView(model: CortexModel) {
    val changes = model.changes
    if (changes == null) {
        if (!model.busy) TextButton(onClick = model::openChanges) { Text("Retry") }
        return
    }
    val lines = remember(changes.patch) { if (changes.patch.isBlank()) emptyList() else changes.patch.lines() }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        item { Text(changes.summary) }
        items(changes.files, key = ChangedFile::path) { file -> Text("${file.change} · ${file.path}") }
        items(lines) { line ->
            Text(
                line.ifEmpty { " " },
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}
