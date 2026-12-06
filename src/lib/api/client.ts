import type {
    CharacterSummaryCollection,
    ChatAttachment,
    ChatSession,
    ChatSummary,
    ChatSummaryCollection,
    PersonaSummaryCollection,
    SmileyCharacter,
    SmileyPersona,
} from "#frontend/types";
import type { TavernCardDataV2 } from "../characters/types";
import type { ChatMetadata } from "../chats/types";
import { isAbortError } from "../common/abort";

import type { ConnectionSecrets, ConnectionSettings } from "../connections/config";
import type { PluginGrantsPayload } from "../plugins/grants";
import type {
    PluginCapabilityProvision,
    PluginCapabilityRequirement,
    RequirementState,
} from "../plugins/capabilities";
import type { PluginProfile, PluginProfilesState } from "../plugins/profiles";
import type { PluginCategory, PluginManifest } from "../plugins/types";
import type { AppPreferences } from "../preferences/types";
import type { PresetCollection } from "../presets/types";
import type {
    Lorebook,
    LorebookCollection,
    LorebookImportResult,
    LorebookEntry,
} from "../lorebooks/types";
import type { CustomInstructTemplate } from "../instruct";

const csrfHeaderName = "x-smileychat-csrf";
const csrfMagicHeaderName = "x-smileychat-csrf-magic";
const csrfMagicValue = "1";
const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const defaultApiBasePath = "/api";
const MAX_KEEPALIVE_BODY_BYTES = 60_000;

export const localApiErrorEventName = "smileychat:local-api-error";

/** Fired once when a request cannot reach the local server at all. */
export const localApiUnreachableEventName = "smileychat:local-api-unreachable";
/** Fired once when the local server answers again. */
export const localApiReachableEventName = "smileychat:local-api-reachable";

let csrfToken: string | undefined;
let serverReachable: boolean | undefined;
const lorebookCache = new Map<string, Promise<Lorebook>>();

export function localApiPath(path: string) {
    if (/^https?:\/\//i.test(path)) {
        return path;
    }

    const basePath = normalizeApiBasePath(import.meta.env.VITE_SMILEYCHAT_API_BASE_PATH);
    const relativePath = path.startsWith(defaultApiBasePath)
        ? path.slice(defaultApiBasePath.length)
        : path;

    return `${basePath}${relativePath.startsWith("/") ? relativePath : `/${relativePath}`}`;
}

export async function localApiFetch(path: string, init: RequestInit = {}) {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const url = localApiPath(path);

    if (unsafeMethods.has(method)) {
        headers.set(csrfHeaderName, await getCsrfToken());
        headers.set(csrfMagicHeaderName, csrfMagicValue);
    }

    let response = await fetchLocalApi(url, method, path, init, headers);

    if (response.status === 403 && unsafeMethods.has(method)) {
        csrfToken = undefined;

        headers.set(csrfHeaderName, await getCsrfToken());
        headers.set(csrfMagicHeaderName, csrfMagicValue);
        response = await fetchLocalApi(url, method, path, init, headers);
    }

    if (response.status === 403 && unsafeMethods.has(method)) {
        void dispatchLocalApiError(response.clone());
    }

    return response;
}

function normalizeApiBasePath(value: unknown) {
    if (typeof value !== "string" || !value.trim()) {
        return defaultApiBasePath;
    }

    const trimmed = value.trim();

    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed.replace(/\/+$/, "");
    }

    const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return withLeadingSlash.replace(/\/+$/, "") || defaultApiBasePath;
}

function markServerReachable() {
    if (serverReachable === true) {
        return;
    }

    serverReachable = true;

    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new Event(localApiReachableEventName));
    }
}

function markServerUnreachable() {
    if (serverReachable === false) {
        return;
    }

    serverReachable = false;

    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new Event(localApiUnreachableEventName));
    }
}

/** Cheap liveness probe used while the app knows the server is gone. */
export async function pingLocalServer() {
    try {
        const response = await fetch(localApiPath("/api/health"), {
            cache: "no-store",
        });

        if (response.ok) {
            markServerReachable();
        } else {
            markServerUnreachable();
        }

        return response.ok;
    } catch {
        markServerUnreachable();
        return false;
    }
}

async function fetchLocalApi(
    url: string,
    method: string,
    originalPath: string,
    init: RequestInit,
    headers: Headers,
) {
    try {
        const response = await fetch(url, {
            ...init,
            headers,
        });

        markServerReachable();
        return response;
    } catch (error) {
        // Callers abort requests on purpose (Stop, chat switches). Wrapping
        // those in a generic error hides the abort and surfaces a fake failure.
        if (isAbortError(error)) {
            throw error;
        }

        markServerUnreachable();

        throw new Error(
            `${method} ${originalPath} failed: local API request could not reach the server.`,
        );
    }
}

/**
 * A local API request that answered with a non-success status.
 *
 * `code` is the server's machine-readable reason (`requirements-unmet`,
 * `requirements-missing`, ...) and `body` is the JSON it sent, so a caller can
 * react to a 409 instead of only showing its text. `message` still reads like
 * every other request failure, so existing error reporting keeps working.
 */
export class ApiError extends Error {
    readonly status: number;
    readonly code: string | undefined;
    readonly body: unknown;

    constructor(message: string, status: number, code?: string, body?: unknown) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await localApiFetch(path, init);

    if (!response.ok) {
        throw await apiErrorFromResponse(response, init?.method ?? "GET", path);
    }

    return (await response.json()) as T;
}

async function apiErrorFromResponse(response: Response, method: string, path: string) {
    const text = await response.text();
    let body: unknown;

    try {
        body = text.trim() ? (JSON.parse(text) as unknown) : undefined;
    } catch {
        body = undefined;
    }

    const code = isRecord(body) && typeof body.code === "string" ? body.code : undefined;
    const detail = bodyMessage(body) ?? (text.trim() ? text.slice(0, 500) : "");

    return new ApiError(
        `${method} ${path} failed: ${response.status}${detail ? ` - ${detail}` : ""}`,
        response.status,
        code,
        body,
    );
}

async function getCsrfToken() {
    if (csrfToken) {
        return csrfToken;
    }

    let response: Response;

    try {
        response = await fetch(localApiPath("/api/csrf"));
    } catch {
        throw new Error(
            "Load CSRF token failed: local API request could not reach the server.",
        );
    }

    if (!response.ok) {
        throw new Error(
            `Load CSRF token failed: ${response.status}${await responseErrorSuffix(response)}`,
        );
    }

    const body = (await response.json()) as { token?: unknown };

    if (typeof body.token !== "string") {
        throw new Error("Load CSRF token failed: missing token.");
    }

    csrfToken = body.token;
    return csrfToken;
}

async function responseErrorSuffix(response: Response) {
    const message = await responseErrorMessage(response);
    return message ? ` - ${message}` : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The human sentence inside an API error body, when it has one. */
function bodyMessage(body: unknown) {
    if (!isRecord(body)) {
        return undefined;
    }

    if (typeof body.code === "string") {
        if (typeof body.error === "string") {
            return apiErrorMessage(body.code, body.error);
        }

        if (typeof body.message === "string") {
            return apiErrorMessage(body.code, body.message);
        }
    }

    if (typeof body.error === "string") {
        return body.error;
    }

    if (typeof body.message === "string") {
        return body.message;
    }

    return undefined;
}

async function responseErrorMessage(response: Response) {
    try {
        const text = await response.text();

        if (!text.trim()) {
            return "";
        }

        try {
            const body = JSON.parse(text) as unknown;
            const message = bodyMessage(body);

            if (message) {
                return message;
            }
        } catch {
            return text.slice(0, 500);
        }

        return text.slice(0, 500);
    } catch {
        return "";
    }
}

function apiErrorMessage(code: string, message: string) {
    if (code === "csrf_origin_untrusted") {
        return `${message} Add this browser origin to 'SMILEYCHAT_TRUSTED_ORIGINS', if you are using a reverse proxy or LAN address.`;
    }

    if (code === "csrf_origin_missing") {
        return `${message} Check browser privacy extensions or proxy settings that remove request provenance headers.`;
    }

    return message;
}

async function dispatchLocalApiError(response: Response) {
    if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") {
        return;
    }

    window.dispatchEvent(
        new CustomEvent(localApiErrorEventName, {
            detail: {
                message: await responseErrorMessage(response),
            },
        }),
    );
}

function jsonInit(method: "POST" | "PUT" | "PATCH", body: unknown): RequestInit {
    return {
        method,
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
    };
}

export function loadConnectionSettings() {
    return requestJson<ConnectionSettings>("/api/connections");
}

export function saveConnectionSettings(settings: ConnectionSettings) {
    return requestJson<{ ok: true; settings: ConnectionSettings }>(
        "/api/connections",
        jsonInit("PUT", settings),
    );
}

export function loadConnectionSecrets() {
    return requestJson<ConnectionSecrets>("/api/connections/secrets");
}

export function saveConnectionSecrets(secrets: ConnectionSecrets) {
    return requestJson<{ ok: true; secrets: ConnectionSecrets }>(
        "/api/connections/secrets",
        jsonInit("PUT", secrets),
    );
}

export function loadConnectionModels(profileId: string) {
    return requestJson<{ models: unknown[] }>(
        `/api/connections/${encodeURIComponent(profileId)}/models`,
    );
}

export function loadPresetCollection() {
    return requestJson<PresetCollection>("/api/presets");
}

export function loadAppPreferences() {
    return requestJson<AppPreferences>("/api/preferences");
}

export function saveAppPreferences(preferences: AppPreferences) {
    return requestJson<{ ok: true; preferences: AppPreferences }>(
        "/api/preferences",
        jsonInit("PUT", preferences),
    );
}

export function loadPluginManifests() {
    return requestJson<{
        plugins: PluginManifest[];
        /**
         * Moved extensions that left data behind on this install. A fresh
         * install has none, so nothing is announced.
         */
        movedCorePluginLegacyIds?: string[];
    }>("/api/plugins");
}

export type PluginRegistryEntry = {
    id: string;
    name: string;
    description?: string;
    version: string;
    author?: string;
    category: PluginCategory;
    status: "official" | "verified";
    repository?: string;
    /** Optional icon URL, shown before the artifact is installed. */
    icon?: string;
    /** Permissions the registry reviewed this artifact for. Absent means unlisted. */
    permissions?: string[];
    /** Plugin API contract the listed artifact was built against. */
    apiVersion?: number;
    /** Oldest SmileyChat release that can run the listed artifact. */
    minAppVersion?: string;
    /**
     * Capabilities the listed artifact provides and requires, normalized by the
     * registry endpoint. The Store shows them before the plugin is installed.
     */
    provides?: PluginCapabilityProvision[];
    requires?: PluginCapabilityRequirement[];
    artifact: { url: string };
};

export type PluginRegistryPayload = {
    version: 1;
    plugins: PluginRegistryEntry[];
    allowManualArtifactInstall?: boolean;
};

export function loadPluginRegistry() {
    return requestJson<PluginRegistryPayload>("/api/plugins/registry");
}

/** One capability that blocked an enable, as the server reports it. */
export type UnmetPluginRequirement = {
    capability: string;
    version: number;
    state: RequirementState;
    /** Installed plugins that matter for this state (the `providers` list). */
    providers: Array<{ id: string; name?: string }>;
};

/** One hard requirement nothing installed or listed can provide. */
export type MissingPluginRequirement = {
    capability: string;
    version: number;
    optional: boolean;
};

/** The 409 body of an enable, install or update that needs providers first. */
export type PluginRequirementResolutionBody = {
    install: string[];
    enable: string[];
    unresolved: MissingPluginRequirement[];
};

export type PluginInstallOptions = {
    /**
     * Install and enable the hard requirements in the same request. The server
     * answers 409 `requirements-missing` when they are needed and unspecified.
     */
    withRequirements?: boolean;
};

export type PluginInstallResult = {
    ok: true;
    plugin: PluginManifest;
    plugins: PluginManifest[];
    /** Provider ids the request installed for the plugin, in install order. */
    installedRequirements?: string[];
    /** Provider ids the request enabled for the plugin. */
    enabledRequirements?: string[];
};

function isUnmetPluginRequirement(value: unknown): value is UnmetPluginRequirement {
    return (
        isRecord(value) &&
        typeof value.capability === "string" &&
        typeof value.version === "number" &&
        typeof value.state === "string" &&
        Array.isArray(value.providers)
    );
}

/**
 * The requirement statuses behind a 409 `requirements-unmet`, or `undefined`
 * when the error is something else.
 */
export function unmetPluginRequirements(
    error: unknown,
): UnmetPluginRequirement[] | undefined {
    if (!(error instanceof ApiError) || error.code !== "requirements-unmet") {
        return undefined;
    }

    if (!isRecord(error.body) || !Array.isArray(error.body.unmet)) {
        return undefined;
    }

    return error.body.unmet.filter(isUnmetPluginRequirement);
}

/**
 * What an install or update would need first, or `undefined` when the error is
 * something else. A 409 `requirements-missing` is the server asking for
 * `withRequirements: true`.
 */
export function missingPluginRequirements(
    error: unknown,
): PluginRequirementResolutionBody | undefined {
    if (!(error instanceof ApiError) || error.code !== "requirements-missing") {
        return undefined;
    }

    if (!isRecord(error.body)) {
        return undefined;
    }

    const { install, enable, unresolved } = error.body;

    if (!Array.isArray(install) || !Array.isArray(enable) || !Array.isArray(unresolved)) {
        return undefined;
    }

    return {
        install: install.filter((id): id is string => typeof id === "string"),
        enable: enable.filter((id): id is string => typeof id === "string"),
        unresolved: unresolved.filter(
            (item): item is MissingPluginRequirement =>
                isRecord(item) &&
                typeof item.capability === "string" &&
                typeof item.version === "number",
        ),
    };
}

export function installPlugin(pluginId: string, options: PluginInstallOptions = {}) {
    return requestJson<PluginInstallResult>(
        "/api/plugins/install",
        jsonInit("POST", {
            pluginId,
            ...(options.withRequirements ? { withRequirements: true } : {}),
        }),
    );
}

export function installManualArtifact(artifactUrl: string) {
    return requestJson<PluginInstallResult>(
        "/api/plugins/install",
        jsonInit("POST", { artifactUrl }),
    );
}

export function updatePlugin(pluginId: string, options: PluginInstallOptions = {}) {
    return requestJson<PluginInstallResult>(
        `/api/plugins/${encodeURIComponent(pluginId)}/update`,
        jsonInit("POST", options.withRequirements ? { withRequirements: true } : {}),
    );
}

export function uninstallPlugin(
    pluginId: string,
    options: { deleteData?: boolean } = {},
) {
    const query = options.deleteData ? "?deleteData=true" : "";
    return requestJson<{
        ok: true;
        pluginId: string;
        deleteData: boolean;
        plugins: PluginManifest[];
        /** Plugins switched off because they lost a hard requirement. */
        cascadeDisabled?: string[];
    }>(`/api/plugins/${encodeURIComponent(pluginId)}${query}`, {
        method: "DELETE",
    });
}

export function savePluginEnabled(pluginId: string, enabled: boolean) {
    return requestJson<{
        ok: true;
        plugin?: PluginManifest;
        plugins?: PluginManifest[];
        /** Plugins switched off because they lost a hard requirement. */
        cascadeDisabled?: string[];
    }>(`/api/plugins/${encodeURIComponent(pluginId)}`, jsonInit("PUT", { enabled }));
}

export type PluginProfilesPayload = {
    activeProfileId: string;
    lastApplied: Record<string, boolean>;
    customEnabledByProfile: Record<string, Record<string, boolean>>;
    builtinProfiles: PluginProfile[];
    userProfiles: PluginProfile[];
};

export function loadPluginProfiles() {
    return requestJson<PluginProfilesPayload>("/api/plugins/profiles");
}

export function savePluginProfilesState(state: PluginProfilesState) {
    return requestJson<{ ok: true; state: PluginProfilesState }>(
        "/api/plugins/profiles",
        jsonInit("PUT", state),
    );
}

export function deletePluginProfile(profileId: string) {
    return requestJson<{ ok: true; state: PluginProfilesState }>(
        `/api/plugins/profiles/${encodeURIComponent(profileId)}`,
        { method: "DELETE" },
    );
}

export function loadPluginPermissionGrants() {
    return requestJson<PluginGrantsPayload>("/api/plugins/grants");
}

export function savePluginPermissionGrant(pluginId: string, permissions: string[]) {
    return requestJson<PluginGrantsPayload>(
        `/api/plugins/grants/${encodeURIComponent(pluginId)}`,
        jsonInit("PUT", { permissions }),
    );
}

export function loadPluginStorageSnapshot(pluginId: string) {
    return requestJson<{
        pluginId: string;
        storage: Record<string, unknown>;
    }>(`/api/plugins/${encodeURIComponent(pluginId)}/storage`);
}

export function savePluginStorageSnapshot(
    pluginId: string,
    storage: Record<string, unknown>,
) {
    return requestJson<{ ok: true }>(
        `/api/plugins/${encodeURIComponent(pluginId)}/storage`,
        jsonInit("PUT", { storage }),
    );
}

export function savePresetCollection(presets: PresetCollection) {
    return requestJson<{ ok: true; presets: PresetCollection }>(
        "/api/presets",
        jsonInit("PUT", presets),
    );
}

export function loadInstructTemplates() {
    return requestJson<{ ok: true; templates: CustomInstructTemplate[] }>(
        "/api/instruct-templates",
    );
}

export function saveInstructTemplate(template: unknown) {
    return requestJson<{
        ok: true;
        template: CustomInstructTemplate;
        templates: CustomInstructTemplate[];
    }>("/api/instruct-templates", jsonInit("POST", template));
}

export function saveInstructTemplates(templates: CustomInstructTemplate[]) {
    return requestJson<{ ok: true; templates: CustomInstructTemplate[] }>(
        "/api/instruct-templates",
        jsonInit("PUT", { templates }),
    );
}

export function deleteInstructTemplate(templateId: string) {
    return requestJson<{ ok: true; templates: CustomInstructTemplate[] }>(
        `/api/instruct-templates/${encodeURIComponent(templateId)}`,
        { method: "DELETE" },
    );
}

export function loadLorebookSummaries() {
    return requestJson<LorebookCollection>("/api/lorebooks");
}

export function loadLorebook(lorebookId: string) {
    const cached = lorebookCache.get(lorebookId);
    if (cached) {
        return cached;
    }

    const request = requestJson<Lorebook>(
        `/api/lorebooks/${encodeURIComponent(lorebookId)}`,
    );
    lorebookCache.set(lorebookId, request);
    void request.catch(() => {
        if (lorebookCache.get(lorebookId) === request) {
            lorebookCache.delete(lorebookId);
        }
    });
    return request;
}

export function createLorebook(data: Partial<Lorebook>) {
    return cacheLorebookResult(
        requestJson<{
            ok: true;
            lorebook: Lorebook;
            summary: import("../lorebooks/types").LorebookSummary;
            lorebooks?: LorebookCollection;
        }>("/api/lorebooks", jsonInit("POST", data)),
    );
}

export function patchLorebook(
    lorebookId: string,
    patch: Partial<
        Pick<Lorebook, "title" | "description" | "settings" | "metadata" | "extensions">
    >,
) {
    return cacheLorebookResult(
        requestJson<{ ok: true; lorebook: Lorebook; lorebooks?: LorebookCollection }>(
            `/api/lorebooks/${encodeURIComponent(lorebookId)}`,
            jsonInit("PATCH", patch),
        ),
    );
}

export function addLorebookEntry(lorebookId: string, entry: Partial<LorebookEntry>) {
    return cacheLorebookResult(
        requestJson<{ ok: true; lorebook: Lorebook }>(
            `/api/lorebooks/${encodeURIComponent(lorebookId)}/entries`,
            jsonInit("POST", entry),
        ),
    );
}

export function updateLorebookEntry(
    lorebookId: string,
    entryId: string,
    patch: Partial<LorebookEntry>,
) {
    return cacheLorebookResult(
        requestJson<{ ok: true; lorebook: Lorebook }>(
            `/api/lorebooks/${encodeURIComponent(lorebookId)}/entries/${encodeURIComponent(entryId)}`,
            jsonInit("PUT", patch),
        ),
    );
}

export function deleteLorebookEntry(lorebookId: string, entryId: string) {
    return cacheLorebookResult(
        requestJson<{ ok: true; lorebook: Lorebook }>(
            `/api/lorebooks/${encodeURIComponent(lorebookId)}/entries/${encodeURIComponent(entryId)}`,
            { method: "DELETE" },
        ),
    );
}

export function saveLorebook(lorebook: Lorebook) {
    return cacheLorebookResult(
        requestJson<{
            ok: true;
            lorebook: Lorebook;
            lorebooks?: LorebookCollection;
        }>(
            `/api/lorebooks/${encodeURIComponent(lorebook.id)}`,
            jsonInit("PUT", lorebook),
        ),
    );
}

export async function deleteLorebook(lorebookId: string) {
    const result = await requestJson<{
        ok: true;
        lorebooks?: LorebookCollection;
    }>(`/api/lorebooks/${encodeURIComponent(lorebookId)}`, {
        method: "DELETE",
    });
    lorebookCache.delete(lorebookId);
    return result;
}

export async function importLorebookFiles(formData: FormData) {
    const result = await requestJson<LorebookImportResult & { ok: true }>(
        "/api/lorebooks/import",
        {
            method: "POST",
            body: formData,
        },
    );
    lorebookCache.clear();
    return result;
}

function cacheLorebookResult<T extends { lorebook: Lorebook }>(request: Promise<T>) {
    return request.then((result) => {
        lorebookCache.set(result.lorebook.id, Promise.resolve(result.lorebook));
        return result;
    });
}

export function clearLorebookCache() {
    lorebookCache.clear();
}

export function resetCsrfTokenForTests() {
    csrfToken = undefined;
}

export async function exportLorebook(lorebookId: string, format: "json" | "smiley") {
    const suffix = format === "smiley" ? "export.smiley.json" : "export.json";
    const response = await localApiFetch(
        `/api/lorebooks/${encodeURIComponent(lorebookId)}/${suffix}`,
    );

    if (!response.ok) {
        throw new Error(
            `Export LoreBook failed: ${response.status}${await responseErrorSuffix(response)}`,
        );
    }

    return response;
}

export function loadChatSummaries() {
    return requestJson<ChatSummaryCollection>("/api/chats");
}

export function loadChat(chatId: string) {
    return requestJson<ChatSession>(`/api/chats/${encodeURIComponent(chatId)}`);
}

export function createChat(chat: ChatSession) {
    return requestJson<{
        ok: true;
        chat: ChatSession;
        chats?: ChatSummaryCollection;
    }>("/api/chats", jsonInit("POST", chat));
}

export function forkChat(chatId: string, messageId: string) {
    return requestJson<{
        ok: true;
        chat: ChatSession;
        chats?: ChatSummaryCollection;
    }>(`/api/chats/${encodeURIComponent(chatId)}/fork`, jsonInit("POST", { messageId }));
}

export function saveChat(chat: ChatSession) {
    return requestJson<{
        ok: true;
        summary: ChatSummary;
    }>(`/api/chats/${encodeURIComponent(chat.id)}`, jsonInit("PUT", chat));
}

export type ChatMetadataPatch = Partial<
    Pick<ChatSession, "title" | "defaultTitle" | "mode">
> & {
    metadata?: Partial<ChatMetadata>;
};

export function patchChatMetadata(chatId: string, patch: ChatMetadataPatch) {
    return requestJson<{ ok: true; summary: ChatSummary }>(
        `/api/chats/${encodeURIComponent(chatId)}/metadata`,
        jsonInit("PATCH", patch),
    );
}

export async function saveChatWithKeepAlive(chat: ChatSession) {
    const body = JSON.stringify(chat);

    // Browsers cap keepalive bodies at ~64 KiB per origin and reject anything
    // larger, so a full chat can never be flushed that way. Keep the flag only
    // for small chats and fall back to a regular request for the rest.
    const keepalive =
        new TextEncoder().encode(body).byteLength <= MAX_KEEPALIVE_BODY_BYTES;

    const response = await localApiFetch(`/api/chats/${encodeURIComponent(chat.id)}`, {
        body,
        headers: { "Content-Type": "application/json" },
        keepalive,
        method: "PUT",
    });

    if (!response.ok) {
        throw new Error(
            `PUT /api/chats/${encodeURIComponent(chat.id)} failed: ${response.status}${await responseErrorSuffix(response)}`,
        );
    }
}

export function deleteChat(chatId: string) {
    return requestJson<{
        ok: true;
        chats?: ChatSummaryCollection;
    }>(`/api/chats/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
    });
}

export type ChatTrashEntry = {
    chatId: string;
    title: string;
    mode: "chat" | "rp";
    messageCount: number;
    deletedAt: string;
    sizeBytes: number;
};

export function fetchChatTrash() {
    return requestJson<{ chats: ChatTrashEntry[] }>("/api/chats/trash");
}

export function emptyTrash() {
    return requestJson<{ ok: true; removed: number }>("/api/chats/trash", {
        method: "DELETE",
    });
}

export function restoreChat(chatId: string) {
    return requestJson<{
        ok: true;
        summary?: ChatSummary;
        chats?: ChatSummaryCollection;
    }>(`/api/chats/${encodeURIComponent(chatId)}/restore`, {
        method: "POST",
    });
}

export function deleteChatWorkspace(workspaceId: string) {
    return requestJson<{
        ok: true;
        deleted: number;
        chats: ChatSummaryCollection;
    }>(`/api/chats/workspaces/${encodeURIComponent(workspaceId)}`, {
        method: "DELETE",
    });
}

export function importChatFile(formData: FormData) {
    return requestJson<{
        ok: true;
        chat: ChatSession;
        chats?: ChatSummaryCollection;
    }>("/api/chats/import", {
        method: "POST",
        body: formData,
    });
}

export function uploadChatAttachments(chatId: string, files: File[]) {
    const formData = new FormData();

    for (const file of files) {
        formData.append("files", file);
    }

    return requestJson<{
        ok: true;
        attachments: ChatAttachment[];
        url?: string;
    }>(`/api/chats/${encodeURIComponent(chatId)}/attachments`, {
        method: "POST",
        body: formData,
    });
}

export function deleteChatAttachment(chatId: string, fileName: string) {
    return requestJson<{ ok: true }>(
        `/api/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(fileName)}`,
        { method: "DELETE" },
    );
}

export function saveChatIndex(chats: ChatSummaryCollection) {
    return requestJson<{
        ok: true;
        chats?: ChatSummaryCollection;
    }>(
        "/api/chats/index",
        jsonInit("PUT", {
            activeChatIdsByCharacter: chats.activeChatIdsByCharacter,
            lastActiveChatId: chats.lastActiveChatId ?? null,
            chatIds: chats.chats.map((chat) => chat.id),
        }),
    );
}

export function loadPersonaSummaries() {
    return requestJson<PersonaSummaryCollection>("/api/personas");
}

export function loadPersona(personaId: string) {
    return requestJson<SmileyPersona>(`/api/personas/${encodeURIComponent(personaId)}`);
}

export function createPersona(persona: SmileyPersona) {
    return requestJson<{
        ok: true;
        persona: SmileyPersona;
        personas?: PersonaSummaryCollection;
    }>("/api/personas", jsonInit("POST", persona));
}

export function savePersona(persona: SmileyPersona) {
    return requestJson<{
        ok: true;
        persona: SmileyPersona;
        personas?: PersonaSummaryCollection;
    }>(`/api/personas/${encodeURIComponent(persona.id)}`, jsonInit("PUT", persona));
}

export function patchPersona(personaId: string, patch: Partial<SmileyPersona>) {
    return requestJson<{
        ok: true;
        persona: SmileyPersona;
        personas?: PersonaSummaryCollection;
    }>(`/api/personas/${encodeURIComponent(personaId)}`, jsonInit("PATCH", patch));
}

export function uploadPersonaAvatar(personaId: string, file: File) {
    return requestJson<{
        ok: true;
        avatar?: SmileyPersona["avatar"];
        persona?: SmileyPersona;
        personas?: PersonaSummaryCollection;
    }>(`/api/personas/${encodeURIComponent(personaId)}/avatar`, {
        method: "POST",
        headers: {
            "Content-Type": file.type,
        },
        body: file,
    });
}

export function savePersonaIndex(personas: PersonaSummaryCollection) {
    return requestJson<{
        ok: true;
        personas?: PersonaSummaryCollection;
    }>(
        "/api/personas/index",
        jsonInit("PUT", {
            activePersonaId: personas.activePersonaId,
            personaIds: personas.personas.map((persona) => persona.id),
        }),
    );
}

export function deletePersona(personaId: string) {
    return requestJson<{
        ok: true;
        personas?: PersonaSummaryCollection;
    }>(`/api/personas/${encodeURIComponent(personaId)}`, {
        method: "DELETE",
    });
}

export function loadCharacterSummaries() {
    return requestJson<CharacterSummaryCollection>("/api/characters");
}

export function loadCharacter(characterId: string) {
    return requestJson<SmileyCharacter>(
        `/api/characters/${encodeURIComponent(characterId)}`,
    );
}

export function createCharacter(character: SmileyCharacter) {
    return requestJson<{
        ok: true;
        character: SmileyCharacter;
        characters?: CharacterSummaryCollection;
    }>("/api/characters", jsonInit("POST", character));
}

export function saveCharacter(character: SmileyCharacter) {
    return requestJson<{
        ok: true;
        character: SmileyCharacter;
        characters?: CharacterSummaryCollection;
    }>(`/api/characters/${encodeURIComponent(character.id)}`, jsonInit("PUT", character));
}

export function patchCharacter(characterId: string, data: Partial<TavernCardDataV2>) {
    return requestJson<{
        ok: true;
        character: SmileyCharacter;
        characters?: CharacterSummaryCollection;
    }>(`/api/characters/${encodeURIComponent(characterId)}`, jsonInit("PATCH", { data }));
}

export function patchCharacterMetadata(
    characterId: string,
    metadata: Partial<NonNullable<SmileyCharacter["metadata"]>>,
) {
    return requestJson<{
        ok: true;
        character: SmileyCharacter;
        characters?: CharacterSummaryCollection;
    }>(
        `/api/characters/${encodeURIComponent(characterId)}`,
        jsonInit("PATCH", { metadata }),
    );
}

export function saveCharacterIndex(index: CharacterSummaryCollection) {
    return requestJson<{
        ok: true;
        characters?: CharacterSummaryCollection;
    }>(
        "/api/characters/index",
        jsonInit("PUT", {
            ...index,
            characterIds: index.characters.map((item) => item.id),
        }),
    );
}

export function deleteCharacter(
    characterId: string,
    options: { deleteChats?: boolean } = {},
) {
    const query = options.deleteChats ? "?deleteChats=true" : "";

    return requestJson<{
        ok: true;
        characters?: CharacterSummaryCollection;
        chats?: ChatSummaryCollection;
    }>(`/api/characters/${encodeURIComponent(characterId)}${query}`, {
        method: "DELETE",
    });
}

export function importCharacterFiles(formData: FormData) {
    return requestJson<{
        imported?: number;
        skipped?: number;
        activeCharacterId?: string;
        characters?: CharacterSummaryCollection;
        failed?: Array<{ fileName: string; error: string }>;
    }>("/api/characters/import", {
        method: "POST",
        body: formData,
    });
}

export function uploadCharacterAvatar(characterId: string, file: File) {
    return requestJson<{
        ok: true;
        avatar?: SmileyCharacter["avatar"];
        character?: SmileyCharacter;
        characters?: CharacterSummaryCollection;
    }>(`/api/characters/${encodeURIComponent(characterId)}/avatar`, {
        method: "POST",
        headers: {
            "Content-Type": file.type,
        },
        body: file,
    });
}

export async function exportCharacterCard(characterId: string, format: "json" | "png") {
    const response = await localApiFetch(
        `/api/characters/${encodeURIComponent(characterId)}/export.${format}`,
    );

    if (!response.ok) {
        throw new Error(
            `Export character failed: ${response.status}${await responseErrorSuffix(response)}`,
        );
    }

    return response;
}
