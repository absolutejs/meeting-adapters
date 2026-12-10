import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings of every implementation are typebox objects", () => {
    for (const implementation of manifest.implements) {
      expect(Type.IsObject(implementation.settings)).toBe(true);
    }
  });

  test("every tool input is a typebox object or union", () => {
    for (const tool of manifest.tools ?? []) {
      expect({
        tool: tool.name,
        ok: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ tool: tool.name, ok: true });
    }
  });
});
