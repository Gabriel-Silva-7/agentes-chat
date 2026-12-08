import Foundation
import Observation
import SwiftUI
import WatchKit
import WidgetKit

/// A conversation with one agent from the wrist: what was said, what it answered, and where its work is.
struct Talk: Equatable {
  enum Phase: Equatable {
    case idle
    case sending
    /// The agent's run: "queued", "running", "waiting_approval", "waiting_input".
    case working(String)
    case answered
    case failed
  }

  var agentId: String
  var said: String = ""
  var reply: String = ""
  var phase: Phase = .idle
}

/// What the app shows and does (ADR 0279): the snapshot, read every few seconds while the app is in front and kept
/// for the complications; deciding an approval; talking to an agent.
@Observable
@MainActor
final class WatchStore {
  var session: WatchSession? = WatchKeychain.session
  var snapshot: WatchSnapshot = WatchKeychain.snapshot ?? .empty
  /// Whether the last read reached the server.
  var reachable = true
  /// A read has arrived since the app opened.
  var loaded = false
  var talks: [String: Talk] = [:]
  /// When each face first showed, so it forms from the sky's pixels once.
  var formedAt: [String: Date] = [:]
  /// Shown with sample data (screenshots in a debug build).
  var demo = false

  private var poller: Task<Void, Never>?
  private var channels: [String: String] = [:]

  init() {
    #if DEBUG
      if let scene = Demo.scene {
        demo = true
        Demo.load(into: self, scene: scene)
        return
      }
    #endif
    PhoneLink.shared.onSession = { [weak self] session in
      guard let self else { return }
      let changed = self.session != session
      self.session = session
      if session == nil {
        self.snapshot = .empty
        WatchKeychain.snapshot = nil
        WidgetCenter.shared.reloadAllTimelines()
      } else if changed {
        Task { await self.refresh() }
      }
    }
  }

  var api: WatchAPI? { session.map { WatchAPI(session: $0) } }

  /// Reads every `seconds` while the app is in front.
  func startPolling(every seconds: Double = 8) {
    guard !demo else { return }
    poller?.cancel()
    poller = Task { [weak self] in
      while !Task.isCancelled {
        await self?.refresh()
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      }
    }
  }

  func stopPolling() {
    poller?.cancel()
    poller = nil
  }

  func refresh() async {
    guard !demo else { return }
    guard let api else {
      PhoneLink.shared.ask()
      return
    }
    do {
      let next = try await api.snapshot()
      reachable = true
      loaded = true
      if next.now != snapshot.now || next.team != snapshot.team || next.orgs != snapshot.orgs {
        let before = Set(snapshot.waiting.map(\.id))
        withAnimation(.snappy) { snapshot = next }
        WatchKeychain.snapshot = next
        WidgetCenter.shared.reloadAllTimelines()
        // A new request on the wrist taps it.
        if next.waiting.contains(where: { !before.contains($0.id) }), loaded { WKInterfaceDevice.current().play(.notification) }
      }
    } catch WatchError.signedOut {
      session = nil
      WatchKeychain.session = nil
      PhoneLink.shared.ask()
    } catch {
      reachable = false
    }
  }

  /// The first time a face shows: when it started forming.
  func formingSince(_ key: String) -> Date {
    if let at = formedAt[key] { return at }
    let now = Date()
    formedAt[key] = now
    return now
  }

  // MARK: Approvals

  /// Approves or refuses the request `item` asks; true when the server took it.
  func decide(_ item: WatchItem, approve: Bool) async -> Bool {
    guard let approval = item.approval else { return false }
    if demo { return true }
    guard let api else { return false }
    do {
      try await api.decide(orgId: item.orgId, approvalId: approval.id, approve: approve)
      withAnimation(.snappy) { snapshot.now.removeAll { $0.id == item.id } }
      Task { await refresh() }
      return true
    } catch {
      return false
    }
  }

  // MARK: Talking to an agent

  func talk(_ agentId: String) -> Talk { talks[agentId] ?? Talk(agentId: agentId) }

  func agent(_ id: String) -> WatchAgent? { snapshot.team.first { $0.id == id } }

  /// Sends `text` to the agent's conversation and follows its answer until it lands (at most three minutes).
  func say(_ text: String, to agent: WatchAgent) async {
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return }
    var talk = Talk(agentId: agent.id, said: words, reply: "", phase: .sending)
    talks[agent.id] = talk
    if demo {
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      talks[agent.id]?.phase = .working("running")
      return
    }
    guard let api else {
      talks[agent.id]?.phase = .failed
      return
    }
    do {
      let channel: String
      if let known = channels[agent.id] {
        channel = known
      } else {
        channel = try await api.conversation(orgId: agent.orgId, agentId: agent.id)
        channels[agent.id] = channel
      }
      let sent = try await api.send(orgId: agent.orgId, channelId: channel, text: words)
      WKInterfaceDevice.current().play(.click)
      talk.phase = .working("queued")
      talks[agent.id] = talk
      let deadline = Date().addingTimeInterval(180)
      while Date() < deadline, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        guard let messages = try? await api.messages(orgId: agent.orgId, channelId: channel) else { continue }
        let status = messages.first { $0.id == sent.id }?.receipts?.handled?.first { $0.agentId == agent.id }?.status
        let replies = messages.filter {
          $0.author.type == "agent" && $0.author.id == agent.id && $0.createdAt > sent.createdAt
        }
        let reply = replies.map(\.body).joined(separator: "\n\n")
        let done = status == nil || status == "done" || status == "failed" || status == "canceled"
        if !reply.isEmpty {
          talks[agent.id]?.reply = reply
        }
        if done, !reply.isEmpty {
          withAnimation(.snappy) { talks[agent.id]?.phase = .answered }
          WKInterfaceDevice.current().play(.notification)
          return
        }
        if status == "failed" || status == "canceled" {
          talks[agent.id]?.phase = .failed
          return
        }
        if let status, talks[agent.id]?.phase != .working(status) {
          withAnimation(.snappy) { talks[agent.id]?.phase = .working(status) }
          if status == "waiting_approval" { await refresh() }
        }
      }
      if talks[agent.id]?.reply.isEmpty == false {
        talks[agent.id]?.phase = .answered
      }
    } catch {
      talks[agent.id]?.phase = .failed
    }
  }
}
