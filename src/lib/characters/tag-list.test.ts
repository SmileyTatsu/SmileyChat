import { describe, expect, it } from "bun:test";

import {
    addTags,
    collectTagCounts,
    normalizeTag,
    normalizeTagList,
    removeTag,
    splitTagText,
    tagKey,
} from "./tag-list";

describe("tag-list", () => {
    it("trims, collapses whitespace and cuts to the maximum length", () => {
        expect(normalizeTag("  My   Hero \n Academia ")).toBe("My Hero Academia");
        expect(normalizeTag("abcdef", 3)).toBe("abc");
        expect(normalizeTag("ab  def", 3)).toBe("ab");
    });

    it("drops empties and case-insensitive duplicates, keeping the first spelling", () => {
        expect(
            normalizeTagList([" MHA", "mha", "", "  ", "Hero", "HERO", "acid"]),
        ).toEqual(["MHA", "Hero", "acid"]);
    });

    it("keeps accents distinct", () => {
        expect(normalizeTagList(["Café", "Cafe"])).toEqual(["Café", "Cafe"]);
        expect(tagKey(" Café ")).toBe("café");
    });

    it("ignores non-string entries from untrusted data", () => {
        expect(
            normalizeTagList(["a", 3 as unknown as string, null as unknown as string]),
        ).toEqual(["a"]);
    });

    it("adds and removes tags without duplicating", () => {
        expect(addTags(["a", "b"], ["B", "c", " "])).toEqual(["a", "b", "c"]);
        expect(removeTag(["a", "Hero", "b"], " hero ")).toEqual(["a", "b"]);
    });

    it("splits text on newlines, tabs and (optionally) commas", () => {
        expect(splitTagText("a, b\nc\t d ,, ")).toEqual(["a", "b", "c", "d"]);
        expect(splitTagText("Dr., Smith\nvoid", false)).toEqual(["Dr., Smith", "void"]);
    });

    it("counts tags across lists, merging spellings and counting once per list", () => {
        const counts = collectTagCounts([
            ["Hero", "mha", "hero"],
            ["hero", "MHA"],
            undefined,
            ["Hero"],
            ["solo"],
        ]);
        expect(counts).toEqual([
            { tag: "Hero", count: 3 },
            { tag: "mha", count: 2 },
            { tag: "solo", count: 1 },
        ]);
    });
});
