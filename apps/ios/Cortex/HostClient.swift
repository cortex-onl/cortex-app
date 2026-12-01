import Foundation
import Security

/// Where the host is and the token that opens it. The token lives in the keychain.
struct Pairing: Equatable {
    var url: URL
    var token: String
    var name: String? = nil

    var id: String { url.absoluteString }
    var label: String { name ?? url.host ?? id }

    /// Accepts what `node packages/host/src/cli.js url` prints (http://host:7717/#token=...), or cortex://pair?url=...&token=... When cortex-host is on PATH, that command is `cortex-host url`.
    static func parse(_ text: String) -> Pairing? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: trimmed), let scheme = comps.scheme?.lowercased() else { return nil }
        if scheme == "cortex" {
            let items = comps.queryItems ?? []
            guard let raw = items.first(where: { $0.name == "url" })?.value,
                  let origin = URLComponents(string: raw), let url = origin.url,
                  let transport = origin.scheme?.lowercased(), ["http", "https"].contains(transport),
                  origin.host != nil, origin.user == nil, origin.password == nil,
                  let token = items.first(where: { $0.name == "token" })?.value, !token.isEmpty else { return nil }
            return Pairing(url: clean(url), token: token)
        }
        guard scheme == "http" || scheme == "https", comps.host != nil, comps.user == nil, comps.password == nil else { return nil }
        let fragment = comps.fragment ?? ""
        guard let range = fragment.range(of: "token=") else { return nil }
        let token = String(fragment[range.upperBound...]).split(separator: "&").first.map(String.init) ?? ""
        var bare = comps
        bare.fragment = nil; bare.query = nil; bare.path = ""
        guard let url = bare.url, !token.isEmpty else { return nil }
        return Pairing(url: url, token: token)
    }

    static func clean(_ url: URL) -> URL {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        comps.fragment = nil; comps.query = nil; comps.path = ""
        return comps.url ?? url
    }
}

struct PairingInvite {
    let url: URL
    let code: String

    init?(_ text: String) {
        guard let link = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              link.scheme?.lowercased() == "cortex", link.host?.lowercased() == "pair",
              let items = link.queryItems,
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty,
              let raw = items.first(where: { $0.name == "url" })?.value,
              let host = URLComponents(string: raw),
              let scheme = host.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let name = host.host, !name.isEmpty, host.user == nil, host.password == nil,
              host.query == nil, host.fragment == nil, host.path.isEmpty || host.path == "/",
              let url = host.url else { return nil }
        self.url = Pairing.clean(url)
        self.code = code
    }
}

enum PairingStore {
    private static let urlKey = "cortex.host.url"
    private static let service = "onl.cortex.app.host-token"

    private static let listKey = "cortex.hosts"
    private struct Host: Codable {
        let id: String
        let name: String
    }

    private static var hosts: [Host] {
        get {
            let defaults = UserDefaults.standard
            if let data = defaults.data(forKey: listKey), let saved = try? JSONDecoder().decode([Host].self, from: data) {
                return saved
            }
            // The old URL is already the Keychain account for this credential.
            guard let id = defaults.string(forKey: urlKey), let url = URL(string: id) else { return [] }
            let migrated = [Host(id: id, name: url.host ?? id)]
            hosts = migrated
            return migrated
        }
        set { UserDefaults.standard.set(try? JSONEncoder().encode(newValue), forKey: listKey) }
    }

    static func loadAll() -> [Pairing] {
        hosts.compactMap { host in
            guard let url = URL(string: host.id), let token = readToken(account: host.id) else { return nil }
            return Pairing(url: url, token: token, name: host.name)
        }
    }

    static func active(in pairings: [Pairing]) -> Pairing? {
        pairings.first { $0.id == UserDefaults.standard.string(forKey: urlKey) } ?? pairings.first
    }

    static func activate(_ pairing: Pairing?) {
        UserDefaults.standard.set(pairing?.id, forKey: urlKey)
    }

    static func save(_ pairing: Pairing) throws {
        let query = tokenQuery(account: pairing.id)
        let value = [kSecValueData as String: Data(pairing.token.utf8)]
        var status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = Data(pairing.token.utf8)
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else {
            throw ApiFailure(code: "keychain_write_failed", message: "The app could not save the host token.",
                             fix: "Unlock the phone and check that Keychain is available. Ask for a new invitation if you used a pairing code.", field: nil)
        }
        var saved = hosts
        saved.removeAll { $0.id == pairing.id }
        saved.append(Host(id: pairing.id, name: pairing.label))
        hosts = saved
        activate(pairing)
    }

    static func remove(_ pairing: Pairing) {
        SecItemDelete(tokenQuery(account: pairing.id) as CFDictionary)
        hosts = hosts.filter { $0.id != pairing.id }
    }

    private static func tokenQuery(account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    private static func readToken(account: String) -> String? {
        var query = tokenQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
}

/// Server-sent events, one line at a time. Kept apart from the network so it can be tested.
struct SSEParser {
    struct Message: Equatable { let event: String; let data: String }
    private var event = "message"
    private var data: [String] = []

    mutating func feed(line: String) -> Message? {
        if line.isEmpty {
            defer { event = "message"; data = [] }
            return data.isEmpty ? nil : Message(event: event, data: data.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil }
        let field: Substring, value: Substring
        if let colon = line.firstIndex(of: ":") {
            field = line[..<colon]
            let rest = line[line.index(after: colon)...]
            value = rest.hasPrefix(" ") ? rest.dropFirst() : rest
        } else { field = Substring(line); value = "" }
        if field == "event" { event = String(value) } else if field == "data" { data.append(String(value)) }
        return nil
    }
}

enum StreamItem {
    case ready
    case event(HostEvent)
}

enum TerminalStreamItem {
    case ready
    case output(Data, mode: String?, sequence: String?, applicationCursor: Bool?, utf8Prefix: Data?)
}

struct HostClient {
    let base: URL
    let token: String

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    struct PairingClaim: Decodable {
        let token: String
        let scopes: [String]

        func pairing(at url: URL) throws -> Pairing {
            guard scopes.contains("read") else {
                throw ApiFailure(code: "scope_missing", message: "The iPhone app requires the read scope.",
                                 fix: "Ask the host to make a new invitation with read enabled.", field: nil)
            }
            return Pairing(url: url, token: token)
        }
    }

    static func claim(_ invite: PairingInvite) async throws -> Pairing {
        let client = HostClient(base: invite.url, token: "")
        let reply: PairingClaim = try await client.send("POST", "/v1/pair", body: ["code": invite.code])
        return try reply.pairing(at: invite.url)
    }

    private static let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 90
        config.timeoutIntervalForResource = 60 * 60 * 24
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    private func request(_ method: String, _ path: String, query: [String: String] = [:], body: [String: Any]? = nil) throws -> URLRequest {
        guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else { throw URLError(.badURL) }
        comps.path = path
        if !query.isEmpty { comps.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let url = comps.url else { throw URLError(.badURL) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if !token.isEmpty { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return req
    }

    private static func failure(status: Int, data: Data) -> ApiFailure {
        if let envelope = try? JSONDecoder().decode(ApiFailure.Envelope.self, from: data) { return envelope.error }
        return ApiFailure(code: "http_\(status)", message: "The host answered with status \(status).", fix: "Check the address. From a checkout, run node packages/host/src/cli.js url. When cortex-host is on PATH, that command is cortex-host url.", field: nil)
    }

    func send<T: Decodable>(_ method: String, _ path: String, query: [String: String] = [:], body: [String: Any]? = nil, timeout: TimeInterval? = nil, as type: T.Type = T.self) async throws -> T {
        var req = try request(method, path, query: query, body: body)
        if let timeout { req.timeoutInterval = timeout }
        let data: Data, response: URLResponse
        do { (data, response) = try await Self.session.data(for: req, delegate: NoRedirects()) }
        catch let error as CancellationError { throw error }
        catch { throw ApiFailure.unreachable(error) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw Self.failure(status: status, data: data) }
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch {
            throw ApiFailure(code: "bad_answer", message: "The host sent an answer this app could not read.", fix: "The app and the host may be different versions. Update both.", field: nil)
        }
    }

    // A nil message is the host's ready comment.
    private func readSSE(path: String, query: [String: String] = [:],
                         onMessage: (SSEParser.Message?) -> Void) async throws {
        var req = try request("GET", path, query: query)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await Self.session.bytes(for: req, delegate: NoRedirects())
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw Self.failure(status: status, data: Data()) }
        var parser = SSEParser()
        var line: [UInt8] = []
        for try await byte in bytes {
            if byte != 0x0A { line.append(byte); continue }
            if line.last == 0x0D { line.removeLast() }
            let text = String(decoding: line, as: UTF8.self)
            line.removeAll(keepingCapacity: true)
            if text == ": ready" { onMessage(nil) }
            if let message = parser.feed(line: text) { onMessage(message) }
        }
    }

    /// Events from one session (replayed from `after`) or from the whole host. Ends when the connection does.
    func events(path: String, after: Int, afterOutcome: Int = 0) -> AsyncThrowingStream<StreamItem, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let decoder = JSONDecoder()
                    try await readSSE(path: path, query: ["after": String(after), "after_outcome": String(afterOutcome)]) { message in
                        guard let message else { continuation.yield(.ready); return }
                        if let event = try? decoder.decode(HostEvent.self, from: Data(message.data.utf8)) {
                            continuation.yield(.event(event))
                        }
                    }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    func terminalOutput(id: String) -> AsyncThrowingStream<TerminalStreamItem, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await readSSE(path: "/v1/terminals/\(id)/output") { message in
                        guard let message else { continuation.yield(.ready); return }
                        guard message.event == "output",
                              let object = try? JSONSerialization.jsonObject(with: Data(message.data.utf8)) as? [String: Any],
                              object["encoding"] as? String == "base64",
                              let encoded = object["data"] as? String,
                              let data = Data(base64Encoded: encoded) else { return }
                        let state = object["state"] as? [String: Any]
                        continuation.yield(.output(data, mode: state?["mode"] as? String,
                                                   sequence: state?["sequence"] as? String,
                                                   applicationCursor: state?["applicationCursor"] as? Bool,
                                                   utf8Prefix: (state?["utf8Prefix"] as? String).flatMap { Data(base64Encoded: $0) }))
                        }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
