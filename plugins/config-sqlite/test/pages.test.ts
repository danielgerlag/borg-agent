import { describe, expect, it, vi } from "vitest";
import { SqliteConfigStore } from "../src/main";

describe("SQLite plugin store", () => {
  it("reads only the requested prefix and page, ordered by UTF-8 key", async () => {
    const store = new SqliteConfigStore(":memory:");
    try {
      const prefix = "x%_/";
      await store.applyStoreTransaction("one",
        ["xabc/", "x%_/😀", "x%_/a", "x%_/", "x%_/𐀀", "x%_/中", "x%_0"].map((key) => ({
          type: "set", key, value: { key },
        })),
      );
      await store.applyStoreTransaction("two", [{ type: "set", key: "x%_/b", value: 0 }]);
      const parse = vi.spyOn(JSON, "parse");
      const first = await store.listStore("one", prefix, { limit: 2 });
      const reads = parse.mock.calls.length;
      parse.mockRestore();
      expect(reads).toBe(2);
      expect(first.map(({ key }) => key)).toEqual([prefix, "x%_/a"]);
      const last = await store.listStore("one", prefix, { limit: 4, after: first[1]!.key });
      expect(last.map(({ key }) => key)).toEqual(["x%_/中", "x%_/𐀀", "x%_/😀"]);
      expect(await store.listStore("one", "")).toHaveLength(7);
      expect(await store.listStore("one", "x%_/")).toHaveLength(5);
    } finally {
      store.close();
    }
  });
});
