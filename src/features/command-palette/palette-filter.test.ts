import { describe, expect, it } from "bun:test";

import { filterItems, scoreItem, type PaletteItem } from "./palette-filter";

function action(label: string, hint?: string): PaletteItem {
    return {
        id: `action:${label}`,
        group: "Actions",
        label,
        hint,
        icon: "action",
        run: () => {},
    };
}

function character(
    id: string,
    label: string,
    tagline?: string,
    tags?: string[],
): PaletteItem {
    return {
        id: `character:${id}`,
        group: "Characters",
        label,
        hint: tagline,
        tags,
        icon: "character",
        run: () => {},
    };
}

function chat(id: string, label: string, hint?: string): PaletteItem {
    return {
        id: `chat:${id}`,
        group: "Chats",
        label,
        hint,
        icon: "chat",
        run: () => {},
    };
}

function ids(items: PaletteItem[]) {
    return items.map((item) => item.id);
}

describe("filterItems", () => {
    const characters = [
        character("luna", "Luna", "Moon priestess", ["fantasy", "royal"]),
        character("solaris", "Solaris Knight", "Sun warrior", ["sci-fi"]),
        character("mira", "Mira Vale", "Street detective", ["noir"]),
    ];

    const chats = [
        chat("cafe", "Café Noir", "Luna · 12 messages"),
        chat("night", "The Long Night", "Mira Vale · 4 messages"),
    ];

    it("matches multiple words in any order through character tags", () => {
        const results = filterItems([...characters, ...chats], "royal fantasy");

        expect(ids(results)).toContain("character:luna");
        expect(ids(results)).not.toContain("character:solaris");
    });

    it("filters characters by #tag", () => {
        const results = filterItems([...characters, ...chats], "#fantasy");

        expect(ids(results)).toContain("character:luna");
        expect(ids(results)).not.toContain("character:mira");
    });

    it("matches chats without accents", () => {
        const results = filterItems([...characters, ...chats], "cafe");

        expect(ids(results)).toContain("chat:cafe");
    });

    it("keeps the default layout for an empty query", () => {
        const items = [
            ...Array.from({ length: 8 }, (_, index) =>
                character(`${index}`, `Character ${index}`),
            ),
            ...Array.from({ length: 8 }, (_, index) => chat(`${index}`, `Chat ${index}`)),
            action("New chat"),
            action("Open options"),
        ];

        const results = filterItems(items, "   ");

        expect(ids(results).slice(0, 2)).toEqual([
            "action:New chat",
            "action:Open options",
        ]);
        expect(results.filter((item) => item.group === "Characters")).toHaveLength(6);
        expect(results.filter((item) => item.group === "Chats")).toHaveLength(6);
        expect(results[2].id).toBe("character:0");
        expect(results[8].id).toBe("chat:0");
    });

    it("caps every group at six results", () => {
        const items = [
            ...Array.from({ length: 8 }, (_, index) =>
                character(`${index}`, `Hero ${index}`, undefined, ["fantasy"]),
            ),
            ...Array.from({ length: 8 }, (_, index) =>
                chat(`${index}`, `Fantasy log ${index}`),
            ),
        ];

        const results = filterItems(items, "fantasy");

        expect(results.filter((item) => item.group === "Characters")).toHaveLength(6);
        expect(results.filter((item) => item.group === "Chats")).toHaveLength(6);
    });

    it("shows matched tags in the hint", () => {
        const results = filterItems([...characters, ...chats], "#fantasy");
        const luna = results.find((item) => item.id === "character:luna");

        expect(luna?.hint).toBe("Moon priestess · #fantasy");
    });

    it("shows only the tag when the tagline is empty", () => {
        const items = [character("ghost", "Ghost", undefined, ["horror"])];
        const results = filterItems(items, "horror");

        expect(results[0]?.hint).toBe("#horror");
    });

    it("matches actions by multi-word search terms", () => {
        const results = filterItems(
            [action("Open options", "Connections, presets, personas…")],
            "personas presets",
        );

        expect(ids(results)).toEqual(["action:Open options"]);
    });

    it("scores label matches above hint-only matches", () => {
        const item = action("Open options");

        expect(scoreItem(item, "Open")).toBe(80);
        expect(scoreItem(item, "ptions")).toBe(40);
        expect(scoreItem(item, "missing")).toBe(0);
    });
});
