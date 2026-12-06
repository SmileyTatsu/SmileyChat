import {
    matchesSearchTerms,
    searchCharacters,
    type SearchableCharacter,
} from "#frontend/lib/characters/character-search";

export type PaletteItem = {
    id: string;
    group: "Actions" | "Characters" | "Chats";
    label: string;
    hint?: string;
    /** Character tags, searched alongside the label and hint. */
    tags?: string[];
    icon: "chat" | "character" | "action" | "panel" | "settings";
    run: () => void;
};

export const maxResultsPerGroup = 6;

/**
 * Ranks the palette entries for a search box value. An empty query keeps the
 * default layout (all actions, then the first characters and chats). A filled
 * query matches every word in any order and ignores accents: characters are
 * scored by `searchCharacters` (name, tagline and tags), everything else by the
 * label/hint tiers below. Results stay ordered by score, capped per group.
 */
export function filterItems(items: PaletteItem[], query: string): PaletteItem[] {
    const needle = query.trim();

    if (!needle) {
        return [
            ...items.filter((item) => item.group === "Actions"),
            ...items
                .filter((item) => item.group === "Characters")
                .slice(0, maxResultsPerGroup),
            ...items
                .filter((item) => item.group === "Chats")
                .slice(0, maxResultsPerGroup),
        ];
    }

    const characterMatches = rankCharacters(items, needle);

    const scored = items
        .map((item, index) => {
            if (item.group === "Characters") {
                const match = characterMatches.get(item.id);
                if (!match) return undefined;

                return {
                    item: withMatchedTagsHint(item, match.matchedTags),
                    index,
                    score: toPaletteScore(match.score),
                };
            }

            const score =
                scoreItem(item, needle) ||
                (matchesSearchTerms(`${item.label} ${item.hint ?? ""}`, needle) ? 10 : 0);

            return score > 0 ? { item, index, score } : undefined;
        })
        .filter((entry): entry is { item: PaletteItem; index: number; score: number } =>
            Boolean(entry),
        )
        .sort((a, b) => b.score - a.score || a.index - b.index);

    const counts: Record<string, number> = {};

    return scored
        .filter(({ item }) => {
            counts[item.group] = (counts[item.group] ?? 0) + 1;
            return counts[item.group] <= maxResultsPerGroup;
        })
        .map(({ item }) => item);
}

/**
 * Maps character search scores onto the 10..100 band used by `scoreItem`, so
 * characters, chats and actions stay interleaved by relevance instead of every
 * character jumping above every chat.
 */
function toPaletteScore(score: number) {
    return Math.min(100, Math.max(10, Math.round(score / 10)));
}

function rankCharacters(items: PaletteItem[], query: string) {
    type Candidate = SearchableCharacter & { paletteItem: PaletteItem };
    const candidates = items
        .filter((item) => item.group === "Characters")
        .map<Candidate>((item) => ({
            id: item.id,
            name: item.label,
            tagline: item.hint,
            tags: item.tags,
            paletteItem: item,
        }));

    const matches = new Map<string, { score: number; matchedTags: string[] }>();

    for (const result of searchCharacters(candidates, query)) {
        matches.set(result.item.paletteItem.id, {
            score: result.score,
            matchedTags: result.matchedTags,
        });
    }

    return matches;
}

/**
 * Shows why a character matched: the tagline plus up to three matched tags, so
 * a tag-only hit is visible in the subtitle.
 */
function withMatchedTagsHint(item: PaletteItem, matchedTags: string[]) {
    if (!matchedTags.length) return item;

    const tags = matchedTags
        .slice(0, 3)
        .map((tag) => `#${tag}`)
        .join(" ");
    const hint = [item.hint?.trim(), tags].filter(Boolean).join(" · ");

    return { ...item, hint };
}

export function scoreItem(item: PaletteItem, query: string) {
    const needle = query.trim().toLowerCase();
    const label = item.label.toLowerCase();
    const hint = (item.hint ?? "").toLowerCase();

    if (!needle) return 0;

    if (label === needle) return 100;
    if (label.startsWith(needle)) return 80;

    const wordStart = label.split(/[\s\-–—:·]+/).some((word) => word.startsWith(needle));
    if (wordStart) return 60;
    if (label.includes(needle)) return 40;
    if (hint.includes(needle)) return 20;

    return 0;
}
