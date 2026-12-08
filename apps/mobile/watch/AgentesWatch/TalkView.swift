import SwiftUI

/// Talking to an agent from the wrist: say it (dictation, Scribble or the keyboard: the system's text input), see its
/// face think while it works, and read its answer. The message goes to your conversation with the agent, the same one
/// the phone and the web show. With a double tap (watchOS 11), the microphone opens.
struct TalkView: View {
  @Environment(WatchStore.self) private var store
  var agentId: String

  var body: some View {
    let talk = store.talk(agentId)
    let agent = store.agent(agentId)
    let look = agent?.look ?? .sky
    ScrollViewReader { scroller in
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if talk.phase == .idle {
            VStack(spacing: 8) {
              AgentFaceView(look: look, size: 68, seed: AgentEngine.seed(agentId))
              Text(agent.map { name -> LocalizedStringKey in "Say something to \(name.name)" } ?? "Say something")
                .font(Brand.line)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 6)
          } else {
            Said(text: talk.said)
            Answer(talk: talk, look: look, agentId: agentId)
              .id("answer")
          }
          if let agent, talk.phase != .sending, !isWorking(talk.phase) {
            SayButton(agent: agent, first: talk.phase == .idle)
              .padding(.top, 2)
          }
        }
        .padding(.horizontal, Brand.edge)
      }
      .onChange(of: talk.reply) { _, _ in
        withAnimation(.snappy) { scroller.scrollTo("answer", anchor: .top) }
      }
    }
    .navigationTitle(Text(agent?.name ?? ""))
    .containerBackground(for: .navigation) {
      PixelSky(tones: Palette.glow(look.color), reach: 0.42)
    }
  }

  private func isWorking(_ phase: Talk.Phase) -> Bool {
    if case .working = phase { return true }
    return false
  }
}

/// What you said, on the right, in a neutral card.
private struct Said: View {
  var text: String

  var body: some View {
    HStack {
      Spacer(minLength: 24)
      Text(text)
        .font(Brand.line)
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.card))
    }
  }
}

/// The agent's side: its face thinking while it works, with where its work is; its answer once it lands.
private struct Answer: View {
  var talk: Talk
  var look: AgentLook
  var agentId: String

  var body: some View {
    let seed = AgentEngine.seed(agentId)
    let working = talk.phase == .sending || isWorking
    HStack(alignment: .top, spacing: 8) {
      AgentFaceView(look: look, size: 26, mode: faceMode, framed: true, seed: seed)
        .aura(working, color: look.color, side: 26, phase: seed)
        .padding(.top, 1)
      VStack(alignment: .leading, spacing: 4) {
        if !talk.reply.isEmpty {
          Text(markdown(talk.reply))
            .font(Brand.line)
            .fixedSize(horizontal: false, vertical: true)
        }
        if talk.phase != .answered {
          Text(phaseWords)
            .font(Brand.small)
            .foregroundStyle(talk.phase == .failed || waitsOnYou ? Palette.waiting : .secondary)
        }
      }
      Spacer(minLength: 0)
    }
  }

  private var isWorking: Bool {
    if case .working = talk.phase { return true }
    return false
  }

  private var waitsOnYou: Bool { talk.phase == .working("waiting_approval") || talk.phase == .working("waiting_input") }

  private var faceMode: FaceMode {
    switch talk.phase {
    case .answered: return .glad
    case .failed: return .rest
    case .working("running"): return .run
    default: return .think
    }
  }

  private var phaseWords: LocalizedStringKey {
    switch talk.phase {
    case .sending: return "Sending…"
    case .working("queued"): return "Read it"
    case .working("running"): return "Working on it…"
    case .working("waiting_approval"): return "Waiting on an approval"
    case .working("waiting_input"): return "Waiting on you"
    case .working: return "Working on it…"
    case .failed: return "Didn't go through. Try again."
    default: return ""
    }
  }

  private func markdown(_ text: String) -> AttributedString {
    (try? AttributedString(
      markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
      ?? AttributedString(text)
  }
}

/// Opens the system's text input (dictation first) and sends what comes back.
private struct SayButton: View {
  @Environment(WatchStore.self) private var store
  var agent: WatchAgent
  var first: Bool

  var body: some View {
    let link = TextFieldLink(prompt: Text("Message \(agent.name)")) {
      Label(first ? "Speak" : "Reply", systemImage: "mic.fill")
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity)
    } onSubmit: { text in
      Task { await store.say(text, to: agent) }
    }
    .tint(Palette.action(agent.look.color).color)
    if #available(watchOS 11.0, *) {
      link.handGestureShortcut(.primaryAction)
    } else {
      link
    }
  }
}
