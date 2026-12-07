import { approvalLines, approvalTitle } from "@agenteschat/client/lib/approval-words";
import type { ApprovalLines, ApprovalWording } from "@agenteschat/engine";
import { serverTranslator } from "@agenteschat/i18n";

/**
 * An approval's title where the server says it to a person (a push, a line on an outside chat surface): the title
 * the apps' cards show, by the same code, in that person's language.
 */
export const approvalWording: ApprovalWording = (locale, approval) =>
  approvalTitle(serverTranslator(locale) as unknown as Parameters<typeof approvalTitle>[0], approval);

/** What the approved action runs with, a line each, as the apps' cards read a request's values. */
export const approvalLining: ApprovalLines = (locale, approval) =>
  approvalLines(serverTranslator(locale) as unknown as Parameters<typeof approvalLines>[0], approval);
