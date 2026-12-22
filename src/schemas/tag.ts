/**
 * Zod schema for the Kanboard Tag entity.
 *
 * Covers: getTagsByProject response (the tags of one project; Kanboard's
 * global tags, project 0, are not in it).
 *
 * @well-known fields: id, project_id, name, color_id.
 *
 * @module schemas/tag
 */

import { z } from "zod";
import { nullableString, numericId } from "./common.js";
import type { Tag } from "../shared/types.js";

/**
 * Zod schema for Kanboard Tag.
 * Output type matches {@link Tag} from `src/shared/types.ts`.
 */
export const TagSchema = z
  .object({
    // Primary key
    id: numericId,

    // Required FK
    project_id: numericId,

    // Core fields
    name: z.string(),

    // color_id: null without a color; missing in Kanboard versions without tag colors
    color_id: nullableString.optional(),
  })
  .passthrough()
  .transform(
    (data): Tag => ({
      id: data.id,
      project_id: data.project_id,
      name: data.name,
      // color_id is nullable optional — fall back to null
      color_id: data.color_id ?? null,
    }),
  );
