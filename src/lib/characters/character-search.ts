import { tagKey } from "./tag-list";

export type MatchRange = [number, number];

export interface SearchableCharacter {
    id: string;
    name: string;
    tagline?: string;
    tags?: string[];
    isFavorite?: boolean;
    updatedAt?: string;
    avatar?: { path?: string; type?: string };
}

export interface CharacterSearchResult<
    T extends SearchableCharacter = SearchableCharacter,
> {
    item: T;
    score: number;
    nameMatches: MatchRange[];
    taglineMatches: MatchRange[];
    /** Strongest matching tag, kept for callers that show a single badge. */
    matchedTag?: string;
    /** Every tag matched by the query, best match first. */
    matchedTags: string[];
}

export interface CharacterSearchOptions {
    filter?: "all" | "favorites";
    maxResults?: number;
    /** Tags the character must have (case-insensitive, all of them). */
    requiredTags?: string[];
}

export interface HighlightSegment {
    text: string;
    isMatch: boolean;
}

/**
 * Normalizes text for search: strips accents/diacritics, lowercases, and trims.
 */
export function normalizeSearchText(text: string): string {
    return text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .trim();
}

/** Keep normalized UTF-16 offsets aligned with the original display text. */
function searchTextWithOffsets(text: string) {
    return {
        normalized: normalizeSearchText(text),
        originalRanges: (ranges: MatchRange[]) => originalSearchRanges(text, ranges),
    };
}

function originalSearchRanges(text: string, ranges: MatchRange[]): MatchRange[] {
    // Only allocate offset maps for fields that actually need highlighting.
    if (!ranges.length) return [];
    const offsets: MatchRange[] = [];
    let normalized = "";
    let offset = 0;
    for (const character of text) {
        const value = character
            .normalize("NFD")
            .replace(/\p{Diacritic}/gu, "")
            .toLowerCase();
        if (!value && offsets.length) {
            offsets[offsets.length - 1][1] = offset + character.length;
        }
        for (let i = 0; i < value.length; i++) {
            offsets.push([offset, offset + character.length]);
        }
        normalized += value;
        offset += character.length;
    }
    const leadingSpace = normalized.length - normalized.trimStart().length;
    return ranges.map(([start, end]) => [
        offsets[start + leadingSpace][0],
        offsets[end - 1 + leadingSpace][1],
    ]);
}

/**
 * Splits original text into segments indicating whether each part matched the search query.
 */
export function highlightText(text: string, ranges: MatchRange[]): HighlightSegment[] {
    if (!ranges.length || !text) {
        return [{ text, isMatch: false }];
    }

    // Merge and sort ranges
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const merged: MatchRange[] = [];
    for (const [start, end] of sorted) {
        if (start >= end) continue;
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) {
            last[1] = Math.max(last[1], end);
        } else {
            merged.push([start, end]);
        }
    }

    const segments: HighlightSegment[] = [];
    let currentIndex = 0;

    for (const [start, end] of merged) {
        const clampedStart = Math.max(0, Math.min(start, text.length));
        const clampedEnd = Math.max(0, Math.min(end, text.length));

        if (clampedStart > currentIndex) {
            segments.push({
                text: text.slice(currentIndex, clampedStart),
                isMatch: false,
            });
        }

        if (clampedEnd > clampedStart) {
            segments.push({
                text: text.slice(clampedStart, clampedEnd),
                isMatch: true,
            });
        }

        currentIndex = Math.max(currentIndex, clampedEnd);
    }

    if (currentIndex < text.length) {
        segments.push({
            text: text.slice(currentIndex),
            isMatch: false,
        });
    }

    return segments.filter((segment) => segment.text.length > 0);
}

/**
 * Finds fuzzy subsequence match indices of query inside target.
 * Returns array of matching indices in target, or null if not matched.
 */
function findFuzzyMatch(
    normalizedTarget: string,
    normalizedQuery: string,
): number[] | null {
    const indices: number[] = [];
    let targetIndex = 0;

    for (let queryIndex = 0; queryIndex < normalizedQuery.length; queryIndex++) {
        const queryChar = normalizedQuery[queryIndex];
        const found = normalizedTarget.indexOf(queryChar, targetIndex);

        if (found === -1) {
            return null;
        }

        indices.push(found);
        targetIndex = found + 1;
    }

    return indices;
}

/**
 * Converts single indices into contiguous [start, end] ranges.
 */
function indicesToRanges(indices: number[]): MatchRange[] {
    if (!indices.length) return [];
    const ranges: MatchRange[] = [];
    let start = indices[0];
    let prev = indices[0];

    for (let i = 1; i < indices.length; i++) {
        const curr = indices[i];
        if (curr === prev + 1) {
            prev = curr;
        } else {
            ranges.push([start, prev + 1]);
            start = curr;
            prev = curr;
        }
    }
    ranges.push([start, prev + 1]);
    return ranges;
}

/**
 * Generates acronym from words in text.
 */
function getAcronymData(normalizedText: string): {
    acronym: string;
    wordIndices: number[];
} {
    const words = normalizedText.split(/[\s_-]+/);
    let acronym = "";
    const wordIndices: number[] = [];
    let searchFrom = 0;

    for (const word of words) {
        if (!word) continue;
        const index = normalizedText.indexOf(word, searchFrom);
        if (index !== -1) {
            acronym += word[0];
            wordIndices.push(index);
            searchFrom = index + word.length;
        }
    }

    return { acronym, wordIndices };
}

export interface ParsedSearchQuery {
    /** Normalized free-text words. Every word must match some searchable field. */
    terms: string[];
    /** Normalized tag filters written as `tag:x`, `#x` or `tag:"two words"`. */
    tags: string[];
}

// A quoted phrase (optionally prefixed with tag: or #) or a run without spaces/commas.
const SEARCH_TOKEN_PATTERN = /(?:tag:|#)?"[^"]*"|[^\s,]+/giu;
const TAG_PREFIX_PATTERN = /^(?:tag:|#)/i;

/**
 * Splits a search box value into words and tag filters. Whitespace and commas
 * separate words, quotes keep a phrase together, and words match in any order.
 */
export function parseSearchQuery(query: string): ParsedSearchQuery {
    const terms: string[] = [];
    const tags: string[] = [];

    for (const [token] of query.matchAll(SEARCH_TOKEN_PATTERN)) {
        const isTag = TAG_PREFIX_PATTERN.test(token);
        const value = normalizeSearchText(
            token.replace(TAG_PREFIX_PATTERN, "").replace(/"/g, ""),
        ).replace(/\s+/g, " ");

        if (!value) continue;
        (isTag ? tags : terms).push(value);
    }

    return { terms, tags };
}

/**
 * True when every word of the query appears somewhere in the haystack. Tag
 * filters (`#x`, `tag:x`) count as plain words so the haystack can include tags.
 */
export function matchesSearchTerms(haystack: string, query: string): boolean {
    const { terms, tags } = parseSearchQuery(query);
    const words = [...terms, ...tags];

    if (!words.length) return true;

    const normalizedHaystack = normalizeSearchText(haystack);
    return words.every((word) => normalizedHaystack.includes(word));
}

interface TagEntry {
    tag: string;
    normalized: string;
}

interface TagHit {
    tag: string;
    score: number;
}

interface TermScore {
    score: number;
    nameMatches: MatchRange[];
    taglineMatches: MatchRange[];
    tagHits: TagHit[];
}

type SearchText = ReturnType<typeof searchTextWithOffsets>;

function scoreTagText(
    normalizedTag: string,
    normalizedTerm: string,
    allowSubstring: boolean,
) {
    if (normalizedTag === normalizedTerm) return 700;
    if (normalizedTag.startsWith(normalizedTerm)) return 550;
    return allowSubstring && normalizedTag.includes(normalizedTerm) ? 350 : 0;
}

function scoreTagFilter(tags: TagEntry[], filter: string): TermScore {
    const tagHits: TagHit[] = [];

    // A filter is "whole tag", "tag prefix" or "a word of the tag", never mid-word.
    const wordStart = new RegExp(`(?:^|[\\s_-])${escapeRegex(filter)}`);

    for (const { tag, normalized } of tags) {
        let score = scoreTagText(normalized, filter, false);
        if (score === 0 && wordStart.test(normalized)) score = 450;
        if (score > 0) tagHits.push({ tag, score });
    }

    return {
        score: Math.max(0, ...tagHits.map((hit) => hit.score)),
        nameMatches: [],
        taglineMatches: [],
        tagHits,
    };
}

/** Scores one word against the name, tagline and tags of a single character. */
function scoreTerm(
    name: SearchText,
    tagline: SearchText,
    tags: TagEntry[],
    term: string,
    allowFuzzy: boolean,
): TermScore {
    const normalizedName = name.normalized;
    const normalizedTagline = tagline.normalized;

    let score = 0;
    let nameMatches: MatchRange[] = [];
    let taglineMatches: MatchRange[] = [];

    // 1. Exact name match
    if (normalizedName === term) {
        score = 1000;
        nameMatches = [[0, normalizedName.length]];
    }
    // 2. Prefix name match
    else if (normalizedName.startsWith(term)) {
        const coverageRatio = term.length / Math.max(1, normalizedName.length);
        score = 800 + Math.round(coverageRatio * 100);
        nameMatches = [[0, term.length]];
    }
    // 3. Word-boundary name match
    else {
        const wordRegex = new RegExp(`(?:^|[\\s_-])${escapeRegex(term)}`, "i");
        const wordMatch = wordRegex.exec(normalizedName);
        if (wordMatch) {
            const matchOffset = wordMatch.index + (wordMatch[0].length - term.length);
            score = 650 - Math.min(50, matchOffset * 2);
            nameMatches = [[matchOffset, matchOffset + term.length]];
        }
    }

    // 4. Acronym match (e.g. "SM" for "Sailor Moon")
    if (score === 0 && term.length >= 2) {
        const { acronym, wordIndices } = getAcronymData(normalizedName);
        const acronymIndex = acronym.indexOf(term);
        if (acronymIndex !== -1) {
            score = 500;
            nameMatches = [];
            for (let i = 0; i < term.length; i++) {
                const wordIdx = wordIndices[acronymIndex + i];
                if (wordIdx !== undefined) {
                    nameMatches.push([wordIdx, wordIdx + 1]);
                }
            }
        }
    }

    // 5. Substring match in name
    if (score === 0) {
        const subIndex = normalizedName.indexOf(term);
        if (subIndex !== -1) {
            score = 400 - Math.min(100, subIndex * 5);
            nameMatches = [[subIndex, subIndex + term.length]];
        }
    }

    // 6. Fuzzy subsequence match in name (only when nothing matched without it)
    if (score === 0 && allowFuzzy) {
        const fuzzyIndices = findFuzzyMatch(normalizedName, term);
        if (fuzzyIndices) {
            const totalSpan = fuzzyIndices[fuzzyIndices.length - 1] - fuzzyIndices[0] + 1;
            const penalty = (totalSpan - term.length) * 8 + fuzzyIndices[0] * 3;
            score = Math.max(180, 280 - penalty);
            nameMatches = indicesToRanges(fuzzyIndices);
        }
    }

    // 7. Tagline matches
    if (normalizedTagline) {
        const tagSubIndex = normalizedTagline.indexOf(term);
        if (tagSubIndex !== -1) {
            const tagScore = 150 - Math.min(50, tagSubIndex * 2);
            taglineMatches = [[tagSubIndex, tagSubIndex + term.length]];
            if (score > 0) {
                score += 50; // Boost if matched both name and tagline
            } else {
                score = tagScore;
            }
        }
    }

    // 8. Tags
    const tagHits: TagHit[] = [];
    for (const { tag, normalized } of tags) {
        const tagScore = scoreTagText(normalized, term, true);
        if (tagScore > 0) tagHits.push({ tag, score: tagScore });
    }
    const bestTagScore = Math.max(0, ...tagHits.map((hit) => hit.score));
    if (bestTagScore > 0) {
        // A word found in the name/tagline and in a tag is a stronger match.
        score = score > 0 ? Math.max(score, bestTagScore) + 40 : bestTagScore;
    }

    return { score, nameMatches, taglineMatches, tagHits };
}

function runSearch<T extends SearchableCharacter>(
    candidates: T[],
    parsed: ParsedSearchQuery,
    allowFuzzy: boolean,
): CharacterSearchResult<T>[] {
    const results: CharacterSearchResult<T>[] = [];

    for (const item of candidates) {
        const nameText = searchTextWithOffsets(item.name ?? "");
        const taglineText = searchTextWithOffsets(item.tagline ?? "");
        const tagEntries: TagEntry[] = Array.isArray(item.tags)
            ? item.tags.map((tag) => ({ tag, normalized: normalizeSearchText(tag) }))
            : [];

        let score = 0;
        const nameMatches: MatchRange[] = [];
        const taglineMatches: MatchRange[] = [];
        const tagScores = new Map<string, number>();
        let matchesEveryWord = true;

        const parts = [
            ...parsed.terms.map((term) =>
                scoreTerm(nameText, taglineText, tagEntries, term, allowFuzzy),
            ),
            ...parsed.tags.map((filter) => scoreTagFilter(tagEntries, filter)),
        ];

        for (const part of parts) {
            if (part.score <= 0) {
                matchesEveryWord = false;
                break;
            }
            score += part.score;
            nameMatches.push(...part.nameMatches);
            taglineMatches.push(...part.taglineMatches);
            for (const hit of part.tagHits) {
                tagScores.set(hit.tag, Math.max(tagScores.get(hit.tag) ?? 0, hit.score));
            }
        }

        if (!matchesEveryWord || score <= 0) continue;

        if (item.isFavorite) {
            score += 30;
        }
        if (item.updatedAt) {
            const timestamp = new Date(item.updatedAt).getTime();
            if (!Number.isNaN(timestamp)) {
                score += Math.min(10, Math.max(0, timestamp / 1e13));
            }
        }

        const matchedTags = [...tagScores.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([tag]) => tag);

        results.push({
            item,
            score,
            nameMatches: nameText.originalRanges(nameMatches),
            taglineMatches: taglineText.originalRanges(taglineMatches),
            matchedTags,
            ...(matchedTags.length ? { matchedTag: matchedTags[0] } : {}),
        });
    }

    return results;
}

/**
 * Searches and ranks a list of characters. Words match in any order across the
 * name, tagline and tags; `tag:x` / `#x` filter by tag. Fuzzy matching only runs
 * when nothing matched without it, so it fixes typos without adding noise.
 */
export function searchCharacters<T extends SearchableCharacter>(
    characters: T[],
    query: string,
    options: CharacterSearchOptions = {},
): CharacterSearchResult<T>[] {
    const { filter = "all", maxResults, requiredTags = [] } = options;
    const parsed = parseSearchQuery(query);
    const requiredKeys = requiredTags.map(tagKey);

    let candidateList =
        filter === "favorites"
            ? characters.filter((character) => Boolean(character.isFavorite))
            : characters;

    if (requiredKeys.length) {
        candidateList = candidateList.filter((character) => {
            const keys = new Set((character.tags ?? []).map(tagKey));
            return requiredKeys.every((key) => keys.has(key));
        });
    }

    const limit = <R>(list: R[]) =>
        maxResults === undefined ? list : list.slice(0, Math.max(0, maxResults));

    // Fast path: no words or tag filters returns the sorted candidate list
    if (!parsed.terms.length && !parsed.tags.length) {
        const results: CharacterSearchResult<T>[] = candidateList.map((item) => {
            let score = 100;
            if (item.isFavorite) score += 50;
            if (item.updatedAt) {
                const timestamp = new Date(item.updatedAt).getTime();
                if (!Number.isNaN(timestamp)) {
                    score += Math.min(20, Math.max(0, timestamp / 1e12));
                }
            }
            return {
                item,
                score,
                nameMatches: [],
                taglineMatches: [],
                matchedTags: [],
            };
        });

        results.sort((a, b) => b.score - a.score);
        return limit(results);
    }

    let results = runSearch(candidateList, parsed, false);
    if (!results.length && parsed.terms.length) {
        results = runSearch(candidateList, parsed, true);
    }

    // Sort highest score first; ties broken by name ascending
    results.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.item.name.localeCompare(b.item.name);
    });

    return limit(results);
}

function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
