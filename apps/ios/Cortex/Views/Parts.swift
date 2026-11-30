import SwiftUI

typealias Theme = HouseTheme

/// The three button looks, each at least 44 points tall.
struct HouseButton: ButtonStyle {
    enum Look { case primary, plain, danger }
    var look: Look = .plain
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(look == .primary ? .semibold : .regular))
            .padding(.horizontal, Theme.Space.md)
            .frame(maxWidth: .infinity, minHeight: Theme.HitTarget.touch)
            .foregroundStyle(look == .primary ? Theme.Palette.accentInk : look == .danger ? Theme.Palette.danger : Theme.Palette.ink)
            .background(look == .primary ? Theme.Palette.accent : Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(look == .primary ? Theme.Palette.accent : look == .danger ? Theme.Palette.danger : Theme.Palette.borderStrong, lineWidth: 1))
            .opacity(enabled ? 1 : 0.5)
            .scaleEffect(configuration.isPressed ? Theme.Motion.pressScale : 1)
            .animation(Theme.Motion.standard(duration: Theme.Motion.fast), value: configuration.isPressed)
    }
}

struct Card<Content: View>: View {
    var edge: Color = Theme.Palette.border
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) { content }
            .padding(Theme.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.Palette.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(edge, lineWidth: 1))
    }
}

struct StateDot: View {
    let mark: Session.Mark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .opacity(mark == .running && dim ? 0.35 : 1)
            .onAppear {
                guard mark == .running, !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityHidden(true)
    }

    private var color: Color {
        switch mark {
        case .running: return Theme.Palette.accent
        case .waiting: return Theme.Palette.warning
        case .failed: return Theme.Palette.danger
        case .ok: return Theme.Palette.success
        case .none: return Theme.Palette.borderStrong
        }
    }
}

struct SectionLabel: View {
    let text: String
    var body: some View {
        Text(text.uppercased())
            .font(.caption)
            .kerning(0.5)
            .foregroundStyle(Theme.Palette.inkMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, Theme.Space.md)
            .accessibilityAddTraits(.isHeader)
    }
}

struct CodeBlock: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.footnote.monospaced())
            .foregroundStyle(Theme.Palette.ink)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Theme.Space.sm)
            .background(Theme.Palette.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.border, lineWidth: 1))
    }
}

/// What the agent is asking to do, shown the way a person checks it: a command as a command, an edit as a diff.
struct ApprovalBody: View {
    let permission: Permission

    private struct DiffLine: Identifiable { let id: Int; let sign: String; let text: String }

    private var command: String? {
        guard permission.kind == "execute", let input = permission.input else { return nil }
        return (input["command"] ?? input["cmd"])?.commandLine
    }
    private var path: String? {
        guard permission.kind == "edit", let input = permission.input else { return nil }
        let previewPath = input["diff"]?.string == nil ? nil : input["path"]?.string
        guard let full = previewPath ?? input["file_path"]?.string ?? input["path"]?.string ?? input["notebook_path"]?.string else { return nil }
        // Shown the way a person in that folder would name it.
        if let cwd = permission.cwd, full.hasPrefix(cwd + "/") { return String(full.dropFirst(cwd.count + 1)) }
        return full
    }
    /// The title usually names the file already; saying it twice is noise.
    private var titleNamesPath: Bool { path.map { permission.title.hasSuffix($0) } ?? false }
    private var incomplete: Bool {
        if case .bool(true)? = permission.input?["acp_input_incomplete"] { return true }
        return false
    }
    private var locations: [String] {
        (permission.input?["acp_locations"]?.array ?? []).map { $0.string ?? $0.pretty }
    }
    private var extraContext: JSONValue? {
        guard let input = permission.input, case .object(let fields) = input else { return nil }
        let shown = Set([
            "path", "file_path", "notebook_path", "diff", "old_string", "new_string", "content", "edits",
            "reported_paths", "acp_diff_paths", "acp_locations", "acp_input_incomplete",
        ])
        let context = fields.filter { !shown.contains($0.key) }
        return context.isEmpty ? nil : .object(context)
    }
    private var diff: [DiffLine] {
        guard let input = permission.input else { return [] }
        if let patch = input["diff"]?.string {
            return patch.components(separatedBy: "\n").enumerated().map { index, line in
                if line.hasPrefix("-") || line.hasPrefix("+") {
                    return DiffLine(id: index, sign: String(line.prefix(1)), text: String(line.dropFirst()))
                }
                return DiffLine(id: index, sign: " ", text: line)
            }
        }
        var out: [(String, String)] = []
        func add(_ value: JSONValue?, _ sign: String, max: Int = 14) {
            guard let text = value?.string else { return }
            let lines = text.components(separatedBy: "\n")
            out += lines.prefix(max).map { (sign, $0) }
            if lines.count > max { out.append((" ", "… \(lines.count - max) more lines")) }
        }
        add(input["old_string"], "-")
        add(input["new_string"], "+")
        add(input["content"], "+")
        for edit in input["edits"]?.array ?? [] { add(edit["old_string"], "-", max: 6); add(edit["new_string"], "+", max: 6) }
        return out.enumerated().map { DiffLine(id: $0.offset, sign: $0.element.0, text: $0.element.1) }
    }

    var body: some View {
        if permission.kind == "merge", let input = permission.input,
           let patch = input["patch"]?.string {
            Text("\(input["checkout"]?.string ?? permission.cwd ?? "") · \(input["target"]?.string ?? "") at \(input["target_sha"]?.string ?? "")")
                .font(.footnote.monospaced()).foregroundStyle(Theme.Palette.inkMuted)
            PatchView(lines: PatchLine.parse(patch))
        } else if let command {
            CodeBlock(text: permission.input?["kind"]?.string == "writeStdin" ? command : "$ \(command)")
            if permission.decisions != nil, let input = permission.input, case .object(let fields) = input {
                let context = fields.filter { $0.key != "command" && $0.key != "cmd" }
                CodeBlock(text: JSONValue.object(context).pretty)
            }
        } else if let path {
            let reported = permission.input?["reported_paths"]?.array?.compactMap(\.string) ?? []
            if incomplete {
                Text("Preview context is incomplete. Cancel unless the visible details are sufficient to review this action.")
                    .font(.footnote.weight(.semibold)).foregroundStyle(Theme.Palette.danger)
            }
            if !titleNamesPath || !reported.isEmpty {
                Text(path).font(.footnote.monospaced()).foregroundStyle(Theme.Palette.ink)
            }
            if !reported.isEmpty {
                Text("Agent-reported targets: " + reported.joined(separator: ", "))
                    .font(.footnote.monospaced()).foregroundStyle(Theme.Palette.ink)
            }
            if !locations.isEmpty {
                Text("Agent-reported locations: " + locations.joined(separator: ", "))
                    .font(.footnote.monospaced()).foregroundStyle(Theme.Palette.ink)
            }
            if let extraContext { CodeBlock(text: extraContext.pretty) }
            if !diff.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(diff) { line in
                        Text("\(line.sign) \(line.text)")
                            .font(.footnote.monospaced())
                            .foregroundStyle(line.sign == "-" ? Theme.Palette.danger : line.sign == "+" ? Theme.Palette.success : Theme.Palette.inkMuted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background((line.sign == "-" ? Theme.Palette.danger : line.sign == "+" ? Theme.Palette.success : Color.clear).opacity(0.1))
                    }
                }
                .padding(Theme.Space.sm)
                .background(Theme.Palette.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.border, lineWidth: 1))
            }
        } else if let input = permission.input, input != .null, input.pretty != "{}" {
            CodeBlock(text: input.pretty)
        }
    }
}

struct ApprovalCard: View {
    @Environment(AppModel.self) private var model
    let permission: Permission
    var showContext = false
    var answer: String?
    @State private var sending = false

    var body: some View {
        Card(edge: answer == nil ? Theme.Palette.warning : Theme.Palette.border) {
            Text(permission.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.Palette.ink)
            if showContext && permission.kind != "merge" {
                Text("\(permission.agent ?? "An agent") in \(permission.folder) wants to \(permission.ask).")
                    .font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
            }
            if permission.agent == "codex", permission.tool == "apply_patch", let cwd = permission.cwd {
                Text(cwd).font(.footnote.monospaced()).foregroundStyle(Theme.Palette.inkMuted)
            }
            ApprovalBody(permission: permission)
            if let answer {
                Text(answer).font(.footnote).foregroundStyle(Theme.Palette.inkMuted)
            } else {
                HStack(spacing: Theme.Space.xs) {
                    if permission.offers("allow") {
                        Button("Allow") { decide("allow") }.buttonStyle(HouseButton(look: .primary))
                    }
                    if permission.offers("deny") {
                        Button("Deny") { decide("deny") }.buttonStyle(HouseButton(look: .danger))
                    }
                }
                if permission.kind != "merge" && permission.offers("allow_session") {
                    let persistent = permission.decisionScopes?["allow_session"] == "persistent"
                    Button(persistent ? "Allow persistently" : "Allow for this session") { decide("allow_session") }.buttonStyle(HouseButton())
                        .accessibilityHint(permission.decisions == nil
                            ? "Stops asking about this tool until the session ends"
                            : (persistent ? "Asks the agent to remember this approval without a session limit from Cortex"
                                : "Asks the agent to remember this approval for its session"))
                }
            }
        }
        .disabled(sending)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Approval: \(permission.title)")
    }

    private func decide(_ decision: String) {
        sending = true
        Task { await model.decide(permission, decision); sending = false }
    }
}

/// Markdown, lightly: fenced code as a block, the rest with inline styles. Anything else is shown as written.
struct MessageText: View {
    let text: String

    private struct Part: Identifiable { let id: Int; let code: Bool; let text: String }
    private var parts: [Part] {
        text.components(separatedBy: "```").enumerated().compactMap { index, raw in
            let code = index % 2 == 1
            var body = raw
            if code, let newline = body.firstIndex(of: "\n"), !body[..<newline].contains(" ") { body = String(body[body.index(after: newline)...]) }
            body = body.trimmingCharacters(in: .newlines)
            return body.isEmpty ? nil : Part(id: index, code: code, text: body)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            ForEach(parts) { part in
                if part.code {
                    CodeBlock(text: part.text)
                } else {
                    Text(styled(part.text))
                        .font(.callout)
                        .foregroundStyle(Theme.Palette.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func styled(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }
}
