/**
 * Zod schema for the Kanboard Comment entity.
 *
 * Covers: the `Comment` entity (`CommentSchema`) and the rows of
 * `getAllComments` as the read tools return them (`TaskCommentSchema`).
 *
 * @well-known fields: id, task_id, user_id, content, reference, visibility,
 * date_creation, date_modification.
 *
 * @permissively-included fields: name, username, email, avatar_path —
 * returned when comment includes author info (some API contexts).
 *
 * @module schemas/comment
 */

import { z } from "zod";
import { epochSeconds, nullableForeignKey, numericId } from "./common.js";
import type { Comment, TaskComment } from "../shared/types.js";

// Fallback ISO string for required date fields that returned 0/null
const EPOCH_ZERO_ISO = new Date(0).toISOString();

/**
 * Zod schema for Kanboard Comment.
 * Output type matches {@link Comment} from `src/shared/types.ts`.
 */
export const CommentSchema = z
  .object({
    // Primary key
    id: numericId,

    // Required FKs
    task_id: numericId,
    user_id: numericId,

    // Content
    content: z.string().optional().default(""),
    reference: z.string().optional().default(""),

    // Visibility: app-user | app-manager | app-admin
    visibility: z.string().optional().default("app-user"),

    // Dates (epoch seconds → ISO)
    date_creation: epochSeconds,
    date_modification: epochSeconds,

    // Permissively-included author fields
    name: z.string().optional(),
    username: z.string().optional(),
    email: z.string().optional(),
    avatar_path: z.string().nullable().optional(),
  })
  .passthrough()
  .transform(
    (data): Comment => ({
      id: data.id,
      task_id: data.task_id,
      user_id: data.user_id,
      // Zod .default() guarantees these are defined
      content: data.content,
      reference: data.reference,
      visibility: data.visibility,
      // epochSeconds returns string | null; Comment.date_creation is string
      date_creation: data.date_creation ?? EPOCH_ZERO_ISO,
      date_modification: data.date_modification ?? EPOCH_ZERO_ISO,
    }),
  );

/** Text column of a LEFT JOIN: `null`, missing or "" → null. */
const joinedText = z
  .string()
  .nullable()
  .optional()
  .transform((v): string | null => (v === undefined || v === null || v === "" ? null : v));

/**
 * Zod schema for one row of `getAllComments` (`CommentModel::getAll()`,
 * Kanboard v1.2.59): the text is in `comment`; the author is LEFT JOINed
 * (`username`, `name`, `email`, `avatar_path`). `email` and `avatar_path` are
 * read past and never output (spec S21).
 * Output type matches {@link TaskComment}.
 */
export const TaskCommentSchema = z
  .object({
    id: numericId,
    task_id: numericId,
    user_id: nullableForeignKey.optional(),
    comment: z.string().nullable().optional(),
    username: joinedText,
    name: joinedText,
    date_creation: epochSeconds.optional(),
    date_modification: epochSeconds.optional(),
  })
  .passthrough()
  .transform(
    (data): TaskComment => ({
      id: data.id,
      task_id: data.task_id,
      user_id: data.user_id ?? null,
      username: data.username,
      // The name Kanboard displays: full name, or the username without one.
      name: data.name ?? data.username,
      date_creation: data.date_creation ?? null,
      date_modification: data.date_modification ?? null,
      comment: data.comment ?? "",
    }),
  );
