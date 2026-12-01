import SwiftUI

@MainActor
struct TerminalView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scene
    let sessionID: String?

    private struct Terminal: Decodable, Identifiable {
        let id: String
        let cwd: String
        let pid: Int
        let sessionID: String?
        let state: String?
        let error: ApiFailure?
        var interactive: Bool { state == nil || state == "open" }
        enum CodingKeys: String, CodingKey { case id, cwd, pid, state, error; case sessionID = "session_id" }
    }
    private struct TerminalList: Decodable { let terminals: [Terminal] }

    @State private var terminals: [Terminal] = []
    @State private var selected: Terminal?
    @State private var connection = UUID()
    @State private var cwd = ""
    @State private var input = ""
    @State private var output = ""
    @State private var status = "Choose or open a terminal."
    @State private var busy = false
    @State private var applicationCursor = false

    private let keys = [
        ("Esc", "Escape", "\u{1b}"), ("Tab", "Tab", "\t"), ("Ctrl-C", "Control-C", "\u{03}"),
        ("←", "Left arrow", "ArrowLeft"), ("↑", "Up arrow", "ArrowUp"),
        ("↓", "Down arrow", "ArrowDown"), ("→", "Right arrow", "ArrowRight")
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: HouseTheme.Space.xs) {
            if sessionID == nil {
                TextField("Folder on the host", text: $cwd)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
            }
            HStack {
                Button("Open") { Task { await open() } }
                    .disabled(busy || (sessionID == nil && cwd.isEmpty))
                Menu("Terminals") {
                    ForEach(terminals) { terminal in
                        Button("\(terminal.cwd) (PID \(terminal.pid))") { select(terminal) }
                    }
                    Button("Refresh list") { Task { await reload() } }
                }
                Spacer()
                Button("Close", role: .destructive) { Task { await close() } }
                    .disabled(busy || selected == nil)
            }
            .buttonStyle(HouseButton(look: .plain))

            Text(status).font(.footnote).foregroundStyle(HouseTheme.Palette.inkMuted)
            ScrollViewReader { proxy in
                ScrollView([.horizontal, .vertical]) {
                    VStack(alignment: .leading) {
                        Text(verbatim: output).font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                        Color.clear.frame(height: 1).id("terminal-bottom")
                    }
                    .padding(HouseTheme.Space.xs)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .background(HouseTheme.Palette.surface)
                .onChange(of: output) { _, _ in proxy.scrollTo("terminal-bottom", anchor: .bottomLeading) }
            }

            HStack {
                TextField("Terminal input", text: $input)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { write(input + "\r", clearInput: true) }
                Button("Send") { write(input + "\r", clearInput: true) }.buttonStyle(HouseButton(look: .primary))
            }
            .disabled(selected?.interactive != true || busy)
            ScrollView(.horizontal) {
                HStack(spacing: HouseTheme.Space.xxs) {
                    ForEach(keys.indices, id: \.self) { index in
                        let (title, label, data) = keys[index]
                        Button(title) { write(keyData(data)) }
                            .buttonStyle(HouseButton(look: .plain))
                            .accessibilityLabel(label)
                    }
                }
            }
            .disabled(selected?.interactive != true || busy)
        }
        .padding(HouseTheme.Space.sm)
        .background(HouseTheme.Palette.bg)
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .task { await reload() }
        .task(id: scene == .active ? connection : nil) {
            if scene == .active, let terminal = selected, terminal.interactive { await follow(terminal) }
        }
    }

    private func select(_ terminal: Terminal?) {
        selected = terminal
        connection = UUID()
        output = ""
        applicationCursor = false
        if let terminal {
            if terminal.interactive { status = "Connecting…" }
            else if let error = terminal.error { status = [error.message, error.fix].compactMap { $0 }.joined(separator: " ") }
            else { status = "The terminal is closing." }
        } else { status = "Choose or open a terminal." }
    }

    private func reload() async {
        let list: TerminalList? = await model.attempt { try await $0.send("GET", "/v1/terminals") }
        guard let list, !Task.isCancelled else { return }
        terminals = list.terminals.filter { sessionID == nil || $0.sessionID == sessionID }
        if let current = terminals.first(where: { $0.id == selected?.id }) {
            if current.state != selected?.state || current.error != selected?.error { select(current) }
        } else { select(terminals.first) }
    }

    private func open() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let fields = sessionID.map { ["session_id": $0] } ?? ["cwd": cwd]
        let terminal: Terminal? = await model.attempt { try await $0.send("POST", "/v1/terminals", body: fields) }
        if let terminal { terminals.append(terminal); select(terminal) }
    }

    private func close() async {
        guard let terminal = selected, !busy else { return }
        busy = true
        defer { busy = false }
        let reply: JSONValue? = await model.attempt { try await $0.send("DELETE", "/v1/terminals/\(terminal.id)") }
        if reply != nil {
            terminals.removeAll { $0.id == terminal.id }
            if selected?.id == terminal.id { select(terminals.first) }
        } else { await reload() }
    }

    private func write(_ data: String, clearInput: Bool = false) {
        guard let terminal = selected, terminal.interactive, !busy else { return }
        busy = true
        let draft = input
        Task {
            defer { busy = false }
            let reply: JSONValue? = await model.attempt {
                try await $0.send("POST", "/v1/terminals/\(terminal.id)/input", body: ["data": data])
            }
            if clearInput, reply != nil, input == draft { input = "" }
        }
    }

    private func keyData(_ key: String) -> String {
        let suffix = ["ArrowUp": "A", "ArrowDown": "B", "ArrowRight": "C", "ArrowLeft": "D"][key]
        guard let suffix else { return key }
        return "\u{1b}\(applicationCursor ? "O" : "[")\(suffix)"
    }

    private func follow(_ terminal: Terminal) async {
        guard let client = model.client else { return }
        status = "Connecting…"
        output = ""
        var plain = PlainTerminalOutput()
        do {
            for try await item in client.terminalOutput(id: terminal.id) {
                guard !Task.isCancelled else { return }
                switch item {
                case .ready: status = "Connected."
                case .output(let data, let mode, let sequence, let applicationCursor, let utf8Prefix):
                    if let mode {
                        plain.beginReplay(mode: mode, sequence: sequence ?? "",
                                          applicationCursor: applicationCursor, utf8Prefix: utf8Prefix)
                    }
                    output += plain.strip(data)
                    self.applicationCursor = plain.applicationCursor
                    let limit = 64 * 1024
                    if output.utf8.count > limit { output = String(decoding: output.utf8.suffix(limit), as: UTF8.self) }
                }
            }
            if !Task.isCancelled { status = "Output disconnected. Select a terminal to reconnect." }
        } catch {
            if !Task.isCancelled {
                status = (error as? ApiFailure)?.message ?? "Could not connect to the terminal."
            }
        }
    }
}

// Strip CSI and string controls even when an escape spans two output events.
private struct PlainTerminalOutput {
    private enum Mode { case text, escape, intermediate, csi, csiDiscard, osc, string, oscEnd, stringEnd }
    private var mode = Mode.text
    private var sequence = ""
    private var pending = Data()
    private(set) var applicationCursor = false

    mutating func beginReplay(mode value: String, sequence: String, applicationCursor cursor: Bool?, utf8Prefix: Data?) {
        mode = [
            "text": .text, "escape": .escape, "intermediate": .intermediate, "csi": .csi,
            "csi-discard": .csiDiscard, "osc": .osc, "string": .string, "osc-escape": .oscEnd, "string-escape": .stringEnd
        ][value] ?? .text
        self.sequence = sequence
        if let utf8Prefix, utf8Prefix.count <= 3 { pending = utf8Prefix }
        else { pending = Data() }
        if let cursor { applicationCursor = cursor }
    }

    mutating func strip(_ data: Data) -> String {
        pending.append(data)
        var cut = pending.count
        var continuation = 0
        func byteFromEnd(_ offset: Int) -> UInt8 { pending[pending.endIndex - offset - 1] }
        while continuation < min(3, cut), byteFromEnd(continuation) & 0xc0 == 0x80 { continuation += 1 }
        if continuation < cut {
            let lead = byteFromEnd(continuation)
            let needed = (0xc2...0xdf).contains(lead) ? 1 : (0xe0...0xef).contains(lead) ? 2 : (0xf0...0xf4).contains(lead) ? 3 : 0
            let second = continuation > 0 ? byteFromEnd(continuation - 1) : nil
            let validSecond = second.map {
                !(lead == 0xe0 && $0 < 0xa0 || lead == 0xed && $0 > 0x9f ||
                  lead == 0xf0 && $0 < 0x90 || lead == 0xf4 && $0 > 0x8f)
            } ?? true
            if needed > continuation && validSecond { cut -= continuation + 1 }
        }
        let text = String(decoding: pending.prefix(cut), as: UTF8.self)
        pending.removeFirst(cut)
        var result = ""
        for scalar in text.unicodeScalars {
            let code = scalar.value
            switch mode {
            case .osc, .string, .oscEnd, .stringEnd:
                let osc = mode == .osc || mode == .oscEnd
                if code == 0x18 || code == 0x1a || code == 0x9c || (osc && code == 7) || ((mode == .oscEnd || mode == .stringEnd) && code == 0x5c) {
                    mode = .text
                } else if code == 0x1b { mode = osc ? .oscEnd : .stringEnd }
                else { mode = osc ? .osc : .string }
            default:
                switch code {
                case 0x1b: mode = .escape
                case 0x9b: mode = .csi; sequence = ""
                case 0x9d: mode = .osc
                case 0x90, 0x98, 0x9e, 0x9f: mode = .string
                default:
                    switch mode {
                    case .escape:
                        switch code {
                        case 0x5b: mode = .csi; sequence = ""
                        case 0x5d: mode = .osc
                        case 0x50, 0x58, 0x5e, 0x5f: mode = .string
                        case 0x20...0x2f: mode = .intermediate
                        default: mode = .text
                        }
                    case .intermediate: if !(0x20...0x2f).contains(code) { mode = .text }
                    case .csi, .csiDiscard:
                        if (0x40...0x7e).contains(code) {
                            if mode == .csi, (code == 0x68 || code == 0x6c),
                               sequence.range(of: #"^\?(?:[0-9]+;)*[0-9]+\z"#, options: .regularExpression) != nil {
                                let flags = sequence.dropFirst().split(separator: ";").map(String.init)
                                if flags.contains("1") { applicationCursor = code == 0x68 }
                            }
                            mode = .text
                        } else if code == 0x18 || code == 0x1a {
                            mode = .text
                        } else if sequence.utf16.count >= 128 {
                            mode = .csiDiscard
                        } else if mode == .csi {
                            sequence.unicodeScalars.append(scalar)
                        }
                    case .text:
                        if code == 9 || code == 10 || (code >= 0x20 && !(0x7f...0x9f).contains(code)) {
                            result.unicodeScalars.append(scalar)
                        }
                    default: break
                    }
                }
            }
        }
        return result
    }
}
