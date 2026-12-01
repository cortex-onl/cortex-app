import SwiftUI
import Observation

enum Route: Hashable {
    case session(String)
    case newSession
    case terminal(String?)
    case race(String)
    case plans
    case plan(String)
    case changes(String)
    case turnChanges(String, Int)

    /// Links another app, a notification or an agent can hand to a person:
    /// cortex://session/<id>   cortex://session/<id>/changes   cortex://race/<id>   cortex://new
    init?(link: URL) {
        guard link.scheme?.lowercased() == "cortex", let host = link.host else { return nil }
        let parts = link.pathComponents.dropFirst()
        let id = parts.first
        switch host {
        case "session": guard let id else { return nil }; self = parts.dropFirst().first == "changes" ? .changes(id) : .session(id)
        case "race": guard let id else { return nil }; self = .race(id)
        case "new": self = .newSession
        default: return nil
        }
    }

    /// The screens to show for this destination, so Back from a review lands on its session.
    var stack: [Route] {
        if case .changes(let id) = self { return [.session(id), self] }
        return [self]
    }
}

struct TurnCheckpoint: Equatable {
    let session: String
    let turn: Int

    var reviewRoute: Route { .turnChanges(session, turn) }
    var reviewPath: String { "/v1/sessions/\(session)/changes" }
    var reviewQuery: [String: String] { ["turn": String(turn)] }
    var restorePath: String { "/v1/sessions/\(session)/restore" }
    var restoreBody: [String: Any] { ["turn": turn, "at": "start"] }
}

struct CheckpointRestoreConfirmation {
    private(set) var pending: TurnCheckpoint?

    mutating func request(_ checkpoint: TurnCheckpoint) { pending = checkpoint }
    mutating func cancel() { pending = nil }

    mutating func accept() -> TurnCheckpoint? {
        defer { pending = nil }
        return pending
    }
}

/// Everything the screens show about one host: who is paired, what is running, what is waiting.
@MainActor
@Observable
final class AppModel {
    var pairing: Pairing?
    var pairings: [Pairing] = []
    var hostStatuses: [String: String] = [:]
    var info: HostInfo?
    var agents: [Agent] = []
    var sessions: [Session] = []
    var permissions: [Permission] = []
    var online = false
    var failure: ApiFailure?
    var path: [Route] = []

    private var started = false
    private var connection = UUID()
    private var feed: Task<Void, Never>?
    private var pendingRefresh: Task<Void, Never>?

    var client: HostClient? { pairing.map { HostClient(base: $0.url, token: $0.token) } }
    var openSessions: [Session] { sessions.filter { $0.state != "closed" } }
    var working: [Session] { openSessions.filter { $0.isBusy } }
    var resting: [Session] { openSessions.filter { !$0.isBusy } }
    var recentFolders: [String] {
        var seen = Set<String>()
        return sessions.filter { $0.peer == nil }.map { $0.sourceCwd ?? $0.worktree?.repo ?? $0.cwd }
            .filter { seen.insert($0).inserted }.prefix(12).map { $0 }
    }

    func start() {
        guard !started else { return }
        started = true
        pairings = PairingStore.loadAll()
        pairing = PairingStore.active(in: pairings)
        #if DEBUG
        // For screenshots and UI checks in the simulator, where a link shows a confirm sheet:
        //   simctl launch <device> onl.cortex.app -cortexPair "<host link>" -cortexOpen "cortex://session/<id>"
        if let link = UserDefaults.standard.string(forKey: "cortexPair"), let debugPairing = Pairing.parse(link) { pairing = debugPairing }
        if let open = UserDefaults.standard.string(forKey: "cortexOpen"), let url = URL(string: open), let route = Route(link: url) { path = route.stack }
        #endif
        connect()
    }

    func pair(link: String) async throws {
        if let invite = PairingInvite(link) {
            let candidate = try await HostClient.claim(invite)
            try acceptPairing(candidate, info: nil)
            return
        }
        guard var candidate = Pairing.parse(link) else {
            throw ApiFailure(code: "bad_link", message: "That is not a host link.",
                             fix: "Paste the phone link from Devices or scan its QR code again.", field: nil)
        }
        let probe = HostClient(base: candidate.url, token: candidate.token)
        let info: HostInfo = try await probe.send("GET", "/v1")
        candidate.name = info.machine
        try acceptPairing(candidate, info: info)
    }

    func acceptPairing(_ candidate: Pairing, info: HostInfo?, save: (Pairing) throws -> Void = PairingStore.save) throws {
        try Task.checkCancellation()
        try save(candidate)
        pairings = PairingStore.loadAll()
        select(candidate)
        if let info { self.info = info }
    }

    func select(_ candidate: Pairing?) {
        connection = UUID()
        feed?.cancel(); feed = nil
        pendingRefresh?.cancel(); pendingRefresh = nil
        PairingStore.activate(candidate)
        pairing = candidate; info = nil; agents = []; sessions = []; permissions = []; online = false; path = []
        connect()
    }

    func unpair() {
        if let pairing { PairingStore.remove(pairing) }
        pairings = PairingStore.loadAll()
        select(pairings.first)
    }

    func checkHosts() async {
        let saved = pairings
        await withTaskGroup(of: (String, String).self) { group in
            for host in saved {
                group.addTask {
                    let client = HostClient(base: host.url, token: host.token)
                    do {
                        let info: HostInfo = try await client.send("GET", "/v1", timeout: 3)
                        let status = info.counts.map { "Reachable · \($0.pendingPermissions) local pending approvals" } ?? "Approvals unavailable"
                        return (host.id, status)
                    } catch let error as ApiFailure where error.code != "host_unreachable" {
                        return (host.id, "Approvals unavailable")
                    } catch {
                        return (host.id, "Unreachable")
                    }
                }
            }
            for await (id, status) in group {
                if !Task.isCancelled && pairings == saved { hostStatuses[id] = status }
            }
        }
    }

    /// One long-lived stream of everything that happens on the host. Reconnects by itself.
    func connect() {
        feed?.cancel()
        guard let current = pairing, let client else { return }
        feed = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                do {
                    for try await item in client.events(path: "/v1/events", after: 0) {
                        guard let self, self.pairing == current, !Task.isCancelled else { return }
                        self.online = true
                        delay = 1
                        switch item {
                        case .ready:
                            await self.refresh()
                            await self.loadAgents()
                        case .event(let event):
                            if event.type == "permission.requested" { Haptics.attention() }
                            self.refreshSoon()
                        }
                    }
                } catch is CancellationError { return }
                catch let error as ApiFailure where error.code == "http_403" {
                    guard let self, self.pairing == current, !Task.isCancelled else { return }
                    self.online = false
                    self.failure = ApiFailure(code: "scope_missing", message: "The host refused the event feed.",
                                              fix: "Ask the host to pair this phone with read enabled.", field: nil)
                    return
                } catch { /* reconnect below */ }
                guard let self, !Task.isCancelled else { return }
                self.online = false
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 15)
            }
        }
    }

    func refreshSoon() {
        pendingRefresh?.cancel()
        pendingRefresh = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 150_000_000)
            guard !Task.isCancelled else { return }
            await self?.refresh()
        }
    }

    func refresh() async {
        guard let current = pairing, let client else { return }
        let source = connection
        do {
            async let info: HostInfo = client.send("GET", "/v1")
            async let list: SessionList = client.send("GET", "/v1/sessions")
            async let perms: PermissionList = client.send("GET", "/v1/permissions")
            let (i, l, p) = try await (info, list, perms)
            guard source == connection, self.pairing == current, !Task.isCancelled else { return }
            self.info = i; self.sessions = l.sessions; self.permissions = p.permissions
            self.online = true
        } catch let error as ApiFailure {
            if source == connection && self.pairing == current && !Task.isCancelled && error.code == "unauthorized" { failure = error; unpair() }
        } catch {}
    }

    func loadAgents() async {
        guard let current = pairing, let client else { return }
        let source = connection
        if let list: AgentList = try? await client.send("GET", "/v1/agents"), source == connection && self.pairing == current && !Task.isCancelled { agents = list.agents }
    }

    func session(_ id: String) -> Session? { sessions.first { $0.id == id } }

    /// Runs one call and turns a refusal into the banner every screen shows.
    @discardableResult
    func attempt<T>(_ work: (HostClient) async throws -> T) async -> T? {
        guard let client else { return nil }
        let source = connection
        do {
            let value = try await work(client)
            guard source == connection, !Task.isCancelled else { return nil }
            failure = nil
            return value
        } catch let error as ApiFailure {
            if source == connection && !Task.isCancelled { failure = error }
        } catch is CancellationError {} catch {
            if source == connection && !Task.isCancelled { failure = ApiFailure.unreachable(error) }
        }
        return nil
    }

    func decide(_ permission: Permission, _ decision: String) async {
        await attempt { client in
            let safe = permission.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            let _: JSONValue = try await client.send("POST", "/v1/permissions/\(safe)", body: ["decision": decision])
        }
        await refresh()
    }

    func send(_ text: String, to id: String) async -> Bool {
        let done: JSONValue? = await attempt { try await $0.send("POST", "/v1/sessions/\(id)/turns", body: ["text": text]) }
        return done != nil
    }

    func interrupt(_ id: String) async {
        await attempt { client in let _: JSONValue = try await client.send("POST", "/v1/sessions/\(id)/interrupt") }
    }

    func close(_ id: String, remove: Bool, force: Bool) async -> Bool {
        let source = connection
        var query: [String: String] = [:]
        if remove { query["worktree"] = "remove" }
        if force { query["force"] = "true" }
        let result: JSONValue? = await attempt {
            try await $0.send("DELETE", "/v1/sessions/\(id)", query: query)
        }
        await refresh()
        return source == connection && result != nil
    }

    func create(racers: [(agent: String, profile: String)], cwd: String, prompt: String, mode: String, model: String?, worktree: Bool) async {
        let source = connection
        if racers.count > 1 {
            let agents = racers.map { racer -> Any in
                if racer.profile.isEmpty { return racer.agent }
                return ["agent": racer.agent, "profile": racer.profile]
            }
            let race: Race? = await attempt { try await $0.send("POST", "/v1/races", body: ["prompt": prompt, "cwd": cwd, "agents": agents, "mode": mode]) }
            await refresh()
            if let race, source == connection { path = [.race(race.id)] }
        } else if let racer = racers.first {
            var body: [String: Any] = ["agent": racer.agent, "cwd": cwd, "prompt": prompt, "mode": mode]
            body["worktree"] = worktree
            if let model, !model.isEmpty { body["model"] = model }
            if !racer.profile.isEmpty { body["profile"] = racer.profile }
            let made: Session? = await attempt { try await $0.send("POST", "/v1/sessions", body: body) }
            await refresh()
            if let made, source == connection { path = [.session(made.id)] }
        }
    }
}

enum Haptics {
    @MainActor static func attention() {
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        #endif
    }
}

// ---- one session's timeline ---------------------------------------------------------------------

struct ToolRun: Equatable {
    let id: String
    let kind: String
    let title: String
    var status: String?
    var output: String?
}

struct PlanStep: Equatable { let content: String; let status: String }

enum TimelineEntry: Equatable {
    case user(String)
    case agent(String)
    case tool(ToolRun)
    case approval(Permission, answer: String?)
    case plan([PlanStep])
    case failure(message: String, fix: String)
    case note(String)
    case warning(String)
    case turnActions(Int, canReview: Bool)
}

struct TimelineItem: Identifiable, Equatable {
    let id: String
    var entry: TimelineEntry
}

/// Turns the host's event log into what a person reads. The same rules as the browser client.
@MainActor
@Observable
final class TimelineModel {
    private(set) var items: [TimelineItem] = []
    private(set) var live: String?
    private(set) var busy = false
    private(set) var after = 0
    private(set) var afterOutcome = 0
    private var outcomeIDs: Set<String> = []
    private var checkpoints: [Int: Set<String>] = [:]

    func apply(_ event: HostEvent) {
        if let cursor = event.outcomeSeq {
            afterOutcome = max(afterOutcome, cursor)
        } else if event.ephemeral != true {
            if event.seq <= after { return }
            after = event.seq
        }
        let data = event.data ?? .null
        let key = "\(event.seq)-\(event.type)"
        switch event.type {
        case "turn.started":
            items.append(.init(id: key, entry: .user(data["text"]?.string ?? "")))
            busy = true
        case "message.delta":
            let text = data["text"]?.string ?? ""
            if case .bool(true)? = data["snapshot"] { live = text } else { live = (live ?? "") + text }
        case "message.completed":
            live = nil
            items.append(.init(id: key, entry: .agent(data["text"]?.string ?? "")))
        case "tool.started":
            live = nil
            let run = ToolRun(id: data["id"]?.string ?? key, kind: data["kind"]?.string ?? "tool", title: data["title"]?.string ?? "Tool", status: nil, output: nil)
            items.append(.init(id: "tool-\(run.id)-\(event.seq)", entry: .tool(run)))
        case "tool.completed":
            let id = data["id"]?.string
            if let index = items.lastIndex(where: { if case .tool(let run) = $0.entry { return run.id == id }; return false }), case .tool(var run) = items[index].entry {
                run.status = data["status"]?.string
                run.output = data["output"]?.string
                items[index].entry = .tool(run)
            }
        case "permission.requested":
            live = nil
            if let permission = data.decoded(as: Permission.self) { items.append(.init(id: "perm-\(permission.id)", entry: .approval(permission, answer: nil))) }
        case "permission.resolved":
            let id = data["id"]?.string
            if let index = items.lastIndex(where: { if case .approval(let p, _) = $0.entry { return p.id == id }; return false }), case .approval(let permission, _) = items[index].entry {
                let answer: String
                switch data["decision"]?.string {
                case "deny":
                    answer = data["requested_decision"]?.string == nil
                        ? "Denied."
                        : "Declined by Cortex. " + (data["note"]?.string ?? "")
                case "cancelled": answer = "Cancelled. \(data["note"]?.string ?? "")"
                case "allow_session":
                    answer = permission.decisionScopes?["allow_session"] == "persistent"
                        ? "Persistent approval sent to the agent." : "Allowed for this session."
                default: answer = "Allowed."
                }
                items[index].entry = .approval(permission, answer: answer)
            }
        case "permission.auto":
            let cancelled = data["decision"]?.string == "cancelled"
            let text = "\(cancelled ? "Cancelled" : "Allowed") without asking: \(data["title"]?.string ?? "") (\(data["rule"]?.string ?? "rule"))."
            items.append(.init(id: key, entry: cancelled ? .warning(text) : .note(text)))
        case "permission.skipped":
            items.append(.init(id: key, entry: .warning("Not asked: \(data["title"]?.string ?? ""). \(data["note"]?.string ?? "")")))
        case "plan.updated":
            let steps = (data["entries"]?.array ?? []).map { PlanStep(content: $0["content"]?.string ?? "", status: $0["status"]?.string ?? "pending") }
            items.append(.init(id: key, entry: .plan(steps)))
        case "checkpoint.created":
            if let turn = data["turn"]?.int, turn > 0, let at = data["at"]?.string {
                checkpoints[turn, default: []].insert(at)
            }
        case "checkpoint.purged":
            checkpoints.removeAll()
            items.removeAll {
                if case .turnActions = $0.entry { return true }
                return false
            }
        case "checkpoint.restore_interrupted":
            let reference = data["saved_as"]?.int
            let message = reference.map { "A restore was interrupted. Recover using checkpoint \($0) on the host." }
                ?? "A restore was interrupted. Check the restore journal on the host."
            items.append(.init(id: key, entry: .note(message)))
        case "checkpoint.restored":
            if let turn = data["turn"]?.int, let at = data["at"]?.string, let saved = data["saved_as"]?.int {
                items.append(.init(id: key, entry: .note("Restored checkpoint \(turn) (\(at)). Undo checkpoint number \(saved).")))
            }
        case "turn.completed":
            live = nil; busy = false
            addTurnActions(data["turn"]?.int, key: key)
        case "turn.failed":
            live = nil; busy = false
            items.append(.init(id: key, entry: .failure(message: data["message"]?.string ?? "The turn failed.", fix: data["fix"]?.string ?? "")))
            addTurnActions(data["turn"]?.int, key: "\(key)-actions")
        case "git.outcome_unknown":
            let warning = [data["message"]?.string, data["fix"]?.string].compactMap { $0 }.joined(separator: " ")
            let action = data["action"]?.string
            if let action, !outcomeIDs.insert(action).inserted { return }
            items.append(.init(id: action ?? key, entry: .warning(warning.isEmpty ? "The Git action outcome is unknown." : warning)))
        case "session.closed":
            busy = false
            items.append(.init(id: key, entry: .note("This session is closed. Its log stays on the host.")))
        default:
            break
        }
    }

    private func addTurnActions(_ turn: Int?, key: String) {
        guard let turn, let points = checkpoints.removeValue(forKey: turn), points.contains("start") else { return }
        items.append(.init(id: key, entry: .turnActions(turn, canReview: points.contains("end"))))
    }

    func setBusy(_ value: Bool) { busy = value }

    /// Follows the session until the view goes away. Picks up from the last event it has seen.
    func follow(_ client: HostClient, session id: String) async {
        var delay: UInt64 = 1
        while !Task.isCancelled {
            do {
                for try await item in client.events(path: "/v1/sessions/\(id)/events", after: after, afterOutcome: afterOutcome) {
                    delay = 1
                    if case .event(let event) = item { apply(event) }
                }
            } catch is CancellationError { return } catch { /* reconnect below */ }
            if Task.isCancelled { return }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 15)
        }
    }
}
