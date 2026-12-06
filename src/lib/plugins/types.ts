import type { ComponentChildren, VNode } from "preact";

import type {
    ChatMode,
    ChatMetadata,
    ChatSession,
    Message,
    SmileyCharacter,
    SmileyPersona,
    UserStatus,
} from "#frontend/types";
import type { CharacterSummary, TavernCardDataV2 } from "../characters/types";
import type { ChatMetadataPatch } from "../api/client";
import type { ChatSummary } from "../chats/types";
import type { PersonaSummary } from "../personas/types";
import type { Lorebook, LorebookEntry, LorebookSummary } from "../lorebooks/types";

import type { ConnectionProfile, ConnectionSettings } from "../connections/config";
import type {
    ChatGenerationMessage,
    ChatGenerationResult,
    ConnectionAdapter,
    ToolDefinition,
} from "../connections/types";
import type { InstructTemplateId } from "../instruct";
import type {
    PluginCapabilityProvision,
    PluginCapabilityRequirement,
} from "./capabilities";
import type { PluginServicesApi } from "./service-types";

export type {
    EmbeddingsError,
    EmbeddingsErrorCode,
    EmbeddingsInfo,
    EmbeddingsService,
    ServiceHandle,
    ServiceHandleStatus,
    ServiceProvision,
    ServiceStatus,
} from "./service-types";
import type { LorebookCollection } from "../lorebooks/types";
import type { MessageFormattingOptions } from "../message-formatting/quote-highlighting";
import type { AppPreferences } from "../preferences/types";
import type { MacroContext } from "../presets/macros";
import type {
    PresetCollection,
    PresetFormattingSettings,
    SmileyPreset,
} from "../presets/types";
import type {
    PromptBuildContext,
    PromptGenerationTrigger,
    PromptContextMiddleware,
    PromptInjection,
    PromptInjector,
} from "../prompt/types";

export const PLUGIN_CATEGORIES = [
    "interface",
    "input-output",
    "automation",
    "connections",
    "tools",
    "memory-lore",
    "other",
] as const;

export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

/**
 * Plugin API contract this app build exposes. A plugin manifest declares the
 * contract it was built against with `apiVersion`; anything newer is refused.
 * Bump this when the plugin surface breaks in a way an old plugin cannot
 * survive.
 */
export const PLUGIN_API_VERSION = 1;

export const PLUGIN_CATEGORY_LABELS: Record<PluginCategory, string> = {
    interface: "Interface",
    "input-output": "Input & Output",
    automation: "Automation",
    connections: "Connections",
    tools: "Tools",
    "memory-lore": "Memory & Lore",
    other: "Other",
};

/**
 * How the plugin's optional server module (`serverMain`) is doing right now.
 *
 * Filled by the server on `GET /api/plugins` when the manifest declares a
 * server module. `lastRequestError` keeps the most recent failure from one of
 * this plugin's `/host` calls, so a settings panel can explain why the last
 * request failed without logging to the console.
 */
export type PluginServerStatus = {
    state: "running" | "stopped" | "error";
    error?: string;
    lastRequestError?: string;
};

export type PluginManifest = {
    id: string;
    name: string;
    version: string;
    description?: string;
    main: string;
    styles?: string[];
    /**
     * Optional icon path inside the plugin folder (`assets/icon.png`).
     * Rendered as an image; SVG works because it loads through `<img>`.
     */
    icon?: string;
    /** Resolved `/plugins/...` URL for `icon`, filled by the server. */
    iconUrl?: string;
    /**
     * Optional server module the Bun server runs on this machine
     * (`server/main.ts` inside the plugin folder). Declaring it requires the
     * `server:process` permission *and* a separate user approval before the
     * browser side can reach it through `api.host`.
     */
    serverMain?: string;
    /**
     * Runtime state of `serverMain`, computed by the server when the manifest
     * declares one; never stored in `plugin.json`.
     */
    serverStatus?: PluginServerStatus;
    permissions?: string[];
    /**
     * Capabilities this plugin registers through `api.services.provide`, such as
     * `{ id: "embeddings", version: 1 }`. `plugin.json` also accepts `"embeddings@1"`.
     */
    provides?: PluginCapabilityProvision[];
    /**
     * Capabilities this plugin reads through `api.services.use`. A requirement is
     * hard unless `optional` is true: a plugin with an unmet hard requirement
     * cannot be enabled. `plugin.json` also accepts `"embeddings@1"` (hard).
     */
    requires?: PluginCapabilityRequirement[];
    /**
     * Version of the plugin API contract the plugin was built against. Missing
     * means the original contract (`PLUGIN_API_VERSION` 1).
     */
    apiVersion?: number;
    /** Oldest SmileyChat release that can run this plugin. */
    minAppVersion?: string;
    /**
     * Why this plugin cannot run in the current app build. Computed by the
     * server during discovery from `apiVersion` / `minAppVersion`; never stored
     * in `plugin.json`.
     */
    compatibilityError?: string;
    /** The state a plugin ships with, before a user or profile changes it. */
    defaultEnabled?: boolean;
    enabled?: boolean;
    entryUrl?: string;
    styleUrls?: string[];
    source?: "core" | "user";
    category?: PluginCategory;
    install?: PluginInstallMetadata;
};

export type PluginInstallMetadata =
    | {
          source: "registry";
          pluginId: string;
          artifactUrl: string;
          repository?: string;
          installedAt: string;
      }
    | {
          source: "manual-artifact";
          artifactUrl: string;
          installedAt: string;
          unverified: true;
      };

export type LoadedPlugin = {
    manifest: PluginManifest;
    status: "loaded" | "error";
    error?: string;
};

export type PluginAppSnapshot = {
    mode: ChatMode;
    activeChat?: ChatSession;
    messages: Message[];
    character: SmileyCharacter;
    characterPresence: PluginCharacterPresence;
    persona: SmileyPersona;
    userStatus: UserStatus;
    connectionSettings: ConnectionSettings;
    lorebooks: LorebookCollection;
    preferences: AppPreferences;
    presetCollection: PresetCollection;
};

export type PluginCharacterPresenceStatus = UserStatus;

export type PluginCharacterPresence = {
    status: PluginCharacterPresenceStatus;
    sourcePluginIds: string[];
};

export type PluginSettingBaseField = {
    key: string;
    label: string;
    description?: string;
    disabled?: boolean;
};

export type PluginSettingToggleField = PluginSettingBaseField & {
    type: "toggle" | "checkbox";
};

export type PluginSettingTextField = PluginSettingBaseField & {
    type: "text";
    placeholder?: string;
};

export type PluginSettingTextareaField = PluginSettingBaseField & {
    type: "textarea";
    placeholder?: string;
    rows?: number;
};

export type PluginSettingNumberField = PluginSettingBaseField & {
    type: "number";
    min?: number;
    max?: number;
    step?: number;
    integer?: boolean;
};

export type PluginSettingSelectOption = {
    value: string;
    label: string;
};

export type PluginSettingSelectField = PluginSettingBaseField & {
    type: "select";
    options: PluginSettingSelectOption[];
};

export type PluginSettingField =
    | PluginSettingToggleField
    | PluginSettingTextField
    | PluginSettingTextareaField
    | PluginSettingNumberField
    | PluginSettingSelectField;

export type PluginSettingsDefinition<T = Record<string, unknown>> = {
    /** The storage key under plugin storage. Defaults to "settings". */
    key?: string;
    /** Default settings returned when storage is empty. */
    defaultValues: T;
    /** Optional normalizer to sanitize/migrate raw JSON from storage. */
    normalize?: (value: unknown) => T;
    /** Optional validator. Throw an error or return an error message string to reject a save. */
    validate?: (value: T) => void | string | Promise<void | string>;
    /** Optional declarative fields for automatic UI generation. */
    fields?: PluginSettingField[];
};

export type PluginSettingsHandle<T = Record<string, unknown>> = {
    /** Returns current in-memory cached settings synchronously. */
    get(): T;
    /** Update settings in memory and persist them immediately. */
    set(patchOrNext: Partial<T> | T): Promise<T>;
    /** Subscribe to settings changes. Returns an unsubscribe function. */
    subscribe(listener: (settings: T) => void): () => void;
};

export type PluginSettingsPanelProps<T = any> = {
    pluginId: string;
    storage: PluginStorageApi;
    snapshot: PluginAppSnapshot;
    settings?: T;
    updateSettings?: (patchOrNext: Partial<T> | T) => void;
    requestState?: "idle" | "loading" | "success" | "error";
    statusMessage?: string;
};

export type PluginSettingsPanel<T = any> = {
    id: string;
    label: string;
    settingsKey?: string;
    render?: (props: PluginSettingsPanelProps<T>) => ComponentChildren;
    fields?: PluginSettingField[];
};

export type PluginSidebarPanelProps = {
    pluginId: string;
    storage: PluginStorageApi;
    snapshot: PluginAppSnapshot;
};

export type PluginSidebarPanel = {
    id: string;
    label: string;
    side: "left" | "right";
    render: (props: PluginSidebarPanelProps) => ComponentChildren;
};

export type PluginChatDetailsSectionProps = {
    pluginId: string;
    storage: PluginStorageApi;
    snapshot: PluginAppSnapshot;
    updateChatMetadata: (patch: Partial<ChatMetadata>) => void;
};

export type PluginChatDetailsSection = {
    id: string;
    render: (props: PluginChatDetailsSectionProps) => ComponentChildren;
};

/** JSON-compatible values persisted in a plugin-owned character-card namespace. */
export type PluginCharacterExtension = Record<string, unknown>;

export type PluginCharacterDetailsSectionProps = {
    pluginId: string;
    storage: PluginStorageApi;
    snapshot: PluginAppSnapshot;
    character: SmileyCharacter;
    extension: PluginCharacterExtension;
    /**
     * Replaces this plugin's `character.data.extensions[pluginId]` value.
     * The core validates that the value can be stored as JSON before saving.
     */
    updateExtension: (extension: PluginCharacterExtension) => void;
    /** Removes this plugin's character-card namespace without affecting other plugins. */
    clearExtension: () => void;
};

export type PluginCharacterDetailsSection = {
    id: string;
    label: string;
    render: (props: PluginCharacterDetailsSectionProps) => ComponentChildren;
};

export type MessageRenderContext = {
    content: string;
    message: Message;
    mode: ChatMode;
    messageFormatting?: MessageFormattingOptions;
    characterName: string;
    characterAvatarPath?: string;
    /** The message author's resolved character dialogue color, when configured. */
    characterDialogueColor?: string;
};

export type MessageRenderer = {
    id: string;
    priority?: number;
    render: (context: MessageRenderContext) => ComponentChildren;
};

export type PluginMessageActionContext = {
    message: Message;
    content: string;
    snapshot: PluginAppSnapshot;
};

export type PluginMessageAction = {
    id: string;
    label: string;
    renderIcon?: () => VNode;
    run: (context: PluginMessageActionContext) => void | Promise<void>;
};

export type PluginComposerActionContext = {
    draft: string;
    setDraft: (draft: string) => void;
    insertText: (text: string) => void;
    submit: () => void | Promise<void>;
    snapshot: PluginAppSnapshot;
};

export type PluginComposerAction = {
    id: string;
    label: string;
    renderIcon?: () => VNode;
    run: (context: PluginComposerActionContext) => void | Promise<void>;
};

export type PluginComposerOption = {
    id: string;
    label: string;
    renderIcon?: () => VNode;
    run: (context: PluginComposerActionContext) => void | Promise<void>;
};

export type PluginComposerCommandContext = {
    draft: string;
    snapshot: PluginAppSnapshot;
};

export type PluginComposerCommand = {
    /** Command name without the leading slash. */
    name: string;
    description: string;
    run: (
        argumentsText: string,
        context: PluginComposerCommandContext,
    ) => void | Promise<void>;
};

export type PluginHeaderActionContext = {
    snapshot: PluginAppSnapshot;
};

export type PluginHeaderAction = {
    id: string;
    label: string;
    renderIcon?: () => VNode;
    run: (context: PluginHeaderActionContext) => void | Promise<void>;
};

export type ChatPipelineContext = {
    character: SmileyCharacter;
    mode: ChatMode;
    persona: SmileyPersona;
    presetCollection: PresetCollection;
    userStatus: UserStatus;
    messages: Message[];
};

export type ChatInputMiddleware = (
    content: string,
    context: ChatPipelineContext,
) => string | Promise<string>;

export type PromptMiddlewareContext = ChatPipelineContext & {
    promptMessages: ChatGenerationMessage[];
};

export type PromptMiddleware = (
    messages: ChatGenerationMessage[],
    context: PromptMiddlewareContext,
) => ChatGenerationMessage[] | Promise<ChatGenerationMessage[]>;

export type PluginPromptContextMiddleware = PromptContextMiddleware;

export type PluginPromptInjector = PromptInjector;

export type ChatOutputMiddleware = (
    content: string,
    context: ChatOutputMiddlewareContext,
) => string | Promise<string>;

export type ChatOutputMiddlewareContext = ChatPipelineContext & {
    chatId?: string;
    originalPromptMessages: ChatGenerationMessage[];
    result: ChatGenerationResult;
    sourceChat?: ChatSession;
    targetMessageId?: string;
    trigger: PromptGenerationTrigger;
};

export type ChatOutputMiddlewareRegistration = {
    id: string;
    priority?: number;
    run: ChatOutputMiddleware;
};

/** Transforms text for rendering only; it never changes the saved message. */
export type MessageDisplayMiddleware = (
    content: string,
    context: MessageRenderContext,
) => string;

/** Identifies the core operation that changed an existing message. */
export type MessageUpdateKind = "edit" | "swipe" | "update";

export type MessageUpdateMiddlewareContext = {
    chat: ChatSession;
    /** The message before this change. Treat this value as read-only. */
    previousMessage: Message;
    kind: MessageUpdateKind;
};

/**
 * Runs synchronously whenever an existing message changes. Return a replacement
 * message to continue the pipeline, or `undefined` to keep the received message.
 */
export type MessageUpdateMiddleware = (
    message: Message,
    context: MessageUpdateMiddlewareContext,
) => Message | undefined;

export type PluginMacroResolver = (
    context: MacroContext,
    key: string,
) => string | undefined;

export type PluginMacroResolveOptions = Partial<MacroContext>;

export type PluginConnectionProvider = {
    id: string;
    label: string;
    defaultConfig?: Record<string, unknown>;
    promptMode?: "chat" | "text-completion";
    createAdapter: (profile: ConnectionProfile) => ConnectionAdapter;
    renderSettings?: (props: {
        profile: ConnectionProfile;
        disabled?: boolean;
        onChange: (config: Record<string, unknown>) => void;
        onSave: () => void | Promise<void>;
        onTest: () => void | Promise<void>;
    }) => ComponentChildren;
    testConnection?: (profile: ConnectionProfile) => Promise<string>;
};

export type PluginConnectionsApi = {
    registerProvider(provider: PluginConnectionProvider): void;
    /**
     * Requires `connections:secrets` declared *and* granted by the user (core
     * extensions ship with the approval already in place).
     */
    hasApiKey(profileId: string): boolean;
    /**
     * Requires `connections:secrets` declared *and* granted by the user.
     * Returns a detached copy of one profile, including its key.
     */
    getProfileWithSecrets(profileId: string): ConnectionProfile | undefined;
};

/**
 * Reaches the plugin's own server module (`serverMain`) through the app.
 *
 * Requires `server:process` declared *and* granted: declaring it only records
 * intent, and the user approves "Run programs on your computer" in Options >
 * Plugins. `path` is relative to the plugin's server module, so it must start
 * with a single "/" (no "//", no absolute URL, no "." or ".." segment); the
 * request can never leave this plugin's own host. The promise resolves with
 * whatever the module's `handle()` returned, including a 404/503 when the
 * module is missing or the server could not start it.
 */
export interface PluginHostApi {
    fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Text-completion prompt serialization helpers for connection provider plugins. */
export type PluginFormattingApi = {
    formatInstructPrompt(
        messages: ChatGenerationMessage[],
        template: InstructTemplateId,
        modelName?: string,
        formatting?: PresetFormattingSettings,
    ): string;
    formatCustomInstructPrompt(
        messages: ChatGenerationMessage[],
        formatting: PresetFormattingSettings,
    ): string;
    formatTextCompletionPrompt(
        messages: ChatGenerationMessage[],
        formatting: PresetFormattingSettings,
        modelName?: string,
    ): string;
};

export type PluginToolContext = PluginAppSnapshot & {
    /** Signals that the generation invoking this tool has been cancelled. */
    signal?: AbortSignal;
};

export type PluginToolRunResult = {
    content: string;
    images?: string[];
    /** Compact model context to use instead of replaying generated image bytes. */
    imageContext?: string;
    /** Keep this tool's transport-only call/result frames out of saved prompt history. */
    suppressHistoryProtocol?: boolean;
};

export type PluginTool = ToolDefinition & {
    /**
     * Optional chat-scoped access group. Tools from the same plugin share the
     * plugin group by default; integrations such as MCP can provide a finer
     * group for each external server.
     */
    toolGroup?: {
        id: string;
        label?: string;
        category?: "mcp";
    };
    /** Return false when a registered tool is not available in the active chat. */
    isAvailable?: (context: PluginAppSnapshot) => boolean;
    run: (
        args: Record<string, unknown>,
        context: PluginToolContext,
    ) => string | PluginToolRunResult | Promise<string | PluginToolRunResult>;
};

export type PluginStorageApi = {
    getJson<T>(key: string, fallback: T): Promise<T>;
    setJson<T>(key: string, value: T): Promise<void>;
    remove(key: string): Promise<void>;
};

export type PluginEventsApi = {
    on(eventName: string, listener: (payload: unknown) => void): () => void;
    emit(eventName: string, payload?: unknown): void;
};

export type PluginAppDataChangedType =
    | "characters"
    | "lorebooks"
    | "personas"
    | "preferences"
    | "presets";

export type PluginAppDataChangedEvent = {
    type: PluginAppDataChangedType;
};

export type PluginActionsApi = {
    sendMessage(
        content: string,
        options?: { files?: File[]; images?: File[] },
    ): Promise<void>;
    injectMessage(
        role: PluginInjectMessageRole,
        content: string,
        options?: PluginInjectMessageOptions,
    ): Promise<void>;
    editMessage(messageId: string, content: string): Promise<void>;
    generateResponse(): Promise<void>;
    switchCharacter(characterId: string): Promise<void>;
    /**
     * Library reads. Tools need the collection, not just the active card, and
     * the snapshot only carries what the workspace is showing.
     */
    listCharacters(): Promise<CharacterSummary[]>;
    getCharacter(characterId: string): Promise<SmileyCharacter>;
    /**
     * Blank cards built by the app, so a plugin never has to guess which fields
     * a new character or persona needs. Pure: nothing is saved.
     */
    createBlankCharacter(name?: string): SmileyCharacter;
    createBlankPersona(name?: string): SmileyPersona;
    createCharacter(character: SmileyCharacter): Promise<SmileyCharacter>;
    updateCharacter(characterId: string, patch: Partial<TavernCardDataV2>): Promise<void>;
    listPersonas(): Promise<PersonaSummary[]>;
    getPersona(personaId: string): Promise<SmileyPersona>;
    createPersona(persona: SmileyPersona): Promise<SmileyPersona>;
    updatePersona(personaId: string, patch: Partial<SmileyPersona>): Promise<void>;
    createLorebook(data: Partial<Lorebook>): Promise<LorebookSummary>;
    getLorebook(lorebookId: string): Promise<Lorebook>;
    addLorebookEntry(lorebookId: string, entry: Partial<LorebookEntry>): Promise<void>;
    updateLorebookEntry(
        lorebookId: string,
        entryId: string,
        patch: Partial<LorebookEntry>,
    ): Promise<void>;
    deleteLorebookEntry(lorebookId: string, entryId: string): Promise<void>;
    listChats(): Promise<ChatSummary[]>;
    getChat(chatId: string): Promise<ChatSession>;
    updateChatMetadata(chatId: string, patch: ChatMetadataPatch): Promise<void>;
    setCharacterPresence(status: PluginCharacterPresenceStatus): void;
    setDraft(text: string): void;
    insertDraft(text: string): void;
};

export type PluginInjectMessageRole = "character" | "system" | "user";

export type PluginInjectMessageOptions = {
    authorName?: string;
    avatarPath?: string;
    includeInPrompt?: boolean;
    promptRole?: "assistant" | "user" | "system" | "none";
    /** Files are copied into the active chat's local attachment folder. */
    files?: File[];
};

export type PluginComposerStatePatch = {
    disabled?: boolean;
    placeholder?: string;
};

export type PluginModelGenerateRequest = {
    messages: ChatGenerationMessage[];
    modelId?: string;
    onImage?: (url: string) => void;
    presetId?: string;
    profileId?: string;
    signal?: AbortSignal;
    onReasoningToken?: (token: string) => void;
    onToken?: (token: string) => void;
    stream?: boolean;
};

/**
 * The subset of the compile context a plugin can fill in.
 *
 * Mirrors the app's own context without exposing fields plugins have no source
 * for (group joins, outlets, generation overrides), so the published typings
 * cannot promise more than the runtime reads.
 */
export type PluginPresetCompileContext = {
    character: SmileyCharacter;
    messages: Message[];
    mode: ChatMode;
    personaDescription: string;
    personaName: string;
    userStatus: UserStatus;
    formatting?: PresetFormattingSettings;
    isTextCompletion?: boolean;
    historyMessages?: Message[];
};

/**
 * Read-only helpers for the message model.
 *
 * Plugins render and transform message text constantly; without this they each
 * hand-roll the "visible swipe" rule and drift from the app.
 */
export type PluginMessagesApi = {
    /** Text of the active swipe, or an empty string. */
    content(message: Message): string;
};

/** Small pure helpers, exposed so plugins stop reimplementing them. */
export type PluginUtilApi = {
    createId(prefix: string): string;
    isAbortError(error: unknown): boolean;
};

export type PluginModelContextBudgetRequest = {
    profileId?: string;
};

export type PluginModelApi = {
    estimateTokens(messages: ChatGenerationMessage[]): number;
    generate(request: PluginModelGenerateRequest): Promise<ChatGenerationResult>;
    getContextBudget(request?: PluginModelContextBudgetRequest): number;
};

export type PluginNetworkFetchInit = {
    method?: string;
    headers?: HeadersInit;
    body?: string;
    maxResponseBytes?: number;
};

export type PluginNetworkApi = {
    fetch(url: string, init?: PluginNetworkFetchInit): Promise<Response>;
};

export type PluginLoggerApi = {
    info(message: string, detail?: Record<string, unknown>): void;
    debug(message: string, detail?: Record<string, unknown>): void;
    warn(message: string, detail?: Record<string, unknown>): void;
    error(message: string, error?: unknown): void;
};

/**
 * A yes/no question the app renders with its own dialog.
 *
 * Plugins run inside the host page, so letting them render a modal of their own
 * would either duplicate the app's dialog styling or bypass its focus handling.
 * The host draws this one and resolves the promise with the answer.
 */
export type PluginConfirmOptions = {
    title: string;
    message: string;
    /** Extra lines shown under the message. */
    details?: string[];
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
};

export type PluginModalProps = {
    close: () => void;
    snapshot: PluginAppSnapshot | undefined;
};

export type PluginModal = {
    id: string;
    title?: string;
    onClose?: () => void;
    render: (props: PluginModalProps) => ComponentChildren;
};

export type PluginModalInstance = PluginModal & {
    pluginId: string;
};

export type SmileyPluginApi = {
    plugin: PluginManifest;
    state: {
        getSnapshot(): PluginAppSnapshot | undefined;
        subscribe(listener: (snapshot: PluginAppSnapshot) => void): () => void;
    };
    actions: PluginActionsApi;
    model: PluginModelApi;
    services: PluginServicesApi;
    network: PluginNetworkApi;
    logger: PluginLoggerApi;
    ui: {
        h: typeof import("preact").h;
        registerSettingsPanel(panel: PluginSettingsPanel): void;
        registerSidebarPanel(panel: PluginSidebarPanel): void;
        registerChatDetailsSection(section: PluginChatDetailsSection): void;
        registerCharacterDetailsSection(section: PluginCharacterDetailsSection): void;
        registerMessageRenderer(renderer: MessageRenderer): void;
        registerMessageDisplayMiddleware(middleware: MessageDisplayMiddleware): void;
        registerMessageAction(action: PluginMessageAction): void;
        registerComposerAction(action: PluginComposerAction): void;
        registerComposerOption(option: PluginComposerOption): void;
        registerHeaderAction(action: PluginHeaderAction): void;
        openModal(modal: PluginModal): () => void;
        confirm(options: PluginConfirmOptions): Promise<boolean>;
        addStyles(cssText: string): () => void;
        setComposerState(state: PluginComposerStatePatch): void;
    };
    chat: {
        registerInputMiddleware(middleware: ChatInputMiddleware): void;
        registerPromptContextMiddleware(middleware: PluginPromptContextMiddleware): void;
        registerPromptInjector(injector: PluginPromptInjector): void;
        registerPromptMiddleware(middleware: PromptMiddleware): void;
        registerOutputMiddleware(
            middleware: ChatOutputMiddleware | ChatOutputMiddlewareRegistration,
        ): void;
        registerMessageUpdateMiddleware(middleware: MessageUpdateMiddleware): void;
    };
    presets: {
        registerMacro(name: string, resolver: PluginMacroResolver): void;
        resolveMacros(text: string, options?: PluginMacroResolveOptions): string;
        /**
         * Compiles one preset into ordered chat-completion messages. Passing
         * `undefined` compiles the default prompt order, which is what a plugin
         * wants when its pass only needs history plus a task instruction.
         */
        compileMessages(
            preset: SmileyPreset | undefined,
            context: PluginPresetCompileContext,
        ): ChatGenerationMessage[];
    };
    messages: PluginMessagesApi;
    util: PluginUtilApi;
    connections: PluginConnectionsApi;
    host: PluginHostApi;
    formatting: PluginFormattingApi;
    commands: {
        register(command: PluginComposerCommand): () => void;
    };
    tools: {
        /** Returns a disposer so dynamic tool sources can be refreshed safely. */
        registerTool(tool: PluginTool): () => void;
    };
    storage: PluginStorageApi;
    settings: {
        register<T = Record<string, unknown>>(
            definition: PluginSettingsDefinition<T>,
        ): Promise<PluginSettingsHandle<T>>;
        get<T = Record<string, unknown>>(key?: string): T | undefined;
        set<T = Record<string, unknown>>(
            patchOrNext: Partial<T> | T,
            key?: string,
        ): Promise<T>;
        subscribe<T = Record<string, unknown>>(
            listener: (settings: T) => void,
            key?: string,
        ): () => void;
    };
    events: PluginEventsApi;
};

export type {
    PromptBuildContext,
    PromptContextMiddleware,
    PromptInjection,
    PromptInjector,
};

export type SmileyPluginModule = {
    activate: (
        api: SmileyPluginApi,
    ) => void | (() => void) | Promise<void | (() => void)>;
};
