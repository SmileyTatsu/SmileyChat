import type { h } from "preact";

import { isAbortError } from "../common/abort";
import { createId } from "../common/ids";
import { getMessageContent } from "../messages";
import { compilePresetMessages } from "../presets/compile";
import { localApiFetch } from "../api/client";
import { clientLogger, createClientLogger } from "../logging/client-logger";
import type { ConnectionProfile } from "../connections/config";
import type { ConnectionAdapter } from "../connections/types";
import { formatCustomInstructPrompt, formatInstructPrompt } from "../instruct";
import { messageContentToText } from "../connections/images";
import { estimateChatGenerationMessages } from "../prompt/token-estimator";
import { requireDeclaredPluginPermission } from "./permissions";
import { createServicesApi, releasePluginServices } from "./services";
import type {
    ChatInputMiddleware,
    MessageUpdateMiddleware,
    MessageDisplayMiddleware,
    MessageRenderContext,
    ChatOutputMiddleware,
    ChatOutputMiddlewareRegistration,
    LoadedPlugin,
    PluginCharacterDetailsSection,
    MessageRenderer,
    PluginChatDetailsSection,
    PluginActionsApi,
    PluginAppSnapshot,
    PluginCharacterPresence,
    PluginCharacterPresenceStatus,
    PluginComposerStatePatch,
    PluginComposerAction,
    PluginComposerOption,
    PluginComposerCommand,
    PluginAppDataChangedEvent,
    PluginConfirmOptions,
    PluginConnectionProvider,
    PluginEventsApi,
    PluginHeaderAction,
    PluginHostApi,
    PluginLoggerApi,
    PluginMacroResolver,
    PluginMacroResolveOptions,
    PluginManifest,
    PluginModelApi,
    PluginModalInstance,
    PluginMessageAction,
    PluginNetworkApi,
    PluginSidebarPanel,
    PluginSettingsDefinition,
    PluginSettingsHandle,
    PluginSettingsPanel,
    PluginStorageApi,
    PromptMiddleware,
    PluginPromptContextMiddleware,
    PluginPromptInjector,
    SmileyPluginApi,
    PluginTool,
} from "./types";

type Listener = () => void;
type SnapshotListener = (snapshot: PluginAppSnapshot) => void;
type Owned<T> = {
    pluginId: string;
    value: T;
};
type OwnedSnapshotListener = {
    pluginId: string;
    listener: SnapshotListener;
};
type OwnedEventListener = {
    pluginId: string;
    listener: (payload: unknown) => void;
};
type StoredOutputMiddleware = ChatOutputMiddlewareRegistration;

const loadedPlugins: LoadedPlugin[] = [];
const settingsPanels: Array<Owned<PluginSettingsPanel>> = [];
const sidebarPanels: Array<Owned<PluginSidebarPanel>> = [];
const chatDetailsSections: Array<Owned<PluginChatDetailsSection>> = [];
const characterDetailsSections: Array<Owned<PluginCharacterDetailsSection>> = [];
const messageRenderers: Array<Owned<MessageRenderer>> = [];
const messageDisplayMiddlewares: Array<Owned<MessageDisplayMiddleware>> = [];
const messageActions: Array<Owned<PluginMessageAction>> = [];
const composerActions: Array<Owned<PluginComposerAction>> = [];
const composerOptions: Array<Owned<PluginComposerOption>> = [];
const headerActions: Array<Owned<PluginHeaderAction>> = [];
const inputMiddlewares: Array<Owned<ChatInputMiddleware>> = [];
const promptContextMiddlewares: Array<Owned<PluginPromptContextMiddleware>> = [];
const promptInjectors: Array<Owned<PluginPromptInjector>> = [];
const promptMiddlewares: Array<Owned<PromptMiddleware>> = [];
const outputMiddlewares: Array<Owned<StoredOutputMiddleware>> = [];
const messageUpdateMiddlewares: Array<Owned<MessageUpdateMiddleware>> = [];
const modalInstances: Array<Owned<PluginModalInstance>> = [];
const macroResolvers = new Map<string, Owned<PluginMacroResolver>>();
const connectionProviders = new Map<string, Owned<PluginConnectionProvider>>();
const pluginTools = new Map<string, Owned<PluginTool>>();
const composerCommands = new Map<string, Owned<PluginComposerCommand>>();
const enabledPlugins = new Map<string, boolean>();
/** Every manifest the app has seen, so capability checks know the whole graph. */
const knownPluginManifests = new Map<string, PluginManifest>();
const listeners = new Set<Listener>();
const snapshotListeners = new Set<OwnedSnapshotListener>();
const eventListeners = new Map<string, Set<OwnedEventListener>>();
const pluginDisposers = new Map<string, () => void>();
const pluginStyles = new Map<string, Map<string, HTMLStyleElement>>();
const characterPresenceOverrides = new Map<string, PluginCharacterPresenceStatus>();
const composerStateOverrides = new Map<string, PluginComposerStatePatch>();

export type RegisteredSettingsRecord<T = any> = {
    pluginId: string;
    key: string;
    definition?: PluginSettingsDefinition<T>;
    currentValue?: T;
    initialized: boolean;
    listeners: Set<(settings: T) => void>;
    writeQueue: Promise<void>;
};

const pluginSettingsRecords = new Map<string, Map<string, RegisteredSettingsRecord>>();
const pluginStorages = new Map<string, PluginStorageApi>();

export function getPluginSettingsRecord(
    pluginId: string,
    key = "settings",
): RegisteredSettingsRecord | undefined {
    return pluginSettingsRecords.get(pluginId)?.get(key);
}

export function getPluginSettingsDefinition(
    pluginId: string,
    key = "settings",
): PluginSettingsDefinition | undefined {
    return pluginSettingsRecords.get(pluginId)?.get(key)?.definition;
}

export function getPluginSettingsValue<T = any>(
    pluginId: string,
    key = "settings",
): T | undefined {
    return pluginSettingsRecords.get(pluginId)?.get(key)?.currentValue;
}

export function subscribeToPluginSettings(
    pluginId: string,
    key = "settings",
    listener: (settings: any) => void,
): () => void {
    let recordsForPlugin = pluginSettingsRecords.get(pluginId);
    if (!recordsForPlugin) {
        recordsForPlugin = new Map();
        pluginSettingsRecords.set(pluginId, recordsForPlugin);
    }
    let record = recordsForPlugin.get(key);
    if (!record) {
        record = {
            pluginId,
            key,
            initialized: false,
            listeners: new Set(),
            writeQueue: Promise.resolve(),
        };
        recordsForPlugin.set(key, record);
    }
    record.listeners.add(listener);
    return () => {
        record?.listeners.delete(listener);
    };
}

export async function updatePluginSettingsValue<T = any>(
    pluginId: string,
    key = "settings",
    patchOrNext: Partial<T> | T,
    storage?: PluginStorageApi,
): Promise<T> {
    const effectiveStorage = storage ?? pluginStorages.get(pluginId);
    let recordsForPlugin = pluginSettingsRecords.get(pluginId);
    if (!recordsForPlugin) {
        recordsForPlugin = new Map();
        pluginSettingsRecords.set(pluginId, recordsForPlugin);
    }
    let record = recordsForPlugin.get(key) as RegisteredSettingsRecord<T> | undefined;
    if (!record) {
        record = {
            pluginId,
            key,
            initialized: false,
            listeners: new Set(),
            writeQueue: Promise.resolve(),
        };
        recordsForPlugin.set(key, record as RegisteredSettingsRecord);
    }

    const update = record.writeQueue.then(async () => {
        const existing = record!.initialized
            ? record!.currentValue
            : effectiveStorage
              ? await effectiveStorage.getJson(key, {})
              : undefined;
        const isObject =
            typeof existing === "object" && existing !== null && !Array.isArray(existing);
        const merged = (
            isObject &&
            typeof patchOrNext === "object" &&
            patchOrNext !== null &&
            !Array.isArray(patchOrNext)
                ? { ...existing, ...patchOrNext }
                : patchOrNext
        ) as T;

        const nextValue = record!.definition?.normalize
            ? record!.definition.normalize(merged)
            : merged;
        const validationError = await record!.definition?.validate?.(nextValue);
        if (typeof validationError === "string" && validationError.trim()) {
            throw new Error(validationError);
        }

        if (effectiveStorage) {
            await effectiveStorage.setJson(key, nextValue);
        }

        record!.currentValue = nextValue;
        record!.initialized = true;
        for (const listener of record!.listeners) {
            try {
                listener(nextValue);
            } catch (error) {
                createClientLogger(pluginId).warn(
                    `Plugin ${pluginId} settings listener failed`,
                    error,
                );
            }
        }
        notifyRegistryChanged();
        return nextValue;
    });

    record.writeQueue = update.then(
        () => undefined,
        () => undefined,
    );

    return update;
}

let latestSnapshot: PluginAppSnapshot | undefined;
let appActionHandlers: Partial<PluginAppActionHandlers> = {};
let draftActionHandlers: Partial<Pick<PluginActionsApi, "insertDraft" | "setDraft">> = {};
let modelHandlers: Partial<PluginModelApi> = {};
let presetHandlers: Partial<PluginPresetHandlers> = {};
let connectionAccessHandlers: Partial<PluginConnectionAccessHandlers> = {};

type PluginAppActionHandlers = Pick<
    PluginActionsApi,
    | "editMessage"
    | "generateResponse"
    | "sendMessage"
    | "switchCharacter"
    | "listCharacters"
    | "getCharacter"
    | "createBlankCharacter"
    | "createBlankPersona"
    | "createCharacter"
    | "updateCharacter"
    | "listPersonas"
    | "getPersona"
    | "createPersona"
    | "updatePersona"
    | "createLorebook"
    | "getLorebook"
    | "addLorebookEntry"
    | "updateLorebookEntry"
    | "deleteLorebookEntry"
    | "listChats"
    | "getChat"
    | "updateChatMetadata"
> & {
    injectMessage: (
        role: Parameters<PluginActionsApi["injectMessage"]>[0],
        content: string,
        options: Parameters<PluginActionsApi["injectMessage"]>[2] & {
            pluginId: string;
        },
    ) => Promise<void>;
};
type PluginPresetHandlers = {
    resolveMacros: (text: string, options?: PluginMacroResolveOptions) => string;
};
type PluginConnectionAccessHandlers = {
    getProfile: (profileId: string) => ConnectionProfile | undefined;
};

type PluginApiCapabilities = {
    coreConnectionSecrets?: boolean;
    /**
     * Permissions the user approved at runtime for this plugin (Options >
     * Plugins). Install consent only covers what the artifact declares.
     */
    grantedPermissions?: string[];
};

export function subscribeToPluginRegistry(listener: Listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function setPluginSnapshot(snapshot: PluginAppSnapshot) {
    latestSnapshot = snapshot;

    for (const item of snapshotListeners) {
        if (isPluginEnabled(item.pluginId)) {
            callPluginCallback(item.pluginId, "snapshot listener", () =>
                item.listener(snapshot),
            );
        }
    }
}

export function getPluginSnapshot() {
    return latestSnapshot;
}

export function subscribeToPluginEvent(
    eventName: string,
    listener: (payload: unknown) => void,
    pluginId = "app",
) {
    const listenersForEvent = eventListeners.get(eventName) ?? new Set();
    const item = { pluginId, listener };
    listenersForEvent.add(item);
    eventListeners.set(eventName, listenersForEvent);

    return () => listenersForEvent.delete(item);
}

export function emitPluginEvent(eventName: string, payload?: unknown) {
    for (const item of eventListeners.get(eventName) ?? []) {
        if (item.pluginId === "app" || isPluginEnabled(item.pluginId)) {
            callPluginCallback(item.pluginId, `event listener for "${eventName}"`, () =>
                item.listener(payload),
            );
        }
    }
}

export function emitAppDataChanged(type: PluginAppDataChangedEvent["type"]) {
    emitPluginEvent("app:data-changed", { type } satisfies PluginAppDataChangedEvent);
}

export function initializePluginEnabledStates(manifests: PluginManifest[]) {
    for (const manifest of manifests) {
        knownPluginManifests.set(manifest.id, manifest);
        enabledPlugins.set(manifest.id, manifest.enabled !== false);
    }

    notifyRegistryChanged();
}

export function setPluginEnabledState(pluginId: string, enabled: boolean) {
    enabledPlugins.set(pluginId, enabled);
    notifyRegistryChanged();
}

export function isPluginEnabled(pluginId: string) {
    return enabledPlugins.get(pluginId) !== false;
}

/**
 * Every known manifest with the plugin's live enabled state.
 *
 * Capability checks (activation order, the single-plugin activation guard, the
 * Options cards) need the declarations of plugins that are currently off or
 * failed to load, which `getLoadedPlugins` cannot answer.
 */
export function getKnownPluginManifests(): PluginManifest[] {
    return [...knownPluginManifests.values()].map((manifest) => ({
        ...manifest,
        enabled: isPluginEnabled(manifest.id),
    }));
}

export function recordLoadedPlugin(plugin: LoadedPlugin) {
    knownPluginManifests.set(plugin.manifest.id, plugin.manifest);
    const index = loadedPlugins.findIndex(
        (item) => item.manifest.id === plugin.manifest.id,
    );

    if (index >= 0) {
        loadedPlugins[index] = plugin;
    } else {
        loadedPlugins.push(plugin);
    }

    notifyRegistryChanged();
}

export function recordPluginDisposer(
    pluginId: string,
    dispose: (() => void) | undefined,
) {
    if (dispose) {
        pluginDisposers.set(pluginId, dispose);
    } else {
        pluginDisposers.delete(pluginId);
    }
}

export function deactivatePlugin(pluginId: string) {
    // A dialog left open by a plugin that is being unloaded would hang forever.
    cancelPluginConfirms(pluginId);
    const dispose = pluginDisposers.get(pluginId);

    if (dispose) {
        try {
            dispose();
        } catch (error) {
            createClientLogger(pluginId).warn(`Plugin ${pluginId} cleanup failed`, error);
        }
        pluginDisposers.delete(pluginId);
    }

    releasePluginServices(pluginId);
    removeOwnedItems(settingsPanels, pluginId);
    removeOwnedItems(sidebarPanels, pluginId);
    removeOwnedItems(chatDetailsSections, pluginId);
    removeOwnedItems(characterDetailsSections, pluginId);
    removeOwnedItems(messageRenderers, pluginId);
    removeOwnedItems(messageDisplayMiddlewares, pluginId);
    removeOwnedItems(messageActions, pluginId);
    removeOwnedItems(composerActions, pluginId);
    removeOwnedItems(composerOptions, pluginId);
    removeOwnedItems(headerActions, pluginId);
    removeOwnedItems(inputMiddlewares, pluginId);
    removeOwnedItems(promptContextMiddlewares, pluginId);
    removeOwnedItems(promptInjectors, pluginId);
    removeOwnedItems(promptMiddlewares, pluginId);
    removeOwnedItems(outputMiddlewares, pluginId);
    removeOwnedItems(messageUpdateMiddlewares, pluginId);
    for (const item of modalInstances) {
        if (item.pluginId === pluginId && item.value.onClose) {
            callPluginCallback(pluginId, "modal close handler", item.value.onClose);
        }
    }
    removeOwnedItems(modalInstances, pluginId);
    removeOwnedMapValues(macroResolvers, pluginId);
    removeOwnedMapValues(connectionProviders, pluginId);
    removeOwnedMapValues(pluginTools, pluginId);
    removeOwnedMapValues(composerCommands, pluginId);
    characterPresenceOverrides.delete(pluginId);
    composerStateOverrides.delete(pluginId);
    pluginStyles.delete(pluginId);
    pluginSettingsRecords.delete(pluginId);
    pluginStorages.delete(pluginId);

    for (const listenersForEvent of eventListeners.values()) {
        for (const item of [...listenersForEvent]) {
            if (item.pluginId === pluginId) {
                listenersForEvent.delete(item);
            }
        }
    }

    for (const item of [...snapshotListeners]) {
        if (item.pluginId === pluginId) {
            snapshotListeners.delete(item);
        }
    }

    if (typeof document !== "undefined") {
        for (const element of document.querySelectorAll(
            `[data-plugin-id="${CSS.escape(pluginId)}"]`,
        )) {
            element.remove();
        }
    }

    notifyRegistryChanged();
}

export function getLoadedPlugins() {
    return [...loadedPlugins];
}

export function getPluginDisplayName(pluginId: string) {
    return (
        loadedPlugins.find((plugin) => plugin.manifest.id === pluginId)?.manifest.name ??
        pluginId
    );
}

export function getPluginSettingsPanels() {
    return enabledValues(settingsPanels);
}

export function getPluginSidebarPanels(side?: PluginSidebarPanel["side"]) {
    return enabledValues(sidebarPanels).filter((panel) => !side || panel.side === side);
}

export function getPluginChatDetailsSections() {
    return enabledValues(chatDetailsSections);
}

export function getPluginCharacterDetailsSections() {
    return enabledValues(characterDetailsSections);
}

export function getMessageRenderers() {
    return enabledValues(messageRenderers).sort(
        (left, right) => (right.priority ?? 0) - (left.priority ?? 0),
    );
}

export function getMessageDisplayMiddlewares() {
    return enabledValues(messageDisplayMiddlewares);
}

/**
 * Display middleware runs during Preact rendering, so a plugin failure must
 * never prevent the saved chat message from rendering.
 */
export function applyMessageDisplayMiddlewares(
    content: string,
    context: MessageRenderContext,
) {
    return messageDisplayMiddlewares
        .filter((middleware) => isPluginEnabled(middleware.pluginId))
        .reduce((current, middleware) => {
            try {
                const next = middleware.value(current, { ...context, content: current });

                if (typeof next !== "string") {
                    createClientLogger(middleware.pluginId).warn(
                        `Plugin ${getPluginDisplayName(middleware.pluginId)} display middleware returned a non-text value.`,
                    );
                    return current;
                }

                return next;
            } catch (error) {
                warnPluginCallbackError(
                    middleware.pluginId,
                    "message display middleware",
                    error,
                );
                return current;
            }
        }, content);
}

export function getPluginMessageActions() {
    return enabledValues(messageActions);
}

export function getPluginComposerActions() {
    return enabledValues(composerActions);
}

export function getPluginComposerOptions() {
    return enabledValues(composerOptions);
}

export function getPluginHeaderActions() {
    return enabledValues(headerActions);
}

export function getPluginModalInstances() {
    return enabledValues(modalInstances);
}

type PendingPluginConfirm = {
    id: string;
    pluginId: string;
    options: PluginConfirmOptions;
    resolve: (confirmed: boolean) => void;
};

const pendingConfirms: PendingPluginConfirm[] = [];

/**
 * Queues a host-rendered confirmation and returns its answer.
 *
 * Only one is shown at a time: the app renders the head of the queue, so two
 * plugins asking at once cannot stack dialogs on top of each other.
 */
export function getPendingPluginConfirms(): PendingPluginConfirm[] {
    return [...pendingConfirms];
}

export function resolvePluginConfirm(confirmId: string, confirmed: boolean) {
    const index = pendingConfirms.findIndex((item) => item.id === confirmId);

    if (index < 0) {
        return;
    }

    const [pending] = pendingConfirms.splice(index, 1);
    pending.resolve(confirmed);
    notifyRegistryChanged();
}

/** Answers every open confirmation with `false` when its plugin goes away. */
function cancelPluginConfirms(pluginId: string) {
    for (let index = pendingConfirms.length - 1; index >= 0; index -= 1) {
        if (pendingConfirms[index].pluginId !== pluginId) {
            continue;
        }

        const [pending] = pendingConfirms.splice(index, 1);
        pending.resolve(false);
    }
}

export function closePluginModal(modalId: string) {
    const index = modalInstances.findIndex((item) => item.value.id === modalId);

    if (index >= 0) {
        const [modal] = modalInstances.splice(index, 1);
        if (modal.value.onClose) {
            callPluginCallback(
                modal.pluginId,
                "modal close handler",
                modal.value.onClose,
            );
        }
        notifyRegistryChanged();
    }
}

export function getInputMiddlewares() {
    return enabledValues(inputMiddlewares);
}

export function getPromptMiddlewares() {
    return enabledValues(promptMiddlewares);
}

export function getPromptContextMiddlewares() {
    return enabledValues(promptContextMiddlewares);
}

export function getPromptInjectors() {
    return enabledValues(promptInjectors);
}

export function getOutputMiddlewares() {
    return enabledValues(outputMiddlewares)
        .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0))
        .map((middleware) => middleware.run);
}

export function getMessageUpdateMiddlewares() {
    return enabledValues(messageUpdateMiddlewares);
}

export function getPluginMacroValue(
    name: string,
    context: Parameters<PluginMacroResolver>[0],
) {
    const resolver = macroResolvers.get(name);

    if (!resolver || !isPluginEnabled(resolver.pluginId)) {
        return undefined;
    }

    try {
        return resolver.value(context, name);
    } catch (error) {
        warnPluginCallbackError(
            resolver.pluginId,
            `macro resolver for "{{${name}}}"`,
            error,
        );
        return undefined;
    }
}

export function getPluginConnectionProvider(providerId: string) {
    const provider = connectionProviders.get(providerId);
    return provider && isPluginEnabled(provider.pluginId) ? provider.value : undefined;
}

export function getPluginConnectionProviderOwnerId(providerId: string) {
    const provider = connectionProviders.get(providerId);
    return provider && isPluginEnabled(provider.pluginId) ? provider.pluginId : undefined;
}

export function getPluginConnectionProviders() {
    return enabledValues([...connectionProviders.values()]);
}

export type RegisteredPluginTool = {
    pluginId: string;
    groupId: string;
    groupLabel: string;
    category?: "mcp";
    source: "core" | "user";
    isAvailable: boolean;
    tool: PluginTool;
};

/**
 * Runs a plugin tool's `isAvailable` check without letting it break rendering.
 *
 * The check runs while components render (the chat details panel lists tools on
 * every snapshot change). A plugin that throws here, for example because it asks
 * for connection secrets it has not been granted, aborted the whole app render:
 * connection settings, favorites and loaded model lists stopped updating until a
 * reload. A throwing check now counts as "unavailable" and is logged once.
 */
function isPluginToolAvailable(
    pluginId: string,
    tool: PluginTool,
    snapshot: PluginAppSnapshot | undefined,
) {
    if (!snapshot || !tool.isAvailable) {
        return true;
    }

    try {
        return tool.isAvailable(snapshot);
    } catch (error) {
        const key = `${pluginId}:${tool.name}`;

        if (!toolAvailabilityFailures.has(key)) {
            toolAvailabilityFailures.add(key);
            createClientLogger(pluginId).warn(
                `Tool ${tool.name} availability check failed; treating it as unavailable`,
                error,
            );
        }

        return false;
    }
}

const toolAvailabilityFailures = new Set<string>();

export function getRegisteredPluginTools(
    snapshot = latestSnapshot,
): RegisteredPluginTool[] {
    return [...pluginTools.values()]
        .filter((entry) => isPluginEnabled(entry.pluginId))
        .map(({ pluginId, value: tool }) => {
            const group = tool.toolGroup;
            const groupKey = group?.id.trim() || pluginId;
            const manifest = loadedPlugins.find(
                (plugin) => plugin.manifest.id === pluginId,
            )?.manifest;
            const source = manifest?.source ?? "user";

            return {
                pluginId,
                groupId: `${pluginId}:${groupKey}`,
                groupLabel: group?.label?.trim() || manifest?.name || pluginId,
                ...(group?.category ? { category: group.category } : {}),
                source,
                isAvailable: isPluginToolAvailable(pluginId, tool, snapshot),
                tool,
            };
        });
}

export function getPluginTools(
    snapshot = latestSnapshot,
    enabledToolGroups?: Iterable<string>,
) {
    return getEnabledPluginToolEntries(snapshot, enabledToolGroups).map(
        (entry) => entry.tool,
    );
}

/**
 * Registered tools that will actually be offered for a chat: available now and
 * belonging to a group the chat enabled.
 *
 * The prompt compiler needs the group metadata too (preset macros address a
 * group by id, label or plugin), so this is the shared filter and
 * `getPluginTools` is the payload-shaped view of it.
 */
export function getEnabledPluginToolEntries(
    snapshot = latestSnapshot,
    enabledToolGroups?: Iterable<string>,
) {
    const enabledGroups = enabledToolGroups ? new Set(enabledToolGroups) : undefined;

    return getRegisteredPluginTools(snapshot).filter(
        (entry) =>
            entry.isAvailable && (!enabledGroups || enabledGroups.has(entry.groupId)),
    );
}

export function getPluginTool(name: string, snapshot = latestSnapshot) {
    const tool = pluginTools.get(name);
    return tool &&
        isPluginEnabled(tool.pluginId) &&
        isPluginToolAvailable(tool.pluginId, tool.value, snapshot)
        ? tool.value
        : undefined;
}

export function getPluginComposerCommand(name: string) {
    const command = composerCommands.get(name.toLowerCase());
    return command && isPluginEnabled(command.pluginId) ? command.value : undefined;
}

export function setPluginAppActionHandlers(handlers: Partial<PluginAppActionHandlers>) {
    appActionHandlers = handlers;
}

export function setPluginDraftActionHandlers(
    handlers: Partial<Pick<PluginActionsApi, "insertDraft" | "setDraft">>,
) {
    draftActionHandlers = handlers;
}

export function setPluginModelHandlers(handlers: Partial<PluginModelApi>) {
    modelHandlers = handlers;
}

export function setPluginPresetHandlers(handlers: Partial<PluginPresetHandlers>) {
    presetHandlers = handlers;
}

export function setPluginConnectionAccessHandlers(
    handlers: Partial<PluginConnectionAccessHandlers>,
) {
    connectionAccessHandlers = handlers;
    notifyRegistryChanged();
}

export function getPluginCharacterPresence(): PluginCharacterPresence {
    const activeOverrides = [...characterPresenceOverrides.entries()].filter(
        ([pluginId]) => isPluginEnabled(pluginId),
    );

    for (const status of ["offline", "dnd", "away", "online"] as const) {
        const sourcePluginIds = activeOverrides
            .filter(([, value]) => value === status)
            .map(([pluginId]) => pluginId);

        if (sourcePluginIds.length > 0) {
            return { status, sourcePluginIds };
        }
    }

    return { status: "online", sourcePluginIds: [] };
}

export function getPluginComposerState(): PluginComposerStatePatch {
    const activeOverrides = [...composerStateOverrides.entries()].filter(([pluginId]) =>
        isPluginEnabled(pluginId),
    );
    const disabled = activeOverrides.some(([, state]) => state.disabled === true);
    const placeholders = activeOverrides
        .map(([, state]) => state.placeholder)
        .filter((value): value is string => typeof value === "string");
    const placeholder = placeholders[placeholders.length - 1];

    return {
        ...(disabled ? { disabled } : {}),
        ...(placeholder ? { placeholder } : {}),
    };
}

export function createPluginApi(
    manifest: PluginManifest,
    storage: PluginStorageApi,
    preactH: typeof h,
    network: PluginNetworkApi,
    capabilities: PluginApiCapabilities = {},
): SmileyPluginApi {
    pluginStorages.set(manifest.id, storage);
    return {
        plugin: manifest,
        services: createServicesApi(manifest),
        state: {
            getSnapshot() {
                requireDeclaredPluginPermission(manifest, "state:read");
                return getPluginSnapshot();
            },
            subscribe(listener) {
                requireDeclaredPluginPermission(manifest, "state:read");
                const item = { pluginId: manifest.id, listener };
                snapshotListeners.add(item);

                const snapshot = latestSnapshot;

                if (snapshot) {
                    callPluginCallback(manifest.id, "snapshot listener", () =>
                        listener(snapshot),
                    );
                }

                return () => snapshotListeners.delete(item);
            },
        },
        actions: pluginActions(manifest),
        model: pluginModel(manifest),
        network: {
            fetch(url, init) {
                requireDeclaredPluginPermission(manifest, "network:fetch");
                return network.fetch(url, init);
            },
        },
        logger: pluginLogger(manifest),
        ui: {
            h: preactH,
            registerSettingsPanel(panel) {
                requireDeclaredPluginPermission(manifest, "ui:settings");
                settingsPanels.push({
                    pluginId: manifest.id,
                    value: {
                        ...panel,
                        id: pluginScopedId(manifest.id, panel.id),
                        settingsKey: panel.settingsKey || "settings",
                    },
                });
                notifyRegistryChanged();
            },
            registerSidebarPanel(panel) {
                requireDeclaredPluginPermission(manifest, "ui:sidebar");
                const panelId = pluginScopedId(manifest.id, panel.id);
                upsertOwnedItem(sidebarPanels, manifest.id, panelId, {
                    pluginId: manifest.id,
                    value: {
                        ...panel,
                        id: panelId,
                    },
                });
                notifyRegistryChanged();
            },
            registerChatDetailsSection(section) {
                requireDeclaredPluginPermission(manifest, "ui:sidebar");
                const sectionId = pluginScopedId(manifest.id, section.id);
                upsertOwnedItem(chatDetailsSections, manifest.id, sectionId, {
                    pluginId: manifest.id,
                    value: {
                        ...section,
                        id: sectionId,
                    },
                });
                notifyRegistryChanged();
            },
            registerCharacterDetailsSection(section) {
                requireDeclaredPluginPermission(manifest, "ui:character-details");
                const sectionId = pluginScopedId(manifest.id, section.id);
                upsertOwnedItem(characterDetailsSections, manifest.id, sectionId, {
                    pluginId: manifest.id,
                    value: { ...section, id: sectionId },
                });
                notifyRegistryChanged();
            },
            registerMessageRenderer(renderer) {
                requireDeclaredPluginPermission(manifest, "ui:messages");
                const rendererId = pluginScopedId(manifest.id, renderer.id);
                upsertOwnedItem(messageRenderers, manifest.id, rendererId, {
                    pluginId: manifest.id,
                    value: {
                        ...renderer,
                        id: rendererId,
                    },
                });
                notifyRegistryChanged();
            },
            registerMessageDisplayMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:display");
                upsertOwnedPluginItem(messageDisplayMiddlewares, manifest.id, {
                    pluginId: manifest.id,
                    value: middleware,
                });
            },
            registerMessageAction(action) {
                requireDeclaredPluginPermission(manifest, "ui:message-actions");
                const actionId = pluginScopedId(manifest.id, action.id);
                upsertOwnedItem(messageActions, manifest.id, actionId, {
                    pluginId: manifest.id,
                    value: { ...action, id: actionId },
                });
                notifyRegistryChanged();
            },
            registerComposerAction(action) {
                requireDeclaredPluginPermission(manifest, "ui:composer");
                const actionId = pluginScopedId(manifest.id, action.id);
                upsertOwnedItem(composerActions, manifest.id, actionId, {
                    pluginId: manifest.id,
                    value: { ...action, id: actionId },
                });
                notifyRegistryChanged();
            },
            registerComposerOption(option) {
                requireDeclaredPluginPermission(manifest, "ui:composer");
                const optionId = pluginScopedId(manifest.id, option.id);
                upsertOwnedItem(composerOptions, manifest.id, optionId, {
                    pluginId: manifest.id,
                    value: {
                        ...option,
                        id: optionId,
                    },
                });
                notifyRegistryChanged();
            },
            registerHeaderAction(action) {
                requireDeclaredPluginPermission(manifest, "ui:header");
                const actionId = pluginScopedId(manifest.id, action.id);
                upsertOwnedItem(headerActions, manifest.id, actionId, {
                    pluginId: manifest.id,
                    value: {
                        ...action,
                        id: actionId,
                    },
                });
                notifyRegistryChanged();
            },
            confirm(options) {
                requireDeclaredPluginPermission(manifest, "ui:modals");
                return new Promise<boolean>((resolve) => {
                    pendingConfirms.push({
                        id: createId("confirm"),
                        pluginId: manifest.id,
                        options,
                        resolve,
                    });
                    notifyRegistryChanged();
                });
            },
            openModal(modal) {
                requireDeclaredPluginPermission(manifest, "ui:modals");
                const modalId = pluginScopedId(
                    manifest.id,
                    `${modal.id}-${createId("modal")}`,
                );
                modalInstances.push({
                    pluginId: manifest.id,
                    value: {
                        ...modal,
                        id: modalId,
                        pluginId: manifest.id,
                    },
                });
                notifyRegistryChanged();

                return () => closePluginModal(modalId);
            },
            addStyles(cssText) {
                requireDeclaredPluginPermission(manifest, "ui:styles");
                const styles = pluginStyles.get(manifest.id) ?? new Map();
                const existing = styles.get(cssText);

                if (existing) {
                    return () => removePluginStyle(manifest.id, cssText, existing);
                }

                const style = document.createElement("style");
                style.dataset.pluginId = manifest.id;
                style.textContent = cssText;
                document.head.append(style);
                styles.set(cssText, style);
                pluginStyles.set(manifest.id, styles);

                return () => removePluginStyle(manifest.id, cssText, style);
            },
            setComposerState(state) {
                requireDeclaredPluginPermission(manifest, "ui:composer-state");
                const nextState = {
                    ...(typeof state.disabled === "boolean"
                        ? { disabled: state.disabled }
                        : {}),
                    ...(typeof state.placeholder === "string"
                        ? { placeholder: state.placeholder }
                        : {}),
                };

                if (Object.keys(nextState).length === 0) {
                    composerStateOverrides.delete(manifest.id);
                } else {
                    composerStateOverrides.set(manifest.id, nextState);
                }
                notifyRegistryChanged();
            },
        },
        chat: {
            registerInputMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:input");
                upsertOwnedPluginItem(inputMiddlewares, manifest.id, {
                    pluginId: manifest.id,
                    value: middleware,
                });
            },
            registerPromptContextMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:prompt-context");
                upsertOwnedPluginItem(promptContextMiddlewares, manifest.id, {
                    pluginId: manifest.id,
                    value: middleware,
                });
            },
            registerPromptInjector(injector) {
                requireDeclaredPluginPermission(manifest, "chat:prompt-inject");
                upsertOwnedPluginItem(promptInjectors, manifest.id, {
                    pluginId: manifest.id,
                    value: injector,
                });
            },
            registerPromptMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:prompt");
                upsertOwnedPluginItem(promptMiddlewares, manifest.id, {
                    pluginId: manifest.id,
                    value: middleware,
                });
            },
            registerOutputMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:output");
                if (typeof middleware === "function") {
                    upsertOwnedPluginItem(outputMiddlewares, manifest.id, {
                        pluginId: manifest.id,
                        value: {
                            id: createId("output-middleware"),
                            run: middleware,
                        },
                    });
                    return;
                }

                const middlewareId = pluginScopedId(manifest.id, middleware.id);
                upsertOwnedItem(outputMiddlewares, manifest.id, middlewareId, {
                    pluginId: manifest.id,
                    value: {
                        ...middleware,
                        id: middlewareId,
                    },
                });
            },
            registerMessageUpdateMiddleware(middleware) {
                requireDeclaredPluginPermission(manifest, "chat:message-update");
                upsertOwnedPluginItem(messageUpdateMiddlewares, manifest.id, {
                    pluginId: manifest.id,
                    value: middleware,
                });
            },
        },
        presets: {
            registerMacro(name, resolver) {
                requireDeclaredPluginPermission(manifest, "presets:macros");
                registerOwnedMapValue(macroResolvers, name.trim(), {
                    pluginId: manifest.id,
                    value: resolver,
                });
            },
            resolveMacros(text, options) {
                requireDeclaredPluginPermission(manifest, "presets:macros");
                const handler = presetHandlers.resolveMacros;

                if (!handler) {
                    throw new Error("Plugin macro resolution API is not available.");
                }

                return handler(text, options);
            },
            compileMessages(preset, context) {
                requireDeclaredPluginPermission(manifest, "presets:compile");
                return compilePresetMessages(preset, context);
            },
        },
        messages: {
            content(message) {
                return getMessageContent(message);
            },
        },
        util: {
            createId(prefix) {
                return createId(prefix);
            },
            isAbortError(error) {
                return isAbortError(error);
            },
        },
        connections: {
            registerProvider(provider) {
                requireDeclaredPluginPermission(manifest, "connections:providers");
                const registered = registerOwnedMapValue(
                    connectionProviders,
                    provider.id,
                    {
                        pluginId: manifest.id,
                        value: provider,
                    },
                );
                if (registered) {
                    notifyRegistryChanged();
                }
            },
            hasApiKey(profileId) {
                requireConnectionSecretAccess(manifest, capabilities);
                const profile = connectionAccessHandlers.getProfile?.(profileId);
                const apiKey =
                    profile && "apiKey" in profile.config
                        ? profile.config.apiKey
                        : undefined;
                return typeof apiKey === "string" && Boolean(apiKey.trim());
            },
            getProfileWithSecrets(profileId) {
                requireConnectionSecretAccess(manifest, capabilities);
                const profile = connectionAccessHandlers.getProfile?.(profileId);
                return profile ? structuredClone(profile) : undefined;
            },
        },
        host: pluginHost(manifest, capabilities),
        formatting: {
            formatInstructPrompt,
            formatCustomInstructPrompt,
            formatTextCompletionPrompt(messages, formatting, modelName = "") {
                if (formatting.instructTemplate === "custom") {
                    return formatCustomInstructPrompt(messages, formatting);
                }
                if (formatting.instructTemplate === "none") {
                    return messages
                        .map((message) => messageContentToText(message.content))
                        .join("\n");
                }
                return formatInstructPrompt(
                    messages,
                    formatting.instructTemplate ?? "auto",
                    modelName,
                    formatting,
                );
            },
        },
        commands: {
            register(command) {
                requireDeclaredPluginPermission(manifest, "commands:register");
                const name = command.name.trim().toLowerCase();
                if (!/^[a-z0-9_-]{1,32}$/.test(name)) {
                    throw new Error(
                        "Plugin commands need a 1-32 character command name.",
                    );
                }
                if (!command.description.trim()) {
                    throw new Error(`Plugin command "/${name}" needs a description.`);
                }
                const value = { ...command, name };
                const registered = registerOwnedMapValue(composerCommands, name, {
                    pluginId: manifest.id,
                    value,
                });
                if (registered) notifyRegistryChanged();
                return () => {
                    const current = composerCommands.get(name);
                    if (current?.pluginId === manifest.id) {
                        composerCommands.delete(name);
                        notifyRegistryChanged();
                    }
                };
            },
        },
        tools: {
            registerTool(tool) {
                requireDeclaredPluginPermission(manifest, "tools:register");
                const name = tool.name.trim();

                if (!name) {
                    throw new Error("Plugin tools need a non-empty name.");
                }

                if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
                    throw new Error(
                        `Plugin tool "${name}" must use only letters, numbers, underscores, or hyphens.`,
                    );
                }

                if (!tool.description.trim()) {
                    throw new Error(`Plugin tool "${name}" needs a description.`);
                }

                const registered = registerOwnedMapValue(pluginTools, name, {
                    pluginId: manifest.id,
                    value: {
                        ...tool,
                        name,
                    },
                });

                if (registered) {
                    notifyRegistryChanged();
                }

                return () => {
                    const current = pluginTools.get(name);
                    if (current?.pluginId === manifest.id && current.value === tool) {
                        pluginTools.delete(name);
                        notifyRegistryChanged();
                    }
                };
            },
        },
        storage,
        settings: {
            async register<T = Record<string, unknown>>(
                definition: PluginSettingsDefinition<T>,
            ): Promise<PluginSettingsHandle<T>> {
                const key = definition.key?.trim() || "settings";
                let recordsForPlugin = pluginSettingsRecords.get(manifest.id);
                if (!recordsForPlugin) {
                    recordsForPlugin = new Map();
                    pluginSettingsRecords.set(manifest.id, recordsForPlugin);
                }

                let record = recordsForPlugin.get(key) as
                    | RegisteredSettingsRecord<T>
                    | undefined;
                if (!record) {
                    record = {
                        pluginId: manifest.id,
                        key,
                        initialized: false,
                        listeners: new Set(),
                        writeQueue: Promise.resolve(),
                    };
                    recordsForPlugin.set(key, record as RegisteredSettingsRecord);
                }

                await record.writeQueue;
                record.definition = definition;
                if (!record.initialized) {
                    const raw = await storage.getJson(key, definition.defaultValues);
                    record.currentValue = definition.normalize
                        ? definition.normalize(raw)
                        : raw;
                    record.initialized = true;
                } else if (definition.normalize) {
                    record.currentValue = definition.normalize(record.currentValue);
                }

                notifyRegistryChanged();

                const handle: PluginSettingsHandle<T> = {
                    get() {
                        return record!.currentValue as T;
                    },
                    async set(patchOrNext) {
                        return updatePluginSettingsValue(
                            manifest.id,
                            key,
                            patchOrNext,
                            storage,
                        );
                    },
                    subscribe(listener) {
                        record!.listeners.add(listener);
                        return () => record!.listeners.delete(listener);
                    },
                };

                return handle;
            },
            get<T = Record<string, unknown>>(key = "settings"): T | undefined {
                return pluginSettingsRecords.get(manifest.id)?.get(key)?.currentValue;
            },
            async set<T = Record<string, unknown>>(
                patchOrNext: Partial<T> | T,
                key = "settings",
            ): Promise<T> {
                return updatePluginSettingsValue<T>(
                    manifest.id,
                    key,
                    patchOrNext,
                    storage,
                );
            },
            subscribe<T = Record<string, unknown>>(
                listener: (settings: T) => void,
                key = "settings",
            ): () => void {
                return subscribeToPluginSettings(manifest.id, key, listener);
            },
        },
        events: pluginEvents(manifest),
    };
}

function requireConnectionSecretAccess(
    manifest: PluginManifest,
    capabilities: PluginApiCapabilities,
) {
    requireDeclaredPluginPermission(manifest, "connections:secrets");

    // Bundled extensions ship with the app, so the app is the one shipping the
    // code that reads the secret. Every other plugin has to be approved by the
    // user at runtime, because install consent only covers what the artifact
    // *declares*.
    if (manifest.source === "core" && capabilities.coreConnectionSecrets === true) {
        return;
    }

    if (capabilities.grantedPermissions?.includes("connections:secrets")) {
        return;
    }

    throw new Error(
        `${manifest.name} needs your approval to read connection secrets. Open Options > Plugins, select ${manifest.name}, and enable "Use connection secrets" under Approvals.`,
    );
}

/**
 * Gate for `api.host`: the manifest must declare `server:process`, the plugin
 * must not be a bundled extension (core extensions never have a server
 * module), and the user must have approved it separately in Options > Plugins.
 */
function requirePluginHostAccess(
    manifest: PluginManifest,
    capabilities: PluginApiCapabilities,
) {
    requireDeclaredPluginPermission(manifest, "server:process");

    if (manifest.source === "core") {
        throw new Error(
            `${manifest.name} is a core extension and cannot run a server module.`,
        );
    }

    if (capabilities.grantedPermissions?.includes("server:process")) {
        return;
    }

    throw new Error(
        `${manifest.name} needs your approval to run programs on your computer. Open Options > Plugins, select ${manifest.name}, and enable "Run programs on your computer" under Approvals.`,
    );
}

function pluginHost(
    manifest: PluginManifest,
    capabilities: PluginApiCapabilities,
): PluginHostApi {
    return {
        async fetch(path, init = {}) {
            requirePluginHostAccess(manifest, capabilities);
            assertPluginHostPath(path);

            return localApiFetch(
                pluginHostUrl(manifest.id, path),
                pluginHostRequestInit(init),
            );
        },
    };
}

/**
 * A host path is appended to `/api/plugins/{id}/host`, so anything that could
 * climb out of that prefix (or turn it into another URL) is refused here.
 */
function assertPluginHostPath(path: unknown): asserts path is string {
    if (typeof path !== "string" || !path.length) {
        throw new Error('Plugin host fetch needs a path such as "/status".');
    }

    if (/[\u0000-\u001f\u007f]/.test(path)) {
        throw new Error("Plugin host path cannot contain control characters.");
    }

    if (path.includes("\\")) {
        throw new Error('Plugin host path cannot contain backslashes; use "/".');
    }

    if (!path.startsWith("/")) {
        throw new Error(
            `Plugin host path must start with "/" (relative to the plugin's server module), got "${path}".`,
        );
    }

    const [pathname] = path.split(/[?#]/);

    if (pathname.includes("//")) {
        throw new Error(
            'Plugin host path cannot contain empty segments ("//"); use a single slash.',
        );
    }

    if (
        pathname
            .slice(1)
            .split("/")
            .some((segment) => segment === "." || segment === "..")
    ) {
        throw new Error('Plugin host path cannot contain "." or ".." segments.');
    }

    for (const segment of pathname.slice(1).split("/")) {
        let decoded: string;

        try {
            decoded = decodeURIComponent(segment);
        } catch {
            throw new Error("Plugin host path contains malformed percent-encoding.");
        }

        // Percent-encoded variants ("%2e%2e", "%2f") must not sneak past the
        // raw checks: the server decodes before it routes.
        if (decoded === "." || decoded === "..") {
            throw new Error('Plugin host path cannot contain "." or ".." segments.');
        }

        if (decoded.includes("/") || decoded.includes("\\")) {
            throw new Error("Plugin host path segments cannot contain slashes.");
        }

        if (/[\u0000-\u001f\u007f]/.test(decoded)) {
            throw new Error("Plugin host path cannot contain control characters.");
        }
    }
}

/**
 * `credentials` and `mode` stay the app's choice: a plugin must not be able to
 * opt into sending cookies elsewhere or force a different fetch mode.
 */
function pluginHostRequestInit(init: RequestInit): RequestInit {
    const next: RequestInit = { ...init };
    delete next.credentials;
    delete next.mode;
    return next;
}

function pluginHostUrl(pluginId: string, path: string) {
    return `/api/plugins/${encodeURIComponent(pluginId)}/host${path}`;
}

function pluginLogger(manifest: PluginManifest): PluginLoggerApi {
    const logger = createClientLogger(manifest.id);
    return {
        info: (message: string, detail?: Record<string, unknown>) =>
            logger.info(message, detail),
        debug: (message: string, detail?: Record<string, unknown>) =>
            logger.debug(message, detail),
        warn: (message: string, detail?: Record<string, unknown>) =>
            logger.warn(message, detail),
        error: (message: string, error?: unknown) => logger.error(message, error),
    };
}

export function createAdapterFromPluginProvider(
    providerId: string,
    profile: ConnectionProfile,
): ConnectionAdapter | undefined {
    const provider = getPluginConnectionProvider(providerId);
    return provider?.createAdapter(profile);
}

function pluginModel(manifest: PluginManifest): PluginModelApi {
    return {
        estimateTokens(messages) {
            requireDeclaredPluginPermission(manifest, "model:generate");

            if (!Array.isArray(messages)) {
                throw new Error("Plugin token estimate requires a message array.");
            }

            return estimateChatGenerationMessages(messages);
        },
        async generate(request) {
            requireDeclaredPluginPermission(manifest, "model:generate");
            const handler = modelHandlers.generate;

            if (!handler) {
                throw new Error("Plugin model generate API is not available.");
            }

            return handler(request);
        },
        getContextBudget(request) {
            requireDeclaredPluginPermission(manifest, "model:generate");
            const handler = modelHandlers.getContextBudget;

            if (!handler) {
                throw new Error("Plugin model context budget API is not available.");
            }

            return handler(request);
        },
    };
}

function pluginActions(manifest: PluginManifest): PluginActionsApi {
    return {
        async sendMessage(content, options) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.sendMessage;

            if (!handler) {
                throw new Error("Plugin sendMessage action is not available.");
            }

            await handler(content, options);
        },
        async injectMessage(role, content, options) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.injectMessage;

            if (!handler) {
                throw new Error("Plugin injectMessage action is not available.");
            }

            await handler(role, content, {
                ...options,
                pluginId: manifest.id,
            });
        },
        async editMessage(messageId, content) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.editMessage;

            if (!handler) {
                throw new Error("Plugin editMessage action is not available.");
            }

            await handler(messageId, content);
        },
        async generateResponse() {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.generateResponse;

            if (!handler) {
                throw new Error("Plugin generateResponse action is not available.");
            }

            await handler();
        },
        async switchCharacter(characterId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.switchCharacter;

            if (!handler) {
                throw new Error("Plugin switchCharacter action is not available.");
            }

            await handler(characterId);
        },
        async listCharacters() {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.listCharacters;
            if (!handler)
                throw new Error("Plugin listCharacters action is not available.");
            return handler();
        },
        async getCharacter(characterId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.getCharacter;
            if (!handler) throw new Error("Plugin getCharacter action is not available.");
            return handler(characterId);
        },
        createBlankCharacter(name) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.createBlankCharacter;
            if (!handler) {
                throw new Error("Plugin createBlankCharacter action is not available.");
            }
            return handler(name);
        },
        createBlankPersona(name) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.createBlankPersona;
            if (!handler) {
                throw new Error("Plugin createBlankPersona action is not available.");
            }
            return handler(name);
        },
        async updateCharacter(characterId, patch) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.updateCharacter;
            if (!handler)
                throw new Error("Plugin updateCharacter action is not available.");
            await handler(characterId, patch);
        },
        async createCharacter(character) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.createCharacter;
            if (!handler)
                throw new Error("Plugin createCharacter action is not available.");
            return handler(character);
        },
        async listPersonas() {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.listPersonas;
            if (!handler) throw new Error("Plugin listPersonas action is not available.");
            return handler();
        },
        async getPersona(personaId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.getPersona;
            if (!handler) throw new Error("Plugin getPersona action is not available.");
            return handler(personaId);
        },
        async updatePersona(personaId, patch) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.updatePersona;
            if (!handler)
                throw new Error("Plugin updatePersona action is not available.");
            await handler(personaId, patch);
        },
        async createPersona(persona) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.createPersona;
            if (!handler)
                throw new Error("Plugin createPersona action is not available.");
            return handler(persona);
        },
        async createLorebook(data) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.createLorebook;
            if (!handler)
                throw new Error("Plugin createLorebook action is not available.");
            return handler(data);
        },
        async getLorebook(lorebookId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.getLorebook;
            if (!handler) throw new Error("Plugin getLorebook action is not available.");
            return handler(lorebookId);
        },
        async addLorebookEntry(lorebookId, entry) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.addLorebookEntry;
            if (!handler)
                throw new Error("Plugin addLorebookEntry action is not available.");
            await handler(lorebookId, entry);
        },
        async updateLorebookEntry(lorebookId, entryId, patch) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.updateLorebookEntry;
            if (!handler)
                throw new Error("Plugin updateLorebookEntry action is not available.");
            await handler(lorebookId, entryId, patch);
        },
        async deleteLorebookEntry(lorebookId, entryId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.deleteLorebookEntry;
            if (!handler)
                throw new Error("Plugin deleteLorebookEntry action is not available.");
            await handler(lorebookId, entryId);
        },
        async listChats() {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.listChats;
            if (!handler) throw new Error("Plugin listChats action is not available.");
            return handler();
        },
        async getChat(chatId) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.getChat;
            if (!handler) throw new Error("Plugin getChat action is not available.");
            return handler(chatId);
        },
        async updateChatMetadata(chatId, patch) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = appActionHandlers.updateChatMetadata;
            if (!handler)
                throw new Error("Plugin updateChatMetadata action is not available.");
            await handler(chatId, patch);
        },
        setCharacterPresence(status) {
            requireDeclaredPluginPermission(manifest, "actions");

            if (!["online", "away", "dnd", "offline"].includes(status)) {
                throw new Error(`Unsupported character presence status: ${status}`);
            }

            characterPresenceOverrides.set(manifest.id, status);
            notifyRegistryChanged();
        },
        setDraft(text) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = draftActionHandlers.setDraft;

            if (!handler) {
                throw new Error("Plugin setDraft action is not available.");
            }

            handler(text);
        },
        insertDraft(text) {
            requireDeclaredPluginPermission(manifest, "actions");
            const handler = draftActionHandlers.insertDraft;

            if (!handler) {
                throw new Error("Plugin insertDraft action is not available.");
            }

            handler(text);
        },
    };
}

function pluginEvents(manifest: PluginManifest): PluginEventsApi {
    return {
        on(eventName, listener) {
            requireDeclaredPluginPermission(manifest, "events");
            return subscribeToPluginEvent(eventName, listener, manifest.id);
        },
        emit(eventName, payload) {
            requireDeclaredPluginPermission(manifest, "events");
            emitPluginEvent(eventName, payload);
        },
    };
}

function pluginScopedId(pluginId: string, itemId: string) {
    return itemId.startsWith(`${pluginId}:`) ? itemId : `${pluginId}:${itemId}`;
}

function notifyRegistryChanged() {
    for (const listener of listeners) {
        callRegistryCallback("registry listener", listener);
    }
}

function callPluginCallback(pluginId: string, action: string, callback: () => void) {
    try {
        callback();
    } catch (error) {
        warnPluginCallbackError(pluginId, action, error);
    }
}

function callRegistryCallback(action: string, callback: () => void) {
    try {
        callback();
    } catch (error) {
        clientLogger.warn(`Plugin ${action} failed`, error);
    }
}

function warnPluginCallbackError(pluginId: string, action: string, error: unknown) {
    const displayName = pluginId === "app" ? "app" : getPluginDisplayName(pluginId);
    createClientLogger(pluginId).warn(`Plugin ${displayName} ${action} failed`, error);
}

function enabledValues<T>(items: Array<Owned<T>>) {
    return items
        .filter((item) => isPluginEnabled(item.pluginId))
        .map((item) => item.value);
}

function removeOwnedItems<T>(items: Array<Owned<T>>, pluginId: string) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
        if (items[index].pluginId === pluginId) {
            items.splice(index, 1);
        }
    }
}

function removePluginStyle(pluginId: string, cssText: string, style: HTMLStyleElement) {
    const styles = pluginStyles.get(pluginId);

    if (styles?.get(cssText) === style) {
        styles.delete(cssText);
    }
    style.remove();

    if (styles?.size === 0) {
        pluginStyles.delete(pluginId);
    }
}

function upsertOwnedItem<T extends { id: string }>(
    items: Array<Owned<T>>,
    pluginId: string,
    itemId: string,
    item: Owned<T>,
) {
    const index = items.findIndex(
        (current) => current.pluginId === pluginId && current.value.id === itemId,
    );

    if (index >= 0) {
        items[index] = item;
    } else {
        items.push(item);
    }
}

function upsertOwnedPluginItem<T>(
    items: Array<Owned<T>>,
    pluginId: string,
    item: Owned<T>,
) {
    const index = items.findIndex((current) => current.pluginId === pluginId);

    if (index >= 0) {
        items[index] = item;
    } else {
        items.push(item);
    }
}

function removeOwnedMapValues<T>(items: Map<string, Owned<T>>, pluginId: string) {
    for (const [key, item] of items) {
        if (item.pluginId === pluginId) {
            items.delete(key);
        }
    }
}

function registerOwnedMapValue<T>(
    items: Map<string, Owned<T>>,
    key: string,
    item: Owned<T>,
) {
    const current = items.get(key);

    if (current && current.pluginId !== item.pluginId) {
        createClientLogger(item.pluginId).warn(
            `Plugin ${getPluginDisplayName(item.pluginId)} tried to register duplicate plugin key "${key}" already owned by ${getPluginDisplayName(current.pluginId)}.`,
        );
        return false;
    }

    items.set(key, item);
    return true;
}
