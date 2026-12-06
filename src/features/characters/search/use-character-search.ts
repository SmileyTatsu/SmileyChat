import { useCallback, useMemo, useState } from "preact/hooks";

import {
    collectTagCounts,
    tagKey,
    type TagCount,
} from "#frontend/lib/characters/tag-list";
import {
    searchCharacters,
    type CharacterSearchOptions,
    type CharacterSearchResult,
    type SearchableCharacter,
} from "#frontend/lib/characters/character-search";

export type UseCharacterSearchOptions<T extends SearchableCharacter> = {
    characters: T[];
    initialQuery?: string;
    filter?: CharacterSearchOptions["filter"];
    maxResults?: number;
};

export function useCharacterSearch<T extends SearchableCharacter>({
    characters,
    initialQuery = "",
    filter = "all",
    maxResults,
}: UseCharacterSearchOptions<T>) {
    const [query, setQuery] = useState(initialQuery);
    const [activeFilter, setActiveFilter] = useState<"all" | "favorites">(
        filter ?? "all",
    );

    const [selectedTags, setSelectedTags] = useState<string[]>([]);

    const results: CharacterSearchResult<T>[] = useMemo(() => {
        return searchCharacters(characters, query, {
            filter: activeFilter,
            maxResults,
            requiredTags: selectedTags,
        });
    }, [characters, query, activeFilter, maxResults, selectedTags]);

    // Facet counts come from the current results, so adding an unselected tag
    // yields exactly that many characters. Selected tags always stay listed.
    const tagCounts: TagCount[] = useMemo(() => {
        const counts = collectTagCounts(results.map((result) => result.item.tags));
        const selectedKeys = new Set(selectedTags.map(tagKey));
        const selected = selectedTags.map((tag) => ({
            tag,
            count: counts.find((entry) => tagKey(entry.tag) === tagKey(tag))?.count ?? 0,
        }));

        return [
            ...selected,
            ...counts.filter((entry) => !selectedKeys.has(tagKey(entry.tag))),
        ];
    }, [results, selectedTags]);

    const toggleTag = useCallback((tag: string) => {
        setSelectedTags((current) =>
            current.some((item) => tagKey(item) === tagKey(tag))
                ? current.filter((item) => tagKey(item) !== tagKey(tag))
                : [...current, tag],
        );
    }, []);

    // A changed result set must never retain an index from the previous query/list.
    const [selection, setSelection] = useState({ results, index: 0 });
    const activeIndex = selection.results === results ? selection.index : 0;
    const setActiveIndex = (index: number) => setSelection({ results, index });

    const handleKeyDown = useCallback(
        (
            event: KeyboardEvent,
            options?: {
                onSelect?: (item: T) => void;
                onDismiss?: () => void;
            },
        ) => {
            if (
                event.isComposing ||
                event.defaultPrevented ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey
            )
                return;
            if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex(results.length ? (activeIndex + 1) % results.length : 0);
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex(
                    results.length
                        ? (activeIndex - 1 + results.length) % results.length
                        : 0,
                );
            } else if (event.key === "Enter") {
                event.preventDefault();
                if (results[activeIndex]) {
                    options?.onSelect?.(results[activeIndex].item);
                }
            } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                options?.onDismiss?.();
            }
        },
        [results, activeIndex],
    );

    return {
        query,
        setQuery,
        activeFilter,
        setActiveFilter,
        selectedTags,
        tagCounts,
        toggleTag,
        clearTags: () => setSelectedTags([]),
        activeIndex,
        setActiveIndex,
        results,
        handleKeyDown,
        clearQuery: () => setQuery(""),
    };
}
