# 0279. The Apple Watch app: the agents at work and what waits on you, on the wrist

- Status: Proposed
- Date: 2026-12-07
- Code: `apps/mobile/watch/` (the SwiftUI app `AgentesWatch`, its complications `AgentesWidgets`, both built from
  `Shared`), `apps/mobile/plugins/with-watch-app.js` (the two targets in the iPhone project at `expo prebuild`),
  `apps/mobile/modules/watch-link/` (`WatchLink`, the iPhone's side of WatchConnectivity),
  `apps/mobile/src/features/watch/link.ts` (`useWatchLink`, `clearWatchLink`), `packages/engine/src/watch.ts`
  (`watchSnapshotOf`, `watchStatusLine`), `apps/server/src/routes/app/watch.ts` (`GET /api/app/watch`),
  `.github/workflows/ios.yml` (`watch`: its pictures on the watchOS Simulator)

## Context

People leave agents working and walk away. What they need from the wrist is short: is anyone still working, is
anything waiting on me, and can I let it through without taking the phone out. A request that waits on a person is
the one thing that stops an agent (ADR 0273); deciding it from the wrist is the shortest way to unblock it. Talking
to an agent by voice is the other thing a watch does better than a phone in a pocket.

The phone already has both halves: the Live Activity's state (`liveActivityStateOf`, what each agent is doing and what
waits on the person) and the approval routes. The watch should read those, not a model of its own.

## Decision

1. **A native watchOS app inside the iPhone app.** SwiftUI, watchOS 10 or later, one target (`<bundle id>.watchkitapp`)
   with its complications in a WidgetKit extension (`….watchkitapp.widgets`). Its sources live in `apps/mobile/watch`
   and are never generated; a config plugin adds the two targets to the native project `expo prebuild` makes, writes
   their Info.plist and entitlements from the app's version, build number and bundle id, and embeds the watch app in
   the iPhone app. Signing is the iPhone app's: automatic, the CI registering the two new identifiers.
2. **One read for everything it shows.** `GET /api/app/watch` answers `{ v, at, now, team, orgs }` for the signed-in
   person across their workspaces: `now`, the Live Activity's items (working, paused, and requests: approval,
   question, secret) worded in the person's language (`Accept-Language`), an approval carrying its id, title, why
   and expiry so it is decided from the wrist; `team`, the agents the person may talk to (`canTalkTo`), those at work
   first, at most 24 per workspace. No new state on the server: the watch reads what the phone's Live Activity reads.
3. **The session comes from the iPhone.** The phone hands its server address, session cookie and language to the
   watch over WatchConnectivity (`WatchLink.share`, as the application context, sent again whenever it changes and on
   sign-out as `signedOut`); the watch keeps it in a keychain group shared with its complications and asks for it
   again while the phone is reachable when it has none or the server refuses it. The watch then talks to the server
   on its own, as the phone app does (ADR 0035: no `Origin`, `X-Agentes-Client: mobile`, the cookie), never through
   the phone, so it works on Wi‑Fi or cellular with the phone away. No provider key or other secret goes to the watch.
4. **What it shows.** Vertical pages (the Digital Crown): the night sky with the agents at work standing on its
   horizon in their auras, how many work (Doto, the brand's count face) and the first request waiting; then the
   requests, the work under way (a live timer each), and who you can talk to. The faces are the apps' one engine
   (`packages/ui/src/agent/engine.js`) ported to SwiftUI Canvas with the same numbers: body tones, dither, eyes,
   poses, the forming from the sky's pixels, the work aura (`WORK_AURA`). Always On and Reduce Motion stop every
   animation and dim the sky. Cards are neutral; the warm tone is only for what waits on the person.
5. **Approve by holding.** An approval opens with its title and why; holding "Hold to approve" fills a line in the
   agent's light (a tap at the start and one when it lands; letting go early empties it), then the agent's face
   turns glad and pixels burst. "Refuse" is one tap. Both go to the approval routes (`…/approve`, `…/refuse`), so the
   rules are the server's: who may decide, expiry, the run resuming. Questions and secrets say to answer on the
   iPhone: they need typing or pasting.
6. **Talk by voice.** Talking to an agent opens the system's text input (dictation first; on watchOS 11 the double
   tap opens it) and posts to the person's conversation with that agent (`POST …/dms`, then the message), the same
   one the phone and the web show. The watch follows the run through the message's receipts and shows the agent's
   answer when it lands, for at most three minutes.
7. **Complications.** Circular, rectangular, inline and corner: the leading face (the first request's agent, else
   the first at work), how many wait on you (warm) and how many work, the first request's words. Each timeline entry
   reads the server with the shared session, falls back to the app's last snapshot, and asks again after 15 minutes;
   the app refreshes them when its snapshot changes and in a background refresh every 15 minutes. A request waiting
   raises the Smart Stack relevance.
8. **English and Brazilian Portuguese**, in String Catalogs (`Localizable.xcstrings`), the server wording the agents'
   lines in the person's language.
9. **Checked on the Simulator in CI.** `ios.yml` with `watch` builds the two watch targets for the watchOS Simulator
   and takes pictures of sample screens (`-demo <scene>`, debug builds only, invented agents, no server) in both
   languages on a large and a small watch. The archive installs the watchOS platform on a runner that lacks it.

## Consequences

- The iPhone app's archive now builds and embeds a watch app: a runner needs the watchOS platform (downloaded once
  when missing), and the Simulator build passes a destination, not `-sdk`, so each target builds for its own platform.
- A session cookie lives on the watch, in its keychain; signing out on the phone clears it there too. A watch that
  never hears from the phone again keeps reading until the server expires the session.
- Questions and secrets aren't answered on the wrist yet; neither are approvals that need more than yes or no
  ("approve always" stays on the phone and the web).
- The faces are a second port of the engine (after the phone's Skia one): a change to `engine.js` has to be carried to
  `apps/mobile/watch/Shared/AgentFace.swift` too.
