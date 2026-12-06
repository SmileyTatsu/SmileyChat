import { matchesSearchTerms } from "#frontend/lib/characters/character-search";
import type { ChatSummary } from "#frontend/types";

export function formatChatCount(count: number) {
    return `${count} saved chat${count === 1 ? "" : "s"}`;
}

export function normalizeFilterText(value: string) {
    return value.trim().toLocaleLowerCase();
}

export type ChatFilterParts = {
    title: string;
    meta: string;
    characterName: string;
    tags: string[];
};

/**
 * Matches a chat against the sidebar filter box: every word must appear in the
 * title, metadata, character name or character tags, in any order, ignoring
 * accents. `#tag` / `tag:tag` tokens work too.
 */
export function chatMatchesFilter(parts: ChatFilterParts, query: string) {
    return matchesSearchTerms(
        [parts.title, parts.meta, parts.characterName, ...parts.tags].join(" "),
        query,
    );
}

export function hasDraggedFiles(event: DragEvent) {
    return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

export function isCharacterCardFile(file: File) {
    const name = file.name.toLowerCase();

    return (
        name.endsWith(".json") ||
        name.endsWith(".png") ||
        file.type === "application/json" ||
        file.type === "image/png"
    );
}

export function formatChatMeta(chat: ChatSummary) {
    const messageCount = `${chat.messageCount} message${
        chat.messageCount === 1 ? "" : "s"
    }`;
    const lastMessage = formatLastMessageTime(
        chat.lastInteractionAt ?? chat.lastMessageAt,
    );

    return lastMessage ? `${messageCount} - ${lastMessage}` : messageCount;
}

function formatLastMessageTime(value: string | undefined) {
    if (!value) {
        return "";
    }

    const date = new Date(value);

    if (!Number.isFinite(date.getTime())) {
        return "";
    }

    const now = new Date();
    const time = date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
    });

    if (date.toDateString() === now.toDateString()) {
        return `Last today ${time}`;
    }

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);

    if (date.toDateString() === yesterday.toDateString()) {
        return `Last yesterday ${time}`;
    }

    return `Last ${date.toLocaleDateString()} ${time}`;
}
