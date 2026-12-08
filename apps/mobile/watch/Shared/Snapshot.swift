import Foundation
import Security

// What the watch reads from the server (`GET /api/app/watch`, ADR 0279), the session the iPhone hands it, and where
// both are kept: a keychain group the app and its complications share, so the complications draw the last snapshot
// and fetch a new one on their own.

struct WatchSnapshot: Codable, Equatable {
  var v: Int
  var at: Double
  var now: [WatchItem]
  var team: [WatchAgent]
  var orgs: [WatchOrg]

  static let empty = WatchSnapshot(v: 1, at: 0, now: [], team: [], orgs: [])

  var waiting: [WatchItem] { now.filter { $0.isRequest } }
  var working: [WatchItem] { now.filter { !$0.isRequest } }
}

struct WatchOrg: Codable, Equatable, Hashable {
  var id: String
  var name: String
}

struct WatchApproval: Codable, Equatable, Hashable {
  var id: String
  var title: String
  var why: String
  var expiresAt: Double
}

struct WatchItem: Codable, Equatable, Hashable, Identifiable {
  /// "working", "paused", or a request: "approval", "question", "secret".
  var kind: String
  var agentId: String
  var agentName: String
  var orgId: String
  var `where`: String
  var channelId: String?
  var threadId: String?
  var messageId: String?
  var since: Double
  var resumesAt: Double?
  var line: String
  var look: AgentLook
  var approval: WatchApproval?

  var id: String { "\(kind):\(agentId)" }
  var isRequest: Bool { kind == "approval" || kind == "question" || kind == "secret" }
  var sinceDate: Date { Date(timeIntervalSince1970: since / 1000) }
}

struct WatchAgent: Codable, Equatable, Hashable, Identifiable {
  var id: String
  var orgId: String
  var name: String
  var role: String
  var look: AgentLook
  var presence: String
  var working: Bool
  var line: String?
  var activeAt: Double?
}

/// What the iPhone hands over: the server, the session's cookie and the person's language.
struct WatchSession: Codable, Equatable {
  var server: String
  var cookie: String
  var locale: String?
}

/// A message, as much of it as the watch reads (`GET …/channels/{id}/messages`).
struct ChatMessage: Codable, Equatable, Identifiable {
  struct Author: Codable, Equatable {
    var type: String
    var id: String?
  }
  struct Handled: Codable, Equatable {
    var agentId: String
    var status: String
  }
  struct Receipts: Codable, Equatable {
    var handled: [Handled]?
  }
  var id: String
  var author: Author
  var body: String
  var createdAt: String
  var receipts: Receipts?
}

enum WatchError: Error, Equatable {
  /// No session, or the server refused it (401): the iPhone hands a new one.
  case signedOut
  case server(Int)
  case offline
}

/// The server, with the iPhone's session: the app's headers (no Origin, `X-Agentes-Client: mobile`, the cookie;
/// ADR 0035 §3), and nothing kept in a cookie jar.
struct WatchAPI {
  var session: WatchSession

  private static let urlSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = 20
    config.waitsForConnectivity = false
    return URLSession(configuration: config)
  }()

  private func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> Data {
    guard let url = URL(string: session.server + "/api/app" + path) else { throw WatchError.server(0) }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue(session.locale ?? Locale.preferredLanguages.first ?? "en", forHTTPHeaderField: "Accept-Language")
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.urlSession.data(for: req)
    } catch {
      throw WatchError.offline
    }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw WatchError.signedOut }
    guard (200..<300).contains(status) else { throw WatchError.server(status) }
    return data
  }

  func snapshot() async throws -> WatchSnapshot {
    try JSONDecoder().decode(WatchSnapshot.self, from: try await request("/watch"))
  }

  func decide(orgId: String, approvalId: String, approve: Bool) async throws {
    _ = try await request("/organizations/\(orgId)/approvals/\(approvalId)/\(approve ? "approve" : "refuse")", method: "POST", body: [:])
  }

  /// The person's conversation with an agent, opened if it isn't yet.
  func conversation(orgId: String, agentId: String) async throws -> String {
    struct Opened: Decodable { var channelId: String }
    let data = try await request("/organizations/\(orgId)/dms", method: "POST", body: ["agentId": agentId])
    return try JSONDecoder().decode(Opened.self, from: data).channelId
  }

  func send(orgId: String, channelId: String, text: String) async throws -> ChatMessage {
    let data = try await request("/organizations/\(orgId)/channels/\(channelId)/messages", method: "POST", body: ["body": text])
    return try JSONDecoder().decode(ChatMessage.self, from: data)
  }

  func messages(orgId: String, channelId: String, limit: Int = 12) async throws -> [ChatMessage] {
    struct Page: Decodable { var messages: [ChatMessage] }
    let data = try await request("/organizations/\(orgId)/channels/\(channelId)/messages?limit=\(limit)")
    return try JSONDecoder().decode(Page.self, from: data).messages
  }
}

/// The keychain the app and its complications share (`AgentesKeychainGroup` in their Info.plist: the team's prefix and
/// `<bundle id>.watch`). Where the group isn't there (an unsigned build), the app's own keychain.
enum WatchKeychain {
  private static let service = "chat.agentes.watch"

  private static var group: String? {
    guard let g = Bundle.main.object(forInfoDictionaryKey: "AgentesKeychainGroup") as? String,
      !g.isEmpty, !g.contains("$(")
    else { return nil }
    return g
  }

  private static func query(_ account: String, group: String?) -> [String: Any] {
    var q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    if let group { q[kSecAttrAccessGroup as String] = group }
    return q
  }

  static func save(_ data: Data, as account: String) {
    for g in [group, nil] {
      let q = query(account, group: g)
      SecItemDelete(q as CFDictionary)
      var add = q
      add[kSecValueData as String] = data
      add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
      if SecItemAdd(add as CFDictionary, nil) == errSecSuccess { return }
      if g == nil { return }
    }
  }

  static func load(_ account: String) -> Data? {
    for g in [group, nil] {
      var q = query(account, group: g)
      q[kSecReturnData as String] = true
      q[kSecMatchLimit as String] = kSecMatchLimitOne
      var out: AnyObject?
      if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data { return data }
      if g == nil { break }
    }
    return nil
  }

  static func delete(_ account: String) {
    for g in [group, nil] { SecItemDelete(query(account, group: g) as CFDictionary) }
  }

  static var session: WatchSession? {
    get { load("session").flatMap { try? JSONDecoder().decode(WatchSession.self, from: $0) } }
    set {
      if let newValue, let data = try? JSONEncoder().encode(newValue) { save(data, as: "session") } else { delete("session") }
    }
  }

  static var snapshot: WatchSnapshot? {
    get { load("snapshot").flatMap { try? JSONDecoder().decode(WatchSnapshot.self, from: $0) } }
    set {
      if let newValue, let data = try? JSONEncoder().encode(newValue) { save(data, as: "snapshot") } else { delete("snapshot") }
    }
  }
}
