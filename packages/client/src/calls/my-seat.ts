import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { CallPresence, CallView } from "./types";

/**
 * My seat in a conversation's call while this device takes it or gives it up, and the server still has it the other way.
 * A list that seats me meanwhile means this device, which is not in the call: read as it comes, it would say I am in it
 * on another one. So every answer about calls passes here on its way into the cache.
 */
export interface SeatMove {
  orgId: string;
  channelId: string;
  meId: string;
  /** The call, where it is known already. */
  callId?: string;
  /** It ended: a list that still has it is from before. */
  ended?: boolean;
}

/** A leave or a join with no answer by then no longer hides anything: the server's word stands. */
export const SEAT_HELD_MS = 30_000;

type Call = Pick<CallView, "channelId" | "participants" | "meetingId">;
type Held = SeatMove & { over: number | null; release: () => void };

/** The last move in each conversation, kept once over for the answers asked for before that. */
const moves = new Map<string, Held>();
const followers = new Set<(move: SeatMove, over: boolean) => void>();
let clock = 0;

/** Before asking the server about calls: what its answer is read with, as it may be older than a move that ends meanwhile. */
export const askedNow = () => ++clock;

const holds = (move: Held | undefined, asked: number): move is Held =>
  move !== undefined && (move.over === null || asked < move.over);

/** Holds my seat back from the lists until the returned release, which has them read again. */
export function holdMySeat(move: SeatMove): () => void {
  const release = () => {
    if (mine.over !== null) return;
    mine.over = ++clock;
    clearTimeout(late);
    for (const tell of followers) tell(move, true);
  };
  const mine: Held = { ...move, over: null, release };
  const late = setTimeout(release, SEAT_HELD_MS);
  moves.set(move.channelId, mine);
  for (const tell of followers) tell(move, false);
  return release;
}

/** Nothing holds my seat in that conversation's call any more: this device is in it now, or gave it back. */
export const releaseMySeat = (channelId: string) => moves.get(channelId)?.release();

const isIn = (p: CallView["participants"][number]) =>
  p.kind === "person" && (p.state === "in" || p.state === "joining");

/** A call as the server says it, my held seat left. `asked`: when it was asked for; without one, it is news of now. */
export function withoutMySeat<C extends Call>(call: C, asked = clock): C {
  const move = moves.get(call.channelId);
  if (!holds(move, asked) || !call.participants.some((p) => isIn(p) && p.id === move.meId)) return call;
  return {
    ...call,
    participants: call.participants.map((p) => (isIn(p) && p.id === move.meId ? { ...p, state: "left" } : p)),
  };
}

/** The live calls, my held seats left; without the call that ends with it, as an outside meeting alone doesn't. */
export const callsWithoutMySeat = <C extends Call>(calls: readonly C[], asked = clock): C[] =>
  calls.flatMap((call) => {
    const move = moves.get(call.channelId);
    if (holds(move, asked) && move.ended) return [];
    const seen = withoutMySeat(call, asked);
    return seen === call || call.meetingId || seen.participants.some(isIn) ? [seen] : [];
  });

/** Who is in a call now, without me where my seat is held. A direct call has no conversation there. */
export const presenceWithoutMySeat = (orgId: string, list: readonly CallPresence[], asked = clock): CallPresence[] => {
  const held = [...moves.values()].filter((move) => move.orgId === orgId && holds(move, asked));
  return list.filter(
    (p) =>
      p.kind !== "person" ||
      !held.some((move) => move.meId === p.id && (p.channelId === null || p.channelId === move.channelId)),
  );
};

/** Keeps a cache right as my seat moves: my seat out of it at once, and all of it read again when that is over. */
export function followMySeat(
  qc: QueryClient,
  keys: {
    live(orgId: string): QueryKey;
    presence(orgId: string): QueryKey;
    call?(orgId: string, callId: string): QueryKey;
  },
): () => void {
  const follow = ({ orgId, callId }: SeatMove, over: boolean) => {
    const one = callId && keys.call?.(orgId, callId);
    if (over) {
      // `presence` is under it.
      void qc.invalidateQueries({ queryKey: keys.live(orgId) });
      if (one) void qc.invalidateQueries({ queryKey: one });
      return;
    }
    qc.setQueryData<CallView[]>(keys.live(orgId), (list) => list && callsWithoutMySeat(list));
    qc.setQueryData<CallPresence[]>(keys.presence(orgId), (list) => list && presenceWithoutMySeat(orgId, list));
    if (one) qc.setQueryData<CallView>(one, (call) => call && withoutMySeat(call));
  };
  followers.add(follow);
  return () => void followers.delete(follow);
}
