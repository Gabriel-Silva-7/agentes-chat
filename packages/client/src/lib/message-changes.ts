import type { Message } from "../api/types";
import { voiceOf } from "./voice";

/** A thread, a task, a file, a mission or a session the message stands for: its words are not a message's. */
const STANDS_FOR = ["threadStart", "missionStart", "taskConversation", "fileConversation", "codeSession"];
/** The server's words, or an answer whose card keeps its own copy of it. */
const NOT_TYPED = ["routine", "routineBrief", "bodyCode", "choiceReply", "blockReply", "answersQuestionId"];

const has = (m: Message, keys: readonly string[]) => keys.some((key) => m.meta?.[key]);

/**
 * Whether `userId` may delete the message, as the server decides it (`mayDelete` and `standsForSomething` in
 * packages/engine/src/message-changes.ts): the same rule, so no app offers what would be refused. The place must be
 * open to them too (a member of it, the workspace not being deleted, the thread not archived), which the screen knows.
 */
export const mayDelete = (m: Message, userId: string): boolean =>
  !m.local && !m.deleted && m.author.type === "person" && m.author.id === userId && !has(m, STANDS_FOR);

/** Whether `userId` may change its words (`editable` there): words they typed, in a place where they may write. */
export const mayEdit = (m: Message, userId: string): boolean =>
  mayDelete(m, userId) &&
  m.body.trim() !== "" &&
  !voiceOf(m.meta) &&
  m.meta?.confidential !== true &&
  !has(m, NOT_TYPED);

/** Whether the message it passed on was deleted since (`meta.forwarded`, ADR 0336). */
export const lostForward = (meta: Message["meta"]): boolean =>
  (meta?.forwarded as { deleted?: unknown } | undefined)?.deleted === true;

/**
 * Whether nothing it said is left, as the server tells it (`wordsGone` in packages/engine/src/forwarded.ts): it was
 * deleted, or it only passed on a message that was.
 */
export const wordsGone = (m: Pick<Message, "body" | "meta" | "deleted">): boolean =>
  Boolean(m.deleted) || (m.body === "" && lostForward(m.meta) && !m.meta?.artifacts && !m.meta?.media);
