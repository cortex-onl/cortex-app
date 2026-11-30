import Foundation
import Security

/// Where the host is and the token that opens it. The token lives in the keychain.
struct Pairing: Equatable {
    var url: URL
    var token: String

    /// Accepts what `cortex-host url` prints (http://host:7717/#token=...), or cortex://pair?url=...&token=...
    static func parse(_ text: String) -> Pairing? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: trimmed), let scheme = comps.scheme?.lowercased() else { return nil }
        if scheme == "cortex" {
            let items = comps.queryItems ?? []
            guard let raw = items.first(where: { $0.name == "url" })?.value, let url = URL(string: raw),
                  let token = items.first(where: { $0.name == "token" })?.value, !token.isEmpty else { return nil }
            return Pairing(url: clean(url), token: token)
        }
        guard scheme == "http" || scheme == "https", comps.host != nil else { return nil }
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

    static func load() -> Pairing? {
        guard let raw = UserDefaults.standard.string(forKey: urlKey), let url = URL(string: raw), let token = readToken(account: raw) else { return nil }
        return Pairing(url: url, token: token)
    }

    static func save(_ pairing: Pairing) {
        clear()
        let account = pairing.url.absoluteString
        UserDefaults.standard.set(account, forKey: urlKey)
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: Data(pairing.token.utf8),
        ]
        SecItemAdd(add as CFDictionary, nil)
    }

    static func clear() {
        UserDefaults.standard.removeObject(forKey: urlKey)
        let all: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        SecItemDelete(all as CFDictionary)
    }

    private static func readToken(account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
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

struct HostClient {
    let base: URL
    let token: String

    private final class ClaimRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    static func claim(_ invite: PairingInvite) async throws -> Pairing {
        struct Claim: Decodable { let token: String }
        let client = HostClient(base: invite.url, token: "")
        let reply: Claim = try await client.send("POST", "/v1/pair", body: ["code": invite.code])
        return Pairing(url: invite.url, token: reply.token)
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
        return ApiFailure(code: "http_\(status)", message: "The host answered with status \(status).", fix: "Check the address. It should be the one `cortex-host url` prints.", field: nil)
    }

    func send<T: Decodable>(_ method: String, _ path: String, query: [String: String] = [:], body: [String: Any]? = nil, as type: T.Type = T.self) async throws -> T {
        let req = try request(method, path, query: query, body: body)
        let data: Data, response: URLResponse
        do { (data, response) = try await Self.session.data(for: req, delegate: path == "/v1/pair" ? ClaimRedirects() : nil) }
        catch let error as CancellationError { throw error }
        catch { throw ApiFailure.unreachable(error) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw Self.failure(status: status, data: data) }
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch {
            throw ApiFailure(code: "bad_answer", message: "The host sent an answer this app could not read.", fix: "The app and the host may be different versions. Update both.", field: nil)
        }
    }

    /// Events from one session (replayed from `after`) or from the whole host. Ends when the connection does.
    func events(path: String, after: Int) -> AsyncThrowingStream<StreamItem, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var req = try request("GET", path, query: ["after": String(after)])
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    let (bytes, response) = try await Self.session.bytes(for: req)
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    guard status == 200 else { throw Self.failure(status: status, data: Data()) }
                    var parser = SSEParser()
                    var line: [UInt8] = []
                    let decoder = JSONDecoder()
                    for try await byte in bytes {
                        if byte != 0x0A { line.append(byte); continue }
                        if line.last == 0x0D { line.removeLast() }
                        let text = String(decoding: line, as: UTF8.self)
                        line.removeAll(keepingCapacity: true)
                        if text == ": ready" { continuation.yield(.ready) }
                        if let message = parser.feed(line: text), let event = try? decoder.decode(HostEvent.self, from: Data(message.data.utf8)) {
                            continuation.yield(.event(event))
                        }
                    }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
