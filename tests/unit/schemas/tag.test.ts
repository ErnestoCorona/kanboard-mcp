/**
 * Unit tests for src/schemas/tag.ts
 */

import { describe, it, expect } from "vitest";
import { TagSchema } from "../../../src/schemas/tag.js";

/** A row of `getTagsByProject` as Kanboard 1.2.50 answers it. */
const rawTag = { id: 1, name: "a", project_id: 1, color_id: null };

describe("TagSchema", () => {
  it("parses a row of Kanboard: exactly id, name, project_id and color_id", () => {
    expect(TagSchema.parse(rawTag)).toEqual({ id: 1, name: "a", project_id: 1, color_id: null });
  });

  it("reads ids sent as strings, as some databases answer them", () => {
    expect(TagSchema.parse({ ...rawTag, id: "10", project_id: "5" })).toMatchObject({ id: 10, project_id: 5 });
  });

  it.each([
    ["a color", { color_id: "red" }, "red"],
    ["null", { color_id: null }, null],
    ["an empty string", { color_id: "" }, null],
  ])("color_id: %s", (_name, extra, expected) => {
    expect(TagSchema.parse({ ...rawTag, ...extra }).color_id).toBe(expected);
  });

  it("a missing color_id is null", () => {
    expect(TagSchema.parse({ id: 1, name: "a", project_id: 1 })).toEqual({ id: 1, name: "a", project_id: 1, color_id: null });
  });

  it("accepts unknown fields and leaves them out", () => {
    expect(TagSchema.parse({ ...rawTag, extra: "x" })).toEqual(rawTag);
  });

  it.each([
    ["no name", { id: 1, project_id: 1 }],
    ["no project", { id: 1, name: "a" }],
    ["the project id 0 of a global tag", { ...rawTag, project_id: 0 }],
  ])("refuses a row with %s", (_name, row) => {
    expect(TagSchema.safeParse(row).success).toBe(false);
  });
});
