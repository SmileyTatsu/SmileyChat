export const MAX_TAG_LENGTH = 120;

export type TagCount = { tag: string; count: number };

export type TagListOptions = {
    /** Longest tag kept; longer text is cut. Defaults to {@link MAX_TAG_LENGTH}. */
    maxLength?: number;
};

/** Collapses inner whitespace, trims and cuts to the maximum length. */
export function normalizeTag(tag: string, maxLength = MAX_TAG_LENGTH): string {
    return tag.replace(/\s+/g, " ").trim().slice(0, maxLength).trim();
}

/** Case-insensitive identity of a tag. Accents are kept: "Café" and "Cafe" differ. */
export function tagKey(tag: string): string {
    return normalizeTag(tag, Number.MAX_SAFE_INTEGER).toLocaleLowerCase();
}

/**
 * Trims every tag, drops empty ones and removes case-insensitive duplicates,
 * keeping the first spelling and the original order.
 */
export function normalizeTagList(
    tags: readonly string[],
    options: TagListOptions = {},
): string[] {
    const maxLength = options.maxLength ?? MAX_TAG_LENGTH;
    const seen = new Set<string>();
    const result: string[] = [];

    for (const raw of tags) {
        if (typeof raw !== "string") continue;
        const tag = normalizeTag(raw, maxLength);
        if (!tag) continue;
        const key = tag.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(tag);
    }

    return result;
}

/** Appends tags to an existing list through {@link normalizeTagList}. */
export function addTags(
    existing: readonly string[],
    incoming: readonly string[],
    options: TagListOptions = {},
): string[] {
    return normalizeTagList([...existing, ...incoming], options);
}

/** Case-insensitive removal of one tag. */
export function removeTag(existing: readonly string[], tag: string): string[] {
    const key = tagKey(tag);
    return existing.filter((item) => tagKey(item) !== key);
}

/**
 * Splits pasted or typed text into raw tags. Newlines and tabs always separate;
 * commas separate unless `commaSeparates` is false (keys that may contain commas).
 */
export function splitTagText(text: string, commaSeparates = true): string[] {
    return text
        .split(commaSeparates ? /[\r\n\t,]+/ : /[\r\n\t]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

/**
 * Counts tags across several lists, merging spellings case-insensitively. The
 * displayed spelling is the most common one. Sorted by count, then alphabetically.
 */
export function collectTagCounts(
    lists: Iterable<readonly string[] | undefined>,
): TagCount[] {
    const entries = new Map<string, { count: number; spellings: Map<string, number> }>();

    for (const list of lists) {
        if (!list) continue;
        // A tag counts once per character even if its list repeats it.
        for (const tag of normalizeTagList(list)) {
            const key = tag.toLocaleLowerCase();
            const entry = entries.get(key) ?? { count: 0, spellings: new Map() };
            entry.count += 1;
            entry.spellings.set(tag, (entry.spellings.get(tag) ?? 0) + 1);
            entries.set(key, entry);
        }
    }

    return [...entries.values()]
        .map(({ count, spellings }) => {
            const [tag] = [...spellings.entries()].sort((a, b) => b[1] - a[1])[0];
            return { tag, count };
        })
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
