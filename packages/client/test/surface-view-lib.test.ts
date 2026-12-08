import { expect, test } from "bun:test";
import { viewRefsOf } from "../src/lib/surface-view";

test("meta.views keeps each known view, a task only with its number", () => {
  const meta = {
    views: [
      { kind: "board", id: "org-1" },
      { kind: "task", id: "task-1", number: 12 },
      { kind: "task", id: "task-2" },
      { kind: "screen", id: "agent-1" },
      { kind: "map", id: "x" },
      { kind: "board" },
      null,
    ],
  };
  expect(viewRefsOf(meta)).toEqual([
    { kind: "board", id: "org-1" },
    { kind: "task", id: "task-1", number: 12 },
    { kind: "screen", id: "agent-1" },
  ]);
  expect(viewRefsOf({})).toEqual([]);
  expect(viewRefsOf({ views: "board" })).toEqual([]);
  expect(viewRefsOf(null)).toEqual([]);
});
