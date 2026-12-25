import { and, type Database, eq, isNull, schema } from "@agenteschat/db";
import { type ArtifactDeps, bringArtifact, createFileArtifact } from "./artifacts";
import { requireChannelAccess } from "./channels";
import { confidentialFiles, isConfidential, threadIsConfidential } from "./confidential";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { cutText } from "./format";
import { type Forwarded, forwardedOf } from "./forwarded";
import { appAuthorOf } from "./integrations/author";
import { type MessageMedia, mediaOf } from "./media";
import { relayedPersonMessage } from "./message-origin";
import { voiceOf } from "./message-preview";
import { carriesOutside } from "./outside";
import { routineBriefOf } from "./routine-brief";
import { voiceRecording } from "./voice";

const { agents, messages, users } = schema;

/** What a forwarded message brings to the one that carries it. */
export interface ForwardedParts {
  forwarded: Forwarded;
  /** Files anyone at the destination may open: the same ones, or copies placed there. */
  fileIds: string[];
  media: MessageMedia | null;
}

/** `meta` keys of a message the server wrote: no one's words to pass on. */
const SERVER_WRITTEN = ["notice", "bodyCode", "callMissed"] as const;

/** Someone else's words quoted under the words of who first passed them on. */
const asQuote = (f: Forwarded) =>
  `${f.authorName ? `**${f.authorName}:** ` : ""}${f.body}`
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

/**
 * The message `messageId` as `userId` passes it on to `channelId` (ADR 0337): only one they can read now, never a
 * confidential one (ADR 0190), a deleted one or a line the server wrote. A message forwarded with nothing added goes on
 * as the original, with its first author. Files everyone at the destination may open already go as they are; any other
 * is copied there, as is a voice message's recording while it is kept.
 */
export async function forwardParts(
  deps: { db: Database; files?: ArtifactDeps },
  userId: string,
  orgId: string,
  messageId: string,
  channelId: string,
  maxBody: number,
): Promise<ForwardedParts> {
  const { db } = deps;
  const gone = () => new NotFoundError("The message to forward wasn't found", "message.forward_not_found");
  const [row] = await db
    .select({ m: messages, userName: users.name, agentName: agents.name })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.authorUserId))
    .leftJoin(agents, eq(agents.id, messages.authorAgentId))
    .where(and(eq(messages.orgId, orgId), eq(messages.id, messageId), isNull(messages.deletedAt)));
  if (!row) throw gone();
  const { m } = row;
  // One answer whether it doesn't exist or isn't theirs to read.
  await requireChannelAccess(db, userId, orgId, m.channelId).catch((error) => {
    throw error instanceof NotFoundError || error instanceof ForbiddenError ? gone() : error;
  });
  if (isConfidential(m.meta) || (await threadIsConfidential(db, orgId, m.threadId ?? m.id))) {
    throw new ForbiddenError("A confidential message can't be forwarded", "message.forward_confidential");
  }
  const nothing = () => new ValidationError("This message can't be forwarded", "message.forward_nothing");
  if (SERVER_WRITTEN.some((key) => m.meta[key] !== undefined) || routineBriefOf(m.meta)) throw nothing();

  const voice = voiceOf(m.meta);
  const words = voice?.noWords ? (voice.text ?? "") : m.body;
  const inner = forwardedOf(m.meta);
  const outside = carriesOutside(m.meta) || m.authorType === "app" || relayedPersonMessage(m);
  const forwarded: Forwarded =
    inner && !words.trim()
      ? inner
      : {
          messageId: m.id,
          author: { type: m.authorType, id: m.authorUserId ?? m.authorAgentId ?? null },
          authorName:
            (m.authorType === "person"
              ? row.userName
              : m.authorType === "app"
                ? appAuthorOf(m.meta)?.name
                : row.agentName) ?? "",
          body: cutText(inner?.body ? `${words}\n\n${asQuote(inner)}` : words, maxBody),
          createdAt: m.createdAt.toISOString(),
          ...(outside ? { outside: true as const } : {}),
          ...(voice || inner?.voice ? { voice: true as const } : {}),
        };

  const actor = { type: "person" as const, userId };
  const fileIds: string[] = [];
  const carried = Array.isArray(m.meta.artifacts) ? (m.meta.artifacts as { id?: unknown }[]) : [];
  const ids = carried.flatMap((f) => (typeof f?.id === "string" ? [f.id] : []));
  if ((await confidentialFiles(db, orgId, ids)).size > 0) {
    throw new ForbiddenError("A confidential file can't be forwarded", "message.forward_confidential");
  }
  if (deps.files) {
    // One at a time: each copy is whole in memory.
    for (const id of ids) {
      const brought = await bringArtifact(deps.files, actor, orgId, id, channelId);
      if (brought) fileIds.push(brought);
    }
    // A recording no longer kept leaves its words.
    const recording = voice
      ? await voiceRecording(deps.files, null, orgId, voice.clipId).catch((error) => {
          if (error instanceof NotFoundError) return null;
          throw error;
        })
      : null;
    if (recording) {
      const file = await createFileArtifact(deps.files, actor, orgId, {
        title: recording.name,
        name: recording.name,
        bytes: await recording.read(),
        contentType: recording.contentType,
        channelId,
      });
      fileIds.push(file.id);
    }
  }
  const media = mediaOf(m.meta);
  if (!forwarded.body && fileIds.length === 0 && !media) throw nothing();
  return { forwarded, fileIds, media };
}
