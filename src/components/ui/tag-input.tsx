import { X } from "lucide-preact";
import { useMemo, useRef, useState } from "preact/hooks";

import { normalizeSearchText } from "#frontend/lib/characters/character-search";
import {
    MAX_TAG_LENGTH,
    addTags,
    removeTag,
    splitTagText,
    tagKey,
    type TagCount,
} from "#frontend/lib/characters/tag-list";

import "./tag-input.css";

const MAX_VISIBLE_SUGGESTIONS = 6;

export type TagInputProps = {
    tags: string[];
    onChange: (tags: string[]) => void;
    /** Names the chip group and the inner text field. */
    ariaLabel: string;
    /**
     * Id of the text field. A wrapping <label> must point at it with `htmlFor`:
     * otherwise clicking the label text would activate the first chip's remove
     * button, which is the first labelable element inside it.
     */
    id?: string;
    placeholder?: string;
    /** Optional library tags with counts, used as inline suggestions. */
    suggestions?: TagCount[];
    /** Default true. False when a single value may itself contain commas. */
    commaSeparates?: boolean;
    maxTagLength?: number;
    className?: string;
};

function joinClasses(...names: Array<string | false | undefined>) {
    return names.filter(Boolean).join(" ");
}

function sameTags(left: readonly string[], right: readonly string[]) {
    return (
        left.length === right.length && left.every((tag, index) => tag === right[index])
    );
}

/**
 * Chip field for tag lists: typing Enter (or a comma when commas separate)
 * commits the draft, Backspace on an empty draft removes the last chip.
 */
export function TagInput({
    tags,
    onChange,
    ariaLabel,
    id,
    placeholder = "Add a tag and press Enter",
    suggestions,
    commaSeparates = true,
    maxTagLength = MAX_TAG_LENGTH,
    className,
}: TagInputProps) {
    const [draft, setDraft] = useState("");
    const [isFocused, setIsFocused] = useState(false);
    const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    function commitPieces(pieces: readonly string[]) {
        if (pieces.length === 0) return;
        const next = addTags(tags, pieces, { maxLength: maxTagLength });
        if (sameTags(next, tags)) return;
        onChange(next);
    }

    /** Commits the draft (if any) and clears it. */
    function commitDraft() {
        if (!draft.trim()) return;
        const pieces = splitTagText(draft, commaSeparates);
        setDraft("");
        commitPieces(pieces);
    }

    function handleChipRemove(tag: string) {
        // A blur commit may still be in flight when the click lands, so fold the
        // draft in here as well; addTags drops duplicates if it was committed.
        const base = draft.trim()
            ? addTags(tags, splitTagText(draft, commaSeparates), {
                  maxLength: maxTagLength,
              })
            : tags;
        setDraft("");
        onChange(removeTag(base, tag));
    }

    function handleAddSuggestion(tag: string) {
        setDraft("");
        setSuggestionsDismissed(false);
        commitPieces([tag]);
    }

    function handleKeyDown(event: KeyboardEvent) {
        // Never fight an IME composition: Enter there belongs to the candidate list.
        if (event.isComposing) return;

        if (event.key === "Enter") {
            event.preventDefault();
            commitDraft();
            return;
        }

        if (commaSeparates && event.key === ",") {
            event.preventDefault();
            commitDraft();
            return;
        }

        if (event.key === "Backspace" && draft === "") {
            if (tags.length === 0) return;
            event.preventDefault();
            onChange(removeTag(tags, tags[tags.length - 1]));
            return;
        }

        if (event.key === "Escape" && visibleSuggestions.length > 0) {
            setSuggestionsDismissed(true);
            event.stopPropagation();
        }
    }

    function handlePaste(event: ClipboardEvent) {
        const text = event.clipboardData?.getData("text") ?? "";
        if (!text) return;
        const separates = /[\r\n]/.test(text) || (commaSeparates && text.includes(","));
        if (!separates) return;

        event.preventDefault();
        const pieces = [
            ...splitTagText(draft, commaSeparates),
            ...splitTagText(text, commaSeparates),
        ];
        setDraft("");
        commitPieces(pieces);
    }

    function handleRootFocusOut(event: FocusEvent) {
        const next = event.relatedTarget as Node | null;
        if (next && rootRef.current?.contains(next)) return;
        commitDraft();
    }

    function handleFieldClick(event: MouseEvent) {
        const target = event.target as HTMLElement | null;
        if (target?.closest("button")) return;
        inputRef.current?.focus();
    }

    const visibleSuggestions = useMemo(() => {
        if (!suggestions?.length || !isFocused || suggestionsDismissed) return [];

        const present = new Set(tags.map(tagKey));
        const query = normalizeSearchText(draft);
        const matches: TagCount[] = [];

        for (const suggestion of suggestions) {
            if (present.has(tagKey(suggestion.tag))) continue;
            if (query && !normalizeSearchText(suggestion.tag).includes(query)) {
                continue;
            }
            matches.push(suggestion);
            if (matches.length === MAX_VISIBLE_SUGGESTIONS) break;
        }

        return matches;
    }, [draft, isFocused, suggestions, suggestionsDismissed, tags]);

    return (
        <div
            ref={rootRef}
            className={joinClasses("tag-input", className)}
            onFocusOut={handleRootFocusOut}
        >
            <div
                className="tag-input-field"
                role="group"
                aria-label={ariaLabel}
                onClick={handleFieldClick}
            >
                {tags.map((tag, index) => (
                    <span className="tag-input-chip" key={`${index}-${tag}`}>
                        <span className="tag-input-chip-label" title={tag}>
                            {tag}
                        </span>
                        <button
                            type="button"
                            className="tag-input-chip-remove"
                            aria-label={`Remove tag ${tag}`}
                            onClick={() => handleChipRemove(tag)}
                        >
                            <X size={11} aria-hidden="true" />
                        </button>
                    </span>
                ))}

                <input
                    ref={inputRef}
                    id={id}
                    className="tag-input-control"
                    type="text"
                    aria-label={ariaLabel}
                    autoComplete="off"
                    spellcheck={false}
                    placeholder={placeholder}
                    maxLength={maxTagLength}
                    value={draft}
                    onInput={(event) => {
                        setDraft(event.currentTarget.value);
                        setSuggestionsDismissed(false);
                    }}
                    onFocus={() => {
                        setIsFocused(true);
                        setSuggestionsDismissed(false);
                    }}
                    onBlur={() => setIsFocused(false)}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                />
            </div>

            {visibleSuggestions.length > 0 && (
                <div
                    className="tag-input-suggestions"
                    // Treat the row as part of the field: clicking its padding
                    // must not blur the input and commit a half-typed draft.
                    onMouseDown={(event) => event.preventDefault()}
                >
                    {visibleSuggestions.map((suggestion) => (
                        <button
                            type="button"
                            className="tag-input-suggestion"
                            key={suggestion.tag}
                            // Keep the field focused so the row stays open.
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => handleAddSuggestion(suggestion.tag)}
                        >
                            {suggestion.tag}
                            <span className="tag-input-suggestion-count">
                                {suggestion.count}
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
