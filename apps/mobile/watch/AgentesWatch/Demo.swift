#if DEBUG
  import Foundation

  /// Sample data for screenshots in a debug build (the CI's watch pictures): launched with `-demo <scene>`, the app
  /// shows invented agents and requests and never reaches a server. Scenes: now (default), swiped, waiting, working,
  /// team, request, holding, approved, agent, talk, thinking, pair, empty.
  enum Demo {
    static var scene: String? {
      let s = UserDefaults.standard.string(forKey: "demo")
      return s?.isEmpty == false ? s : nil
    }

    /// The page the first screen opens at.
    static var page: Int? {
      switch scene {
      case "waiting": return 1
      case "working": return 2
      case "team": return 3
      default: return nil
      }
    }

    /// The agent in the middle of the first page.
    static var focus: String? { scene == "swiped" ? iris : nil }

    /// The screens pushed over the first one.
    static var path: [Route] {
      switch scene {
      case "request", "holding", "approved": return [.request("approval:\(otto)")]
      case "agent": return [.agent(iris)]
      case "talk", "thinking": return [.talk(dev)]
      default: return []
      }
    }

    private static let iris = "00000000-0000-4000-8000-000000000001"
    private static let dev = "00000000-0000-4000-8000-000000000002"
    private static let nina = "00000000-0000-4000-8000-000000000003"
    private static let otto = "00000000-0000-4000-8000-000000000004"
    private static let lia = "00000000-0000-4000-8000-000000000005"
    private static let bento = "00000000-0000-4000-8000-000000000006"
    private static let org = "00000000-0000-4000-8000-0000000000aa"

    private static var pt: Bool { (Locale.preferredLanguages.first ?? "en").hasPrefix("pt") }
    private static func say(_ en: String, _ ptBR: String) -> String { pt ? ptBR : en }

    @MainActor
    static func load(into store: WatchStore, scene: String) {
      let now = Date().timeIntervalSince1970 * 1000
      let min = 60_000.0
      func item(
        _ kind: String, _ id: String, _ name: String, _ color: String, _ eyes: String, _ line: String,
        _ ago: Double, where place: String, approval: WatchApproval? = nil, resumesAt: Double? = nil
      ) -> WatchItem {
        WatchItem(
          kind: kind, agentId: id, agentName: name, orgId: org, where: place, channelId: nil, threadId: nil,
          messageId: nil, since: now - ago * min, resumesAt: resumesAt, line: line,
          look: AgentLook(color: color, eyes: eyes), approval: approval)
      }
      func agent(
        _ id: String, _ name: String, _ role: String, _ color: String, _ eyes: String, working: Bool, line: String?
      ) -> WatchAgent {
        WatchAgent(
          id: id, orgId: org, name: name, role: role, look: AgentLook(color: color, eyes: eyes),
          presence: working ? "working" : "online", working: working, line: line, activeAt: now)
      }
      let dm = say("Direct message", "Conversa")
      let items: [WatchItem] = [
        item(
          "approval", otto, "Otto", "amber", "wide", say("Pay the design studio's invoice", "Pagar a nota do estúdio"),
          2, where: "#financeiro",
          approval: WatchApproval(
            id: "a1", title: say("Pay invoice #4812: R$ 3.200", "Pagar a nota nº 4812: R$ 3.200"),
            why: say(
              "It's due today and matches the signed proposal.",
              "Vence hoje e bate com a proposta assinada."),
            expiresAt: now + 240 * min)),
        item(
          "question", nina, "Nina", "rose", "happy", say("Which headline goes on the launch post?", "Qual título vai no post do lançamento?"),
          6, where: "#marketing"),
        item("working", iris, "Iris", "violet", "round", say("Reading 14 sources on the market", "Lendo 14 fontes sobre o mercado"), 12, where: "#pesquisa"),
        item("working", dev, "Dev", "sky", "dots", say("Writing the fix for the login", "Escrevendo a correção do login"), 4, where: dm),
        item("working", lia, "Lia", "teal", "round", say("Answering 3 customers", "Respondendo 3 clientes"), 1, where: "#suporte"),
      ]
      let team: [WatchAgent] = [
        agent(iris, "Iris", say("Research", "Pesquisa"), "violet", "round", working: true, line: nil),
        agent(dev, "Dev", say("Engineering", "Engenharia"), "sky", "dots", working: true, line: nil),
        agent(lia, "Lia", say("Support", "Suporte"), "teal", "round", working: true, line: nil),
        agent(nina, "Nina", "Marketing", "rose", "happy", working: false, line: nil),
        agent(otto, "Otto", say("Finance", "Financeiro"), "amber", "wide", working: false, line: nil),
        agent(bento, "Bento", "Ops", "green", "sleepy", working: false, line: nil),
      ]
      switch scene {
      case "empty":
        store.snapshot = WatchSnapshot(v: 1, at: now, now: [], team: team.map { var a = $0; a.working = false; return a }, orgs: [])
      default:
        store.snapshot = WatchSnapshot(v: 1, at: now, now: items, team: team, orgs: [WatchOrg(id: org, name: "Acme")])
      }
      if scene == "thinking" {
        store.talks[dev] = Talk(
          agentId: dev, said: say("Is the login fix live yet?", "A correção do login já está no ar?"), reply: "",
          phase: .working("running"))
      }
      if scene == "talk" {
        store.talks[dev] = Talk(
          agentId: dev,
          said: say("Is the login fix live yet?", "A correção do login já está no ar?"),
          reply: say(
            "Not yet: the fix is written and the tests pass. **Deploying needs your approval**, I'll ask in #eng.",
            "Ainda não: a correção está pronta e os testes passaram. **O deploy precisa da sua aprovação**, vou pedir no #eng."),
          phase: .answered)
      }
    }
  }
#endif
