import { describe, expect, it } from "bun:test";

import { chatMatchesFilter, type ChatFilterParts } from "./sidebar-helpers";

function parts(overrides: Partial<ChatFilterParts> = {}): ChatFilterParts {
    return {
        title: "",
        meta: "",
        characterName: "",
        tags: [],
        ...overrides,
    };
}

describe("chatMatchesFilter", () => {
    it("matches every word in any order", () => {
        const chat = parts({
            title: "The Long Night",
            meta: "4 messages",
            characterName: "Luna",
        });

        expect(chatMatchesFilter(chat, "night luna")).toBe(true);
        expect(chatMatchesFilter(chat, "luna night")).toBe(true);
    });

    it("matches character tags", () => {
        const chat = parts({
            title: "Chapter One",
            characterName: "Luna",
            tags: ["fantasy", "Royal Court"],
        });

        expect(chatMatchesFilter(chat, "fantasy")).toBe(true);
        expect(chatMatchesFilter(chat, "#royal")).toBe(true);
        expect(chatMatchesFilter(chat, "tag:court")).toBe(true);
        expect(chatMatchesFilter(chat, "sci-fi")).toBe(false);
    });

    it("ignores accents and case", () => {
        const chat = parts({ title: "Café Noir", characterName: "Zoë" });

        expect(chatMatchesFilter(chat, "CAFE")).toBe(true);
        expect(chatMatchesFilter(chat, "zoe noir")).toBe(true);
    });

    it("matches everything for an empty query", () => {
        const chat = parts({ title: "Anything" });

        expect(chatMatchesFilter(chat, "")).toBe(true);
        expect(chatMatchesFilter(chat, "   ")).toBe(true);
    });

    it("requires every word to match", () => {
        const chat = parts({ title: "Quiet morning", characterName: "Mira" });

        expect(chatMatchesFilter(chat, "quiet missing")).toBe(false);
    });
});
