import SwiftUI

// ---- pairing --------------------------------------------------------------------------------------

struct PairView: View {
    @Environment(AppModel.self) private var model
    private let onPaired: () -> Void
    @State private var link = ""
    @State private var working = false
    @State private var problem: ApiFailure?
    @FocusState private var focused: Bool

    init(onPaired: @escaping () -> Void = {}) {
        self.onPaired = onPaired
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.md) {
                Text("Connect to your host").font(.title2.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                Text("Cortex runs coding agents on your own computer. This app is the remote.")
                    .font(.callout).foregroundStyle(Theme.Palette.inkMuted)
                Card {
                    Text("On the computer").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                    CodeBlock(text: "node packages/host/src/cli.js pair")
                    Text("When cortex-host is on PATH, the command is cortex-host pair. For an invitation with read scope, scan the QR with the Camera app or paste the phone link below.").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                }
                VStack(alignment: .leading, spacing: Theme.Space.xxs) {
                    Text("Host link").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                    TextField("Host link", text: $link, prompt: Text(verbatim: "cortex://pair?url=…&code=…").foregroundStyle(Theme.Palette.inkMuted), axis: .vertical)
                        .font(.callout.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .focused($focused)
                        .padding(Theme.Space.sm)
                        .frame(minHeight: Theme.HitTarget.touch)
                        .background(Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.borderStrong, lineWidth: 1))
                }
                if let problem {
                    Card(edge: Theme.Palette.danger) {
                        Text(problem.message).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                        if let fix = problem.fix { Text(fix).font(.footnote).foregroundStyle(Theme.Palette.inkMuted) }
                    }
                }
                Button(working ? "Connecting…" : "Connect") { connect() }
                    .buttonStyle(HouseButton(look: .primary))
                    .disabled(working || link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Paste from clipboard") {
                    if let text = UIPasteboard.general.string { link = text }
                }
                .buttonStyle(HouseButton())
                Text("A pairing code can be used once. A successful pairing saves the device token in this phone’s Keychain.")
                    .font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
            }
            .padding(Theme.Space.md)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.Palette.bg)
        .onAppear { problem = model.failure }
    }

    private func connect() {
        working = true; problem = nil
        Task {
            do { try await model.pair(link: link); model.failure = nil; onPaired() }
            catch let error as ApiFailure { problem = error }
            catch { problem = ApiFailure.unreachable(error) }
            working = false
        }
    }
}

// ---- home -----------------------------------------------------------------------------------------

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @State private var addingHost = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Theme.Space.xs) {
                if !model.permissions.isEmpty {
                    SectionLabel(text: "Needs you")
                    ForEach(model.permissions) { ApprovalCard(permission: $0, showContext: true) }
                }
                if !model.working.isEmpty {
                    SectionLabel(text: "Working")
                    ForEach(model.working) { SessionRow(session: $0) }
                }
                if !model.resting.isEmpty {
                    SectionLabel(text: "Sessions")
                    ForEach(model.resting) { SessionRow(session: $0) }
                }
                if model.openSessions.isEmpty {
                    VStack(spacing: Theme.Space.sm) {
                        Text("No sessions yet").font(.title3.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                        Text("Start an agent in a folder on your computer. It keeps working when you put the phone away.")
                            .font(.callout).foregroundStyle(Theme.Palette.inkMuted).multilineTextAlignment(.center)
                        Button("Start a session") { model.path = [.newSession] }.buttonStyle(HouseButton(look: .primary))
                    }
                    .padding(.vertical, Theme.Space.xxl)
                    .frame(maxWidth: .infinity)
                }
            }
            .padding(.horizontal, Theme.Space.md)
            .padding(.bottom, Theme.Space.lg)
        }
        .background(Theme.Palette.bg)
        .refreshable { await model.refresh(); await model.checkHosts() }
        .task(id: model.pairings) { await model.checkHosts() }
        .sheet(isPresented: $addingHost) { PairView(onPaired: { addingHost = false }) }
        .navigationTitle("Cortex")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text("Cortex").font(.headline)
                    Text(model.online ? "\(model.info?.machine ?? "your host") · \(model.info?.agentsReady.count ?? 0) agents detected" : "Reconnecting to the host…")
                        .font(.caption).foregroundStyle(Theme.Palette.inkMuted)
                }
                .accessibilityElement(children: .combine)
            }
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    Button("Terminal") { model.path.append(.terminal(nil)) }
                    Button("Plans") { model.path.append(.plans) }
                    ForEach(model.pairings, id: \.id) { host in
                        Button { model.select(host) } label: {
                            let status = model.hostStatuses[host.id] ?? "Checking…"
                            Label("\(host.label) · \(status)", systemImage: host.id == model.pairing?.id ? "checkmark" : "desktopcomputer")
                        }
                        .disabled(host.id == model.pairing?.id)
                    }
                    Button("Add host") { addingHost = true }
                    Button("Disconnect from this host", role: .destructive) { model.unpair() }
                } label: {
                    Image(systemName: "ellipsis.circle").frame(minWidth: Theme.HitTarget.touch, minHeight: Theme.HitTarget.touch)
                }
                .accessibilityLabel("Host options")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { model.path = [.newSession] } label: {
                    Image(systemName: "plus").frame(minWidth: Theme.HitTarget.touch, minHeight: Theme.HitTarget.touch)
                }
                .accessibilityLabel("New session")
            }
        }
    }
}

struct SessionRow: View {
    @Environment(AppModel.self) private var model
    let session: Session

    var body: some View {
        Button { model.path = [.session(session.id)] } label: {
            HStack(alignment: .top, spacing: Theme.Space.sm) {
                StateDot(mark: session.mark).padding(.top, 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text([session.title ?? "Session", session.peer].compactMap { $0 }.joined(separator: " · ")).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink).lineLimit(1)
                    Text(session.summaryLine).font(.footnote).foregroundStyle(Theme.Palette.inkMuted).lineLimit(1)
                    if let last = session.lastMessage, !last.isEmpty {
                        Text(last).font(.footnote).foregroundStyle(Theme.Palette.inkMuted).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, Theme.Space.xs)
            .frame(maxWidth: .infinity, minHeight: Theme.HitTarget.touch, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(session.title ?? "Session"). \(session.stateWord). \(session.agentLabel) in \(session.folder).")
    }
}

// ---- one session ----------------------------------------------------------------------------------

struct SessionView: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var timeline = TimelineModel()
    @State private var draft = ""
    @State private var sending = false
    @State private var confirmClose = false
    @State private var confirmDiscard = false
    @State private var confirmRestore = false
    @State private var restoreConfirmation = CheckpointRestoreConfirmation()
    @State private var restoring = false
    @State private var proposingMemory = false
    @State private var memoryProposal: MemoryProposal?
    @FocusState private var composing: Bool

    private var session: Session? { model.session(id) }
    private let bottom = "bottom"

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.sm) {
                    ForEach(timeline.items) { item in
                        if case .turnActions(let turn, let canReview) = item.entry {
                            turnActions(turn, canReview: canReview)
                        } else {
                            TimelineRow(item: item)
                        }
                    }
                    if let live = timeline.live {
                        Text(live + " ▍").font(.callout).foregroundStyle(Theme.Palette.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityLabel(live)
                    } else if timeline.busy {
                        HStack(spacing: Theme.Space.xs) {
                            StateDot(mark: session?.state == "waiting" ? .waiting : .running)
                            Text(session?.state == "waiting"
                                 ? session?.peer.map { "Waiting for your answer on \($0)" } ?? "Waiting for your answer"
                                 : "Working").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                        }
                    }
                    if let session, model.info?.scopes?.contains("control") == true, session.peer == nil,
                       !session.isBusy, !timeline.busy, session.lastTurn != nil || session.state == "closed" {
                        memoryActions
                    }
                    Color.clear.frame(height: 1).id(bottom)
                }
                .padding(Theme.Space.md)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: timeline.items.count) { _, _ in withAnimation(Theme.Motion.standard(duration: Theme.Motion.fast)) { proxy.scrollTo(bottom, anchor: .bottom) } }
            .onChange(of: timeline.live) { _, _ in proxy.scrollTo(bottom, anchor: .bottom) }
        }
        .background(Theme.Palette.bg)
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(session?.title ?? "Session").font(.headline).lineLimit(1)
                    if let session {
                        Text("\(session.agentLabel) · \(session.modeWord)").font(.caption).foregroundStyle(Theme.Palette.inkMuted).lineLimit(1)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Changes") { model.path.append(.changes(id)) }.frame(minHeight: Theme.HitTarget.touch)
                    .accessibilityHint("Shows what is different in the folder since its last commit")
            }
            ToolbarItem(placement: .topBarTrailing) {
                if let session, session.peer == nil {
                    Button("Terminal") { model.path.append(.terminal(id)) }.frame(minHeight: Theme.HitTarget.touch)
                }
                Button("Close") { confirmClose = true }.frame(minHeight: Theme.HitTarget.touch)
            }
        }
        .confirmationDialog("Close this session? Cortex requests that the agent stop.", isPresented: $confirmClose, titleVisibility: .visible) {
            if let session, session.worktree != nil, session.worktreeRemoved != true {
                Button("Close and keep worktree") { close() }
                Button("Close and remove worktree", role: .destructive) { close(remove: true) }
            } else {
                Button("Close session", role: .destructive) { close() }
            }
            Button("Keep it open", role: .cancel) {}
        }
        .confirmationDialog("Discard local files and changes in this worktree?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard and remove worktree", role: .destructive) { close(remove: true, force: true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This can also remove ignored files and populated submodule folders.")
        }
        .confirmationDialog("Restore files to before this turn?", isPresented: $confirmRestore, titleVisibility: .visible, presenting: restoreConfirmation.pending) { _ in
            Button("Restore files", role: .destructive) {
                if let checkpoint = restoreConfirmation.accept() { restore(checkpoint) }
            }
            Button("Cancel", role: .cancel) { restoreConfirmation.cancel() }
        } message: { checkpoint in
            Text("This can overwrite files changed since turn \(checkpoint.turn) started and delete files added since then. Cortex will first save a checkpoint of the current folder, with the same ignore rules as its turn checkpoints; if it cannot, nothing is restored.")
        }
        .task(id: id) {
            timeline.setBusy(session?.isBusy ?? false)
            if let client = model.client { await timeline.follow(client, session: id) }
        }
    }

    private var memoryActions: some View {
        Card {
            Button("Propose to memory") { proposeMemory() }
                .buttonStyle(HouseButton(look: .plain)).disabled(proposingMemory)
            if let proposal = memoryProposal {
                if let summary = proposal.summary {
                    Text(verbatim: summary).font(.footnote)
                }
                ForEach(Array(proposal.candidates.enumerated()), id: \.offset) { _, candidate in
                    Text(verbatim: candidate).font(.footnote)
                }
                Text("Review them with `cortex-os review`.").font(.footnote)
            }
        }
    }

    private func proposeMemory() {
        proposingMemory = true
        Task {
            if let proposal: MemoryProposal = await model.attempt({
                try await $0.send("POST", "/v1/sessions/\(id)/memory")
            }) {
                memoryProposal = proposal
            }
            proposingMemory = false
        }
    }

    private func close(remove: Bool = false, force: Bool = false) {
        Task {
            if await model.close(id, remove: remove, force: force) {
                model.path = []
            } else if remove && !force, let code = model.failure?.code,
                      code == "worktree_dirty" || code == "worktree_has_submodules" {
                model.failure = nil
                confirmDiscard = true
            }
        }
    }

    private func turnActions(_ turn: Int, canReview: Bool) -> some View {
        let checkpoint = TurnCheckpoint(session: id, turn: turn)
        return VStack(alignment: .leading, spacing: Theme.Space.xs) {
            Button("Changes between checkpoints") { model.path.append(checkpoint.reviewRoute) }
                .buttonStyle(HouseButton(look: .plain)).disabled(!canReview)
            Button("Restore to before this turn") {
                restoreConfirmation.request(checkpoint)
                confirmRestore = true
            }
            .buttonStyle(HouseButton(look: .danger)).disabled(timeline.busy || restoring)
        }
    }

    private func restore(_ checkpoint: TurnCheckpoint) {
        restoring = true
        Task {
            let _: JSONValue? = await model.attempt {
                try await $0.send("POST", checkpoint.restorePath, body: checkpoint.restoreBody)
            }
            restoring = false
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: Theme.Space.xs) {
            TextField("Message the agent", text: $draft, axis: .vertical)
                .lineLimit(1...6)
                .font(.callout)
                .focused($composing)
                .padding(.horizontal, Theme.Space.sm)
                .padding(.vertical, Theme.Space.xs)
                .frame(minHeight: Theme.HitTarget.touch)
                .background(Theme.Palette.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(Theme.Palette.borderStrong, lineWidth: 1))
            if timeline.busy {
                Button("Stop") { Task { await model.interrupt(id) } }
                    .buttonStyle(HouseButton(look: .danger)).fixedSize()
            } else {
                Button("Send") { send() }
                    .buttonStyle(HouseButton(look: .primary)).fixedSize()
                    .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.vertical, Theme.Space.xs)
        .background(Theme.Palette.surface)
        .overlay(alignment: .top) { Rectangle().fill(Theme.Palette.border).frame(height: 1) }
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sending = true
        Task {
            if await model.send(text, to: id) { draft = "" }
            sending = false
        }
    }
}

struct TimelineRow: View {
    let item: TimelineItem

    var body: some View {
        switch item.entry {
        case .user(let text):
            Text(text)
                .font(.callout).foregroundStyle(Theme.Palette.ink)
                .padding(.horizontal, Theme.Space.md).padding(.vertical, Theme.Space.xs)
                .background(Theme.Palette.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: Theme.Radius.xl))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .accessibilityLabel("You: \(text)")
        case .agent(let text):
            MessageText(text: text)
        case .tool(let run):
            ToolRow(run: run)
        case .approval(let permission, let answer):
            ApprovalCard(permission: permission, answer: answer)
        case .plan(let steps):
            Card {
                Text("Plan").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    Text("\(step.status == "completed" ? "✓" : step.status == "in_progress" ? "→" : "·") \(step.content)")
                        .font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                }
            }
        case .failure(let message, let fix):
            Card(edge: Theme.Palette.danger) {
                Text(message).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                if !fix.isEmpty { Text(fix).font(.footnote).foregroundStyle(Theme.Palette.inkMuted) }
            }
        case .note(let text):
            Text(text).font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
        case .warning(let text):
            Text(text).font(.footnote).foregroundStyle(Theme.Palette.warning)
        case .turnActions:
            EmptyView()
        }
    }
}

struct ToolRow: View {
    let run: ToolRun
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xxs) {
            Button { open.toggle() } label: {
                HStack(spacing: Theme.Space.xs) {
                    Text(run.kind).font(.caption2.monospaced())
                        .padding(.horizontal, Theme.Space.xxs)
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.sm).stroke(Theme.Palette.border, lineWidth: 1))
                    Text(run.title).font(.footnote).lineLimit(open ? nil : 1).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.Palette.inkMuted)
                .frame(minHeight: Theme.HitTarget.touch)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(run.kind): \(run.title). \(run.status ?? "running")")
            .accessibilityHint(open ? "Hides the output" : "Shows the output")
            if open { CodeBlock(text: run.output ?? "Running…") }
        }
        .padding(.leading, Theme.Space.sm)
        .overlay(alignment: .leading) {
            Rectangle().fill(run.status == "failed" ? Theme.Palette.danger : run.status == "completed" ? Theme.Palette.success : Theme.Palette.border).frame(width: 2)
        }
    }
}

// ---- new session ----------------------------------------------------------------------------------

struct NewSessionView: View {
    @Environment(AppModel.self) private var model
    @State private var task = ""
    @State private var chosen: [String] = []
    private enum ProfileCatalog: Equatable { case loading, loaded, failed }
    @State private var profiles: [AgentProfile] = []
    @State private var profileCatalog = ProfileCatalog.loading
    @State private var useAgentDefaults = false
    @State private var profileChoices: [String: [String]] = [:]
    @State private var compare = false
    @State private var cwd = ""
    @State private var worktree = false
    @State private var folderIsGit = false
    @State private var modelName = ""
    @State private var mode = "ask"
    @State private var starting = false
    @FocusState private var taskFocused: Bool

    private let modes: [(id: String, label: String, help: String)] = [
        ("ask", "Ask", "The local tool loop asks about edits and commands unless you allowed that tool for this session. Cortex requests read-only access from the Codex app server. Cortex offers one-time approval for supported patches with a complete preview and verified in-folder targets, and rechecks the paths on Allow. Cortex shows supported command approvals. Trusted Codex commands can run without asking. Ask and edits ask Codex to turn web search off and to start no MCP servers. Cortex tries to stop the turn when it sees a web search or MCP tool item. It also tries to stop the turn when a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder."),
        ("edits", "Edits", "The host allows local edit requests. Cortex requests workspace-write access from the Codex app server. Cortex declines explicit patch requests and shows supported command approvals. Trusted commands can run without asking. The app server records a completed edit only when the session folder still has the device and inode saved when the session was created, every parent is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is gone or still a regular file with one link. The exec JSON fallback records reported edits after the folder and link checks. Ask and edits ask Codex to turn web search off and to start no MCP servers. Cortex tries to stop the turn when it sees a web search or MCP tool item. It also tries to stop the turn when a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder."),
        ("full", "Full", "The host skips approval prompts. Cortex keeps the Codex web search and MCP server defaults."),
    ]
    private var listed: [Agent] { model.agents.filter { $0.runs != "test" || $0.available } }
    private var picked: Agent? { chosen.first.flatMap { id in model.agents.first { $0.id == id } } }
    private var racers: [(agent: String, profile: String)] {
        chosen.flatMap { agent in
            let choices = profileChoices[agent] ?? [""]
            return (compare ? choices : Array(choices.prefix(1))).map { (agent: agent, profile: $0) }
        }
    }
    private var profilesReady: Bool {
        profileCatalog == .loaded || (profileCatalog == .failed && useAgentDefaults)
    }
    private var ready: Bool { profilesReady && !task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !cwd.isEmpty && (compare ? racers.count >= 2 : racers.count == 1) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.sm) {
                field("Task") {
                    TextField("What should the agent do?", text: $task, axis: .vertical)
                        .lineLimit(4...10).font(.callout).focused($taskFocused)
                }
                SectionLabel(text: "Agent")
                if listed.isEmpty {
                    Text("Looking for agents on your host…").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: Theme.Space.xs)], spacing: Theme.Space.xs) {
                    ForEach(listed) { agent in agentPick(agent) }
                }
                Toggle("Send the same task to several agents and compare the answers", isOn: $compare)
                    .font(.subheadline).foregroundStyle(Theme.Palette.ink)
                    .frame(minHeight: Theme.HitTarget.touch)
                    .onChange(of: compare) { _, on in
                        if !on { chosen = Array(chosen.prefix(1)) }
                        profileChoices = profileChoices.mapValues { Array($0.prefix(1)) }
                    }
                switch profileCatalog {
                case .loading:
                    ProgressView("Loading profiles…")
                case .failed:
                    Text("Profiles could not be loaded.").foregroundStyle(Theme.Palette.danger)
                    Button("Retry profiles") { Task { await loadProfiles() } }
                    Toggle("Use agent defaults without profiles", isOn: $useAgentDefaults)
                case .loaded:
                    EmptyView()
                }
                ForEach(chosen, id: \.self) { agent in
                    let names = profiles.filter { $0.agent == agent && $0.unavailable != true }
                    if !names.isEmpty { profilePickers(agent: agent, profiles: names) }
                }
                field("Folder on your computer") {
                    TextField("Folder", text: $cwd, prompt: Text(verbatim: "/path/to/project").foregroundStyle(Theme.Palette.inkMuted))
                        .font(.callout.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                if folderIsGit && !compare { Toggle("Own worktree", isOn: $worktree) }
                if model.recentFolders.count > 1 {
                    Menu("Recent folders") {
                        ForEach(model.recentFolders, id: \.self) { folder in Button(folder) { cwd = folder } }
                    }
                    .font(.footnote).frame(minHeight: Theme.HitTarget.touch)
                }
                if let picked, !compare, !picked.models.isEmpty {
                    HStack {
                        Text("Model").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                        Spacer()
                        Picker("Model", selection: $modelName) {
                            Text(picked.needsModel ? "Largest installed model" : "Agent default").tag("")
                            ForEach(picked.models, id: \.self) { Text($0).tag($0) }
                        }
                    }
                    .frame(minHeight: Theme.HitTarget.touch)
                }
                SectionLabel(text: "Approvals")
                Picker("Approvals", selection: $mode) {
                    ForEach(modes, id: \.id) { Text($0.label).tag($0.id) }
                }
                .pickerStyle(.segmented)
                Text(modes.first { $0.id == mode }?.help ?? "").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                Text("Cortex requests the selected sandbox for the Codex exec JSON fallback, which runs without Cortex approval prompts.")
                    .font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
            }
            .padding(Theme.Space.md)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.Palette.bg)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Button(starting ? "Starting…" : "Start") { start() }
                .buttonStyle(HouseButton(look: .primary))
                .disabled(!ready || starting)
                .padding(.horizontal, Theme.Space.md).padding(.vertical, Theme.Space.xs)
                .background(Theme.Palette.bg)
        }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: cwd) {
            worktree = false
            folderIsGit = false
            guard !cwd.isEmpty, let client = model.client else { return }
            let folder = cwd
            let result: FolderInspection? = try? await client.send("GET", "/v1/folders/inspect", query: ["cwd": folder])
            if !Task.isCancelled && cwd == folder { folderIsGit = result?.git ?? false }
        }
        .task {
            if cwd.isEmpty { cwd = model.recentFolders.first ?? "" }
            if model.agents.isEmpty { await model.loadAgents() }
            taskFocused = true
            await loadProfiles()
        }
    }

    private func loadProfiles() async {
        profileCatalog = .loading
        profiles = []
        profileChoices = [:]
        useAgentDefaults = false
        guard let client = model.client else {
            profileCatalog = .failed
            return
        }
        do {
            let list: ProfileList = try await client.send("GET", "/v1/profiles")
            guard !Task.isCancelled else { return }
            profiles = list.profiles
            profileCatalog = .loaded
        } catch {
            guard !Task.isCancelled else { return }
            profileCatalog = .failed
        }
    }

    private func field<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.xxs) {
            Text(label).font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
            content()
                .padding(Theme.Space.sm)
                .frame(minHeight: Theme.HitTarget.touch)
                .background(Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.borderStrong, lineWidth: 1))
        }
    }

    private func agentPick(_ agent: Agent) -> some View {
        let on = chosen.contains(agent.id)
        return Button {
            if compare { if on { chosen.removeAll { $0 == agent.id } } else { chosen.append(agent.id) } }
            else { chosen = [agent.id]; modelName = "" }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.label).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink).multilineTextAlignment(.leading)
                Text(agent.note).font(.caption).foregroundStyle(Theme.Palette.inkMuted).multilineTextAlignment(.leading)
            }
            .padding(Theme.Space.sm)
            .frame(maxWidth: .infinity, minHeight: 64, alignment: .topLeading)
            .background(on ? Theme.Palette.accent.opacity(0.1) : Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(on ? Theme.Palette.accent : Theme.Palette.border, lineWidth: on ? 2 : 1))
            .opacity(agent.available ? 1 : 0.5)
        }
        .buttonStyle(.plain)
        .disabled(!agent.available)
        .accessibilityLabel("\(agent.label). \(agent.note)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    @ViewBuilder
    private func profilePickers(agent: String, profiles: [AgentProfile]) -> some View {
        let label = model.agents.first { $0.id == agent }?.label ?? agent
        let choices = profileChoices[agent] ?? [""]
        ForEach(0..<(compare ? choices.count : 1), id: \.self) { index in
            let title = compare ? "Profile for \(label) racer \(index + 1)" : "Profile"
            Picker(title, selection: Binding(
                get: { (profileChoices[agent] ?? [""]).dropFirst(index).first ?? "" },
                set: { profile in
                    var current = profileChoices[agent] ?? [""]
                    if current.indices.contains(index) {
                        current[index] = profile
                        profileChoices[agent] = current
                    }
                }
            )) {
                Text("Agent default").tag("")
                ForEach(profiles) { Text($0.name).tag($0.name) }
            }
            if compare && index > 0 {
                Button("Remove \(label) racer \(index + 1)") { profileChoices[agent]?.remove(at: index) }
            }
        }
        if compare {
            Button("Add another \(label) racer") { profileChoices[agent, default: [""]].append("") }
        }
    }

    private func start() {
        guard ready && !starting else { return }
        starting = true
        Task {
            await model.create(racers: racers, cwd: cwd, prompt: task.trimmingCharacters(in: .whitespacesAndNewlines), mode: mode, model: modelName, worktree: worktree && folderIsGit && !compare)
            starting = false
        }
    }
}

// ---- a race ---------------------------------------------------------------------------------------

struct RaceView: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var race: Race?
    @State private var built: BuiltMerge?
    @State private var busy = false

    private struct BuiltMerge: Decodable {
        let branch: String
        let patch: String
        let conflicts: [String]
        let sha: String?
    }

    private var approval: Permission? {
        model.permissions.first { $0.kind == "merge" && $0.sessionId == id }
    }
    private var canMerge: Bool {
        race?.done == true && race?.worktrees?.isEmpty == false && race?.merge?.appliedSha == nil
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Theme.Space.sm) {
                if let prompt = race?.prompt {
                    Text(prompt).font(.callout).foregroundStyle(Theme.Palette.inkMuted)
                }
                if let approval { ApprovalCard(permission: approval) }
                if let sha = race?.merge?.appliedSha {
                    Text("Applied at \(sha.prefix(12)).").font(.callout)
                }
                ForEach(race?.sessions ?? []) { session in
                    Card {
                        HStack(spacing: Theme.Space.xs) {
                            StateDot(mark: session.mark)
                            let labels = [session.agentLabel, session.model, session.profile].compactMap { $0 }
                            Text(labels.joined(separator: " · ")).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
                        }
                        Text("\(session.stateWord) · \(session.usage?.total ?? 0) tokens").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                        if let last = session.lastMessage { MessageText(text: last) }
                        else if let message = session.lastError?.message { Text(message).font(.footnote).foregroundStyle(Theme.Palette.danger) }
                        else { Text("No answer yet.").font(.footnote).foregroundStyle(Theme.Palette.inkMuted) }
                        if canMerge {
                            Button("Merge this racer") { Task { await merge(session.id) } }
                                .buttonStyle(HouseButton(look: .primary))
                                .disabled(busy || approval != nil)
                        }
                        Button("Open") { model.path.append(.session(session.id)) }.buttonStyle(HouseButton())
                    }
                }
                if let built, race?.merge?.appliedSha == nil {
                    if built.conflicts.isEmpty, let sha = built.sha {
                        Text(built.branch).font(.subheadline.monospaced())
                        PatchView(lines: PatchLine.parse(built.patch))
                        Button("Apply") { Task { await apply(sha) } }
                            .buttonStyle(HouseButton(look: .primary))
                            .disabled(busy || approval != nil)
                    } else {
                        Text("Conflicting paths").font(.subheadline)
                        Text(built.conflicts.joined(separator: "\n")).font(.footnote.monospaced())
                    }
                }
            }
            .padding(Theme.Space.md)
        }
        .background(Theme.Palette.bg)
        .navigationTitle("Race")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: approval?.id) { _, current in
            if current == nil {
                Task {
                    guard let client = model.client else { return }
                    if let latest = try? await client.send("GET", "/v1/races/\(id)", as: Race.self) { race = latest }
                }
            }
        }
        .task(id: id) {
            while !Task.isCancelled {
                await load()
                if race?.done == true { return }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }

    private func load() async {
        if let latest: Race = await model.attempt({ try await $0.send("GET", "/v1/races/\(id)") }) { race = latest }
    }

    private func merge(_ racer: String) async {
        busy = true
        built = nil
        defer { busy = false }
        built = await model.attempt {
            try await $0.send("POST", "/v1/races/\(id)/merge",
                              body: ["pick": [["racer": racer]], "message": "Merge race winner"])
        }
    }

    private func apply(_ sha: String) async {
        busy = true
        defer { busy = false }
        let _: JSONValue? = await model.attempt {
            try await $0.send("POST", "/v1/races/\(id)/apply", body: ["sha": sha])
        }
        await model.refresh()
    }
}

struct PlansView: View {
    @Environment(AppModel.self) private var model
    @State private var plans: [SavedPlan]?

    var body: some View {
        List {
            if let plans {
                if plans.isEmpty {
                    Text("No plans yet").foregroundStyle(Theme.Palette.inkMuted)
                }
                ForEach(plans) { plan in
                    NavigationLink(plan.title, value: Route.plan(plan.id))
                }
            } else if model.failure == nil {
                ProgressView()
            }
        }
        .navigationTitle("Plans")
        .task { await load() }
        .refreshable { await load() }
    }

    @MainActor private func load() async {
        if let latest: PlanList = await model.attempt({ try await $0.send("GET", "/v1/plans") }) {
            plans = latest.plans
        }
    }
}

struct PlanView: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var plan: SavedPlan?

    var body: some View {
        List {
            if let plan {
                ForEach(plan.steps) { step in
                    if let session = step.sessionId {
                        NavigationLink(value: Route.session(session)) { row(step) }
                    } else {
                        row(step)
                    }
                }
            } else if model.failure == nil {
                ProgressView()
            }
        }
        .navigationTitle(plan?.title ?? "Plan")
        .task(id: id) {
            while !Task.isCancelled {
                if let latest: SavedPlan = await model.attempt({ try await $0.send("GET", "/v1/plans/\(id)") }) {
                    plan = latest
                    if latest.status == "done" || latest.status == "cancelled" { return }
                } else if let code = model.failure?.code, ["unknown_plan", "scope_missing", "unauthorized"].contains(code) {
                    return
                }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }

    private func row(_ step: SavedPlan.Step) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.xxs) {
            Text(step.title)
            Text(step.state.label).font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
        }
    }
}

/// The review step after an agent worked: each changed file, then the patch.
struct ChangesView: View {
    @Environment(AppModel.self) private var model
    let id: String
    let turn: Int?
    @State private var changes: Changes?
    @State private var loading = true

    init(id: String, turn: Int? = nil) {
        self.id = id
        self.turn = turn
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.sm) {
                if let changes {
                    Text(changes.summary).font(.callout).foregroundStyle(Theme.Palette.inkMuted)
                    if changes.git && turn == nil {
                        GitActions(id: id, files: changes.files, refresh: load)
                    } else {
                        ForEach(changes.files) { file in ChangeFileLabel(file: file) }
                    }
                    if !changes.patch.isEmpty { PatchView(lines: PatchLine.parse(changes.patch)) }
                    if changes.truncated {
                        Text("The patch is incomplete. Check the listed files in the project folder.").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                    }
                } else if loading {
                    Text("Reading the folder…").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                } else {
                    Text("The host did not answer. Pull down to try again.").font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                }
            }
            .padding(Theme.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Theme.Palette.bg)
        .refreshable { await load() }
        .navigationTitle(turn.map { "Turn \($0) checkpoints" } ?? "Changes")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func load() async {
        loading = true
        let checkpoint = turn.map { TurnCheckpoint(session: id, turn: $0) }
        let answer: Changes? = await model.attempt {
            try await $0.send("GET", checkpoint?.reviewPath ?? "/v1/sessions/\(id)/changes", query: checkpoint?.reviewQuery ?? [:])
        }
        if let answer { changes = answer }
        loading = false
    }
}

private struct ChangeFileLabel: View {
    let file: Changes.File

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
            Text(file.path).font(.footnote.monospaced()).foregroundStyle(Theme.Palette.ink).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 0)
            Text(file.countWord).font(.footnote).monospacedDigit().foregroundStyle(Theme.Palette.inkMuted).fixedSize()
        }
        .accessibilityElement(children: .combine)
    }
}

private struct GitActions: View {
    @Environment(AppModel.self) private var model
    let id: String
    let files: [Changes.File]
    let refresh: () async -> Void
    @State private var selected: Set<String> = []
    @State private var message = ""
    @State private var title = ""
    @State private var description = ""
    @State private var draft = true
    @State private var working = false
    @State private var response: String?
    @State private var url: URL?
    @State private var problem: ApiFailure?
    @State private var status: GitStatus?
    @State private var uncertain: String?

    private enum Action: String { case commit = "commits", push, pull = "pulls" }
    private struct GitStatus: Decodable {
        let branch: String?
        let upstream: String?
        let ahead: Int?
        let behind: Int?
        let staged: [String]
        let unstaged: [String]
    }
    private struct Answer: Decodable {
        let sha: String
        let branch: String?
        let remote: String?
        let url: URL?
        let message: String?
        let fix: String?
    }

    private var available: [String] {
        guard let status else { return files.map(\.path) }
        return Array(Set(status.staged + status.unstaged)).sorted()
    }
    private var paths: [String] { available.filter { selected.contains($0) } }
    private func state(_ path: String) -> String {
        guard let status else { return files.first(where: { $0.path == path })?.change ?? "changed" }
        if status.staged.contains(path) {
            return status.unstaged.contains(path) ? "staged version; worktree also changed" : "staged"
        }
        return "worktree"
    }

    var body: some View {
        Card {
            Group {
                Text("Commit").font(.headline)
                ForEach(available, id: \.self) { path in
                    Toggle(isOn: Binding(get: { selected.contains(path) }, set: { checked in
                        if checked { selected.insert(path) } else { selected.remove(path) }
                    })) {
                        HStack {
                            Text(path).font(.footnote.monospaced()).lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 0)
                            Text(state(path)).font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
                        }
                    }
                }
                TextField("Commit message", text: $message, axis: .vertical).textFieldStyle(.roundedBorder)
                Button("Commit") { run(.commit, ["message": message, "paths": paths]) }
                    .buttonStyle(HouseButton(look: .primary))
                    .disabled(paths.isEmpty || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Push") { run(.push, [:]) }.buttonStyle(HouseButton())
            }
            Divider()
            Group {
                Text("Pull request").font(.headline)
                TextField("Title", text: $title).textFieldStyle(.roundedBorder)
                TextField("Description", text: $description, axis: .vertical).textFieldStyle(.roundedBorder)
                Toggle("Draft", isOn: $draft)
                Button("Open pull request") { run(.pull, ["title": title, "body": description, "draft": draft]) }
                    .buttonStyle(HouseButton())
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let uncertain { Text(uncertain).font(.footnote).foregroundStyle(Theme.Palette.danger) }
            if working { ProgressView() }
            if let response { Text(response).font(.callout) }
            if let url { Link(url.absoluteString, destination: url).font(.callout) }
            if let problem {
                Text(problem.message).foregroundStyle(Theme.Palette.danger)
                if let fix = problem.fix { Text(fix).font(.footnote) }
            }
        }
        .disabled(working)
        .task { await loadStatus() }
    }

    private struct EventPage: Decodable {
        struct Item: Decodable {
            let type: String
            let message: String?
            let fix: String?
            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                type = try container.decode(String.self, forKey: .type)
                let data = try? container.decode([String: String].self, forKey: .data)
                message = data?["message"]
                fix = data?["fix"]
            }
            enum CodingKeys: String, CodingKey { case type, data }
        }
        let events: [Item]
        let outcomes: [Item]?
    }

    private func loadStatus() async {
        status = await model.attempt { try await $0.send("GET", "/v1/sessions/\(id)/git") }
        guard let client = model.client else { return }
        guard let page = try? await client.send("GET", "/v1/sessions/\(id)/events", as: EventPage.self) else { return }
        if let latest = page.outcomes?.last ?? page.events.last(where: { $0.type == "git.outcome_unknown" }) {
            uncertain = [latest.message, latest.fix].compactMap { $0 }.joined(separator: " ")
        }
    }

    private func run(_ action: Action, _ body: [String: Any]) {
        guard !working, let client = model.client else { return }
        working = true
        response = nil
        url = nil
        problem = nil
        Task {
            defer { working = false }
            do {
                let answer: Answer = try await client.send("POST", "/v1/sessions/\(id)/git/\(action.rawValue)", body: body)
                switch action {
                case .commit:
                    selected.removeAll()
                    message = ""
                    response = ["Committed \(answer.sha.prefix(12)).", answer.message, answer.fix]
                        .compactMap { $0 }.joined(separator: " ")
                    await refresh()
                    await loadStatus()
                case .push:
                    response = ["Host reports a push of \(answer.branch ?? "branch") to \(answer.remote ?? "remote").", answer.message, answer.fix]
                        .compactMap { $0 }.joined(separator: " ")
                case .pull:
                    url = answer.url
                }
            } catch let error as ApiFailure { problem = error }
            catch { problem = ApiFailure.unreachable(error) }
        }
    }
}

struct PatchView: View {
    let lines: [PatchLine]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(lines) { line in
                Text(line.text)
                    .font(.footnote.monospaced().weight(line.kind == .file ? .semibold : .regular))
                    .foregroundStyle(ink(line.kind))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, line.kind == .file && line.id > 0 ? Theme.Space.xs : 0)
                    .background(wash(line.kind))
            }
        }
        .textSelection(.enabled)
        .padding(Theme.Space.sm)
        .background(Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.border, lineWidth: 1))
    }

    private func ink(_ kind: PatchLine.Kind) -> Color {
        switch kind {
        case .added: return Theme.Palette.success
        case .removed: return Theme.Palette.danger
        case .hunk: return Theme.Palette.inkMuted
        case .file, .context: return Theme.Palette.ink
        }
    }
    private func wash(_ kind: PatchLine.Kind) -> Color {
        switch kind {
        case .added: return Theme.Palette.success.opacity(0.1)
        case .removed: return Theme.Palette.danger.opacity(0.1)
        default: return .clear
        }
    }
}
