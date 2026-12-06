import "./App.css";

import { computed } from "@preact/signals";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import { ChatWorkspace } from "#frontend/features/chat/chat-workspace";
import { ChatPayloadModal } from "#frontend/features/chat/chat-payload-modal";
import {
    PluginConfirmHost,
    PluginModalHost,
} from "#frontend/features/plugins/plugin-surfaces";

import {
    loadAppPreferences,
    loadConnectionSecrets,
    loadConnectionSettings as loadConnectionSettingsRequest,
    clearLorebookCache,
    loadLorebookSummaries,
    loadPluginManifests,
    loadPresetCollection as loadPresetCollectionRequest,
    localApiFetch,
    localApiErrorEventName,
    localApiReachableEventName,
    localApiUnreachableEventName,
    pingLocalServer,
    saveAppPreferences,
    saveConnectionSecrets,
    saveConnectionSettings,
} from "#frontend/lib/api/client";
import { characterInitialAvatar } from "#frontend/lib/characters/avatar";
import { collectTagCounts } from "#frontend/lib/characters/tag-list";
import {
    getSmileyGroupMetadata,
    groupWorkspaceId,
    isGroupChat,
    isGroupWorkspace,
    sortChatsByInteraction,
} from "#frontend/lib/chats/normalize";
import { clientLogger } from "#frontend/lib/logging/client-logger";
import { messageFromError } from "#frontend/lib/common/errors";
import {
    applyConnectionSecrets,
    defaultConnectionSettings,
    extractConnectionSecrets,
    getActiveConnectionProfile,
    isNativeProvider,
    normalizeConnectionSecrets,
    normalizeConnectionSettings,
    sanitizeConnectionSecrets,
    sanitizeConnectionSettings,
    type ConnectionSettings,
} from "#frontend/lib/connections/config";
import { materializeChatGenerationMessageAttachments } from "#frontend/lib/connections/images";
import { getAdapterForSettings } from "#frontend/lib/connections/registry";
import { getEffectiveContextTokenBudget } from "#frontend/lib/connections/context-budget";
import { createServerGenerationConnection } from "#frontend/lib/connections/server-adapter";
import {
    setActiveTokenCountContext,
    tokenizerContextForProfile,
} from "#frontend/lib/tokenizer";
import { setImageDownscaleOptions } from "#frontend/lib/connections/image-downscale";
import {
    defaultAppPreferences,
    normalizeAppPreferences,
    type AppPreferences,
} from "#frontend/lib/preferences/types";

import { usePromptUsage } from "./hooks/use-prompt-usage";
import { CommandPalette } from "#frontend/features/command-palette/command-palette";
import { loadRuntimePlugins } from "#frontend/lib/plugins/runtime";
import type {
    PluginAppSnapshot,
    PluginModelContextBudgetRequest,
    PluginModelGenerateRequest,
} from "#frontend/lib/plugins/types";

import type { LorebookCollection } from "#frontend/lib/lorebooks/types";
import { defaultPresetCollection } from "#frontend/lib/presets/defaults";
import { normalizePresetCollection } from "#frontend/lib/presets/normalize";
import type { PresetCollection } from "#frontend/lib/presets/types";
import type { DebugGenerationPayload } from "./hooks/use-prompt-generation";

import type {
    CharacterSummaryCollection,
    ChatMetadata,
    ChatMode,
    ChatSession,
    ChatSummary,
    GroupGreetingMode,
    SmileyCharacter,
    SmileyPersona,
    UserStatus,
} from "#frontend/types";

import { useCharacterChats } from "./hooks/use-character-chats";
import {
    useAppPluginBridge,
    usePluginSnapshotPublisher,
} from "./hooks/use-app-plugin-bridge";
import { useChatSession } from "./hooks/use-chat-session";
import { useEventCallback } from "./hooks/use-event-callback";
import { usePersonaLibrary } from "./hooks/use-persona-library";
import { useResponsiveAppLayout } from "./hooks/use-responsive-app-layout";
import { AppStartupScreen } from "./components/app-startup-screen";
import {
    CharacterPanelHost,
    GroupPanelHost,
    OptionsModalHost,
    ResponsiveBackdrops,
    SidebarHost,
} from "./components/app-hosts";
import {
    closeSettingsSignal,
    desktopCharacterOpen,
    desktopSidebarOpen,
    mobileCharacterOpen,
    mobileSidebarOpen,
    openSettings,
} from "./ui-state";

const CONNECTION_SETTINGS_SAVE_DEBOUNCE_MS = 400;
const PREFERENCES_SAVE_DEBOUNCE_MS = 400;
type StartupStatus = "loading" | "ready" | "error";

/** Only the roleplay theme changes how messages are formatted. */
function chatModeForTheme(theme: string): ChatMode {
    return theme === "rp" ? "rp" : "chat";
}

/**
 * Runs after the browser has painted the next frame, so state set in the same
 * click (a loading modal) is visible before a synchronous build blocks it.
 * Background tabs pause `requestAnimationFrame`, hence the timer fallback.
 */
function nextFrame(run: () => void) {
    let started = false;
    const start = () => {
        if (started) {
            return;
        }

        started = true;
        run();
    };

    if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => window.requestAnimationFrame(start));
        window.setTimeout(start, 120);
        return;
    }

    window.setTimeout(start, 0);
}

export function App() {
    const [mode, setMode] = useState<ChatMode>("chat");
    const [theme, setTheme] = useState<string>("chat");
    const {
        characterOpenSignal,
        isCharacterDrawerLayout,
        isMobileLayout,
        setActiveSidebarOpen,
        sidebarOpenSignal,
        toggleCharacter,
        toggleSidebar,
    } = useResponsiveAppLayout();
    const [userStatus, setUserStatus] = useState<UserStatus>("online");
    const [connectionSettings, setConnectionSettings] = useState<ConnectionSettings>(
        defaultConnectionSettings,
    );
    const [presetCollection, setPresetCollection] = useState<PresetCollection>(
        defaultPresetCollection,
    );
    const [lorebookCollection, setLorebookCollection] = useState<LorebookCollection>({
        version: 1,
        activeLorebookId: "",
        lorebooks: [],
    });
    const [preferences, setPreferences] = useState<AppPreferences>(defaultAppPreferences);
    const [connectionLoadError, setConnectionLoadError] = useState("");
    const [connectionSecurityNotice, setConnectionSecurityNotice] = useState("");
    const [connectionSecretsAccessible, setConnectionSecretsAccessible] = useState(false);
    const [lorebookLoadError, setLorebookLoadError] = useState("");
    const [presetLoadError, setPresetLoadError] = useState("");
    const [preferencesLoadError, setPreferencesLoadError] = useState("");
    const [preferencesSaveStatus, setPreferencesSaveStatus] = useState("");
    const [localApiWarning, setLocalApiWarning] = useState("");
    const [serverUnreachable, setServerUnreachable] = useState(false);
    const [isPayloadModalOpen, setIsPayloadModalOpen] = useState(false);
    const [debugPayloadData, setDebugPayloadData] =
        useState<DebugGenerationPayload | null>(null);
    const [debugPayloadError, setDebugPayloadError] = useState("");
    const debugPayloadRequestRef = useRef(0);
    const [connectionSettingsLoaded, setConnectionSettingsLoaded] = useState(false);
    const [startupStatus, setStartupStatus] = useState<StartupStatus>("loading");
    const [startupLabel, setStartupLabel] = useState("Loading preferences...");
    const [startupError, setStartupError] = useState("");
    const latestConnectionSettingsRef = useRef<ConnectionSettings>(
        defaultConnectionSettings,
    );
    const latestPreferencesRef = useRef<AppPreferences>(defaultAppPreferences);
    const connectionSettingsLoadedRef = useRef(false);
    const connectionSecretsAccessibleRef = useRef(false);
    const preferencesLoadedRef = useRef(false);
    const backgroundLoadsStartedRef = useRef(false);
    const queuedConnectionSettingsSaveRef = useRef<ConnectionSettings | undefined>();
    const connectionSettingsSaveInFlightRef = useRef(false);
    const connectionSettingsSaveTimerRef = useRef<number | undefined>();
    const queuedPreferencesSaveRef = useRef<AppPreferences | undefined>();
    const preferencesSaveInFlightRef = useRef(false);
    const preferencesSaveTimerRef = useRef<number | undefined>();
    const {
        applySavedPersona,
        createPersona,
        deletePersona,
        latestPersonaRef,
        loadPersonaCollection,
        persona,
        personaEditorPersona,
        personaLoadError,
        personaSummaries,
        patchPersona,
        selectPersona,
        selectPersonaForEditing,
        updatePersona,
    } = usePersonaLibrary();
    const {
        activeCharacterChats,
        activeChat,
        activeChatTitle,
        chatCountsByCharacterId,
        chatSummaries,
        groupCharacters,
        applySavedCharacter,
        changeGroupAvatar,
        changeTheme,
        character,
        characterImportStatus,
        characterLoadError,
        characterSummaries,
        chatImportStatus,
        chatImportStatusFading,
        isChatLoading,
        chatLoadRequestId,
        completeChatLoad,
        chatLoadError,
        chatSaveState,
        createCharacter,
        createGroupChat,
        createGroupConversation,
        deleteCharacter,
        deleteChat,
        deleteGroup,
        exportCharacter,
        forkChatAtMessage,
        importCharacterFiles,
        importChatFile,
        loadCharacterCollection,
        refreshImportedData,
        loadInitialChatState,
        pendingCharacterId,
        patchCharacter,
        patchChatMetadata,
        toggleCharacterFavorite,
        prepareCharacterAvatarUpload,
        queueChatSave,
        removeCharacterAvatar,
        reorderCharacters,
        renameChat,
        restoreChat,
        selectCharacter,
        selectChat,
        startNewChat,
        updateActiveGroupChat,
        updateActiveCharacter,
    } = useCharacterChats({
        defaultNewChatMode: chatModeForTheme(preferences.appearance.defaultChatTheme),
        defaultNewChatTheme: preferences.appearance.defaultChatTheme,
        latestPersonaRef,
        setMode,
        setTheme,
        userStatus,
    });
    const chatSession = useChatSession({
        chat: activeChat,
        character,
        groupCharacters,
        connectionSettings,
        mode,
        onChatChange: queueChatSave,
        lorebookCollection,
        persona,
        preferences,
        presetCollection,
        userStatus,
    });
    const latestChatSessionForPluginsRef = useRef(chatSession);
    const latestCreateCharacterForWorkspaceRef = useRef(createCharacter);
    const latestStartNewChatForWorkspaceRef = useRef(startNewChat);
    const latestSelectCharacterForPluginsRef = useRef(selectCharacter);
    const latestGetModelContextBudgetForPluginsRef = useRef(getPluginModelContextBudget);
    const latestGenerateModelForPluginsRef = useRef(generatePluginModelResponse);
    const latestPluginSnapshotRef = useRef<PluginAppSnapshot | undefined>();
    const activePresetForPlugins =
        presetCollection.presets.find(
            (preset) => preset.id === presetCollection.activePresetId,
        ) ?? presetCollection.presets[0];
    const promptUsage = usePromptUsage({
        chatId: activeChat?.id ?? "",
        deps: [
            chatSession.messages,
            character,
            persona,
            presetCollection,
            mode,
            userStatus,
            connectionSettings,
            preferences,
        ],
        enabled:
            Boolean(activeChat) &&
            !isChatLoading &&
            !chatSession.isSending &&
            !chatSession.isImpersonating,
        load: chatSession.getPromptUsage,
    });
    const appShellClassName = useMemo(
        () =>
            computed(
                () =>
                    `app-shell ${desktopSidebarOpen.value ? "" : "sidebar-collapsed"} density-${preferences.appearance.messageDensity} font-${preferences.appearance.fontScale}`,
            ),
        [preferences.appearance.fontScale, preferences.appearance.messageDensity],
    );

    latestChatSessionForPluginsRef.current = chatSession;
    latestCreateCharacterForWorkspaceRef.current = createCharacter;
    latestStartNewChatForWorkspaceRef.current = startNewChat;
    latestSelectCharacterForPluginsRef.current = selectCharacter;
    latestGetModelContextBudgetForPluginsRef.current = getPluginModelContextBudget;
    latestGenerateModelForPluginsRef.current = generatePluginModelResponse;

    useEffect(() => {
        void initializeStartup();
    }, []);

    useEffect(() => {
        function handleLocalApiError(event: Event) {
            const detail = (event as CustomEvent<{ message?: unknown }>).detail;

            if (typeof detail?.message === "string" && detail.message.trim()) {
                setLocalApiWarning(detail.message);
            }
        }

        window.addEventListener(localApiErrorEventName, handleLocalApiError);

        return () => {
            window.removeEventListener(localApiErrorEventName, handleLocalApiError);
        };
    }, []);

    useEffect(() => {
        function handleUnreachable() {
            setServerUnreachable(true);
        }

        function handleReachable() {
            setServerUnreachable(false);
        }

        window.addEventListener(localApiUnreachableEventName, handleUnreachable);
        window.addEventListener(localApiReachableEventName, handleReachable);

        return () => {
            window.removeEventListener(localApiUnreachableEventName, handleUnreachable);
            window.removeEventListener(localApiReachableEventName, handleReachable);
        };
    }, []);

    // While the server is gone nothing else will tell us it is back, so keep
    // a light probe running until it answers.
    useEffect(() => {
        if (!serverUnreachable) {
            return undefined;
        }

        const timer = window.setInterval(() => {
            void pingLocalServer();
        }, 4000);

        return () => window.clearInterval(timer);
    }, [serverUnreachable]);

    latestConnectionSettingsRef.current = connectionSettings;

    useEffect(() => {
        const profile = getActiveConnectionProfile(connectionSettings);
        setActiveTokenCountContext(
            profile ? tokenizerContextForProfile(profile) : undefined,
        );
    }, [connectionSettings]);

    const activeConnectionProfile = useMemo(
        () => getActiveConnectionProfile(connectionSettings),
        [connectionSettings],
    );

    const [paletteOpen, setPaletteOpen] = useState(false);

    useEffect(() => {
        function handlePaletteHotkey(event: KeyboardEvent) {
            if (!(event.ctrlKey || event.metaKey) || event.altKey) {
                return;
            }

            if (event.key.toLowerCase() !== "k") {
                return;
            }

            event.preventDefault();
            setPaletteOpen((isOpen) => !isOpen);
        }

        window.addEventListener("keydown", handlePaletteHotkey);

        return () => window.removeEventListener("keydown", handlePaletteHotkey);
    }, []);

    const characterNamesById = useMemo(() => {
        const names: Record<string, string> = {};

        for (const summary of characterSummaries.characters) {
            names[summary.id] = summary.name;
        }

        return names;
    }, [characterSummaries.characters]);

    // Library tags, offered as suggestions while editing a character's tags.
    const tagSuggestions = useMemo(
        () => collectTagCounts(characterSummaries.characters.map((item) => item.tags)),
        [characterSummaries.characters],
    );

    useEffect(() => {
        latestPreferencesRef.current = preferences;
        // Provider adapters only see a blob, so the image transport preference
        // is published to the downscaler instead of threaded through them.
        setImageDownscaleOptions({
            maxDimension: preferences.chat.imageTransport.maxDimension,
            quality: preferences.chat.imageTransport.jpegQualityPercent / 100,
        });
    }, [preferences]);

    useEffect(() => {
        connectionSettingsLoadedRef.current = connectionSettingsLoaded;
    }, [connectionSettingsLoaded]);

    useEffect(() => {
        function flushConnectionSettingsBeforeUnload() {
            if (!connectionSettingsLoadedRef.current) {
                return;
            }

            clearConnectionSettingsSaveTimer();
            persistConnectionSettingsWithKeepAlive(latestConnectionSettingsRef.current);
        }

        window.addEventListener("pagehide", flushConnectionSettingsBeforeUnload);

        return () => {
            window.removeEventListener("pagehide", flushConnectionSettingsBeforeUnload);
        };
    }, []);

    useEffect(() => {
        function flushPreferencesBeforeUnload() {
            if (
                !preferencesLoadedRef.current ||
                (!queuedPreferencesSaveRef.current && !preferencesSaveInFlightRef.current)
            ) {
                return;
            }

            clearPreferencesSaveTimer();
            persistPreferencesWithKeepAlive(latestPreferencesRef.current);
        }

        window.addEventListener("pagehide", flushPreferencesBeforeUnload);

        return () => {
            window.removeEventListener("pagehide", flushPreferencesBeforeUnload);
        };
    }, []);

    const { characterPresence, pluginComposerState, isLorebooksPluginEnabled } =
        useAppPluginBridge({
            chatSessionRef: latestChatSessionForPluginsRef,
            connectionSettingsRef: latestConnectionSettingsRef,
            getModelContextBudgetRef: latestGetModelContextBudgetForPluginsRef,
            generateModelResponseRef: latestGenerateModelForPluginsRef,
            loadCharacterCollection,
            loadLorebookCollection,
            loadPersonaCollection,
            loadPreferences,
            loadPresetCollection,
            patchCharacter,
            patchChatMetadata,
            patchPersona,
            selectCharacterRef: latestSelectCharacterForPluginsRef,
        });
    const pluginSnapshot: PluginAppSnapshot = useMemo(
        () => ({
            activeChat,
            character,
            characterPresence,
            connectionSettings: sanitizeConnectionSettings(connectionSettings),
            lorebooks: lorebookCollection,
            messages: chatSession.messages,
            mode,
            persona,
            preferences,
            presetCollection,
            userStatus,
        }),
        [
            activeChat,
            character,
            characterPresence,
            chatSession.messages,
            connectionSettings,
            lorebookCollection,
            mode,
            persona,
            preferences,
            presetCollection,
            userStatus,
        ],
    );
    usePluginSnapshotPublisher(pluginSnapshot);
    latestPluginSnapshotRef.current = pluginSnapshot;
    const getPluginSnapshotForActions = useCallback(() => {
        if (!latestPluginSnapshotRef.current) {
            throw new Error("Plugin snapshot is not available yet.");
        }

        return latestPluginSnapshotRef.current;
    }, []);
    const handleCreateCharacterFromEmptyState = useCallback(() => {
        void latestCreateCharacterForWorkspaceRef.current();
    }, []);
    const handleStartNewChatFromEmptyState = useCallback(() => {
        latestStartNewChatForWorkspaceRef.current();
    }, []);
    const handleAbortGeneration = useCallback(() => {
        latestChatSessionForPluginsRef.current.stopGeneration();
    }, []);
    const handleDeleteMessage = useCallback((messageId: string) => {
        void latestChatSessionForPluginsRef.current.deleteMessage(messageId);
    }, []);
    const handleDeleteMessageSwipe = useCallback((messageId: string) => {
        latestChatSessionForPluginsRef.current.removeActiveSwipe(messageId);
    }, []);
    const handleRemoveAttachment = useCallback(
        (messageId: string, attachmentId: string) => {
            void latestChatSessionForPluginsRef.current.removeMessageAttachment(
                messageId,
                attachmentId,
            );
        },
        [],
    );
    const handleRemoveAllAttachments = useCallback((messageId: string) => {
        void latestChatSessionForPluginsRef.current.removeAllMessageAttachments(
            messageId,
        );
    }, []);
    const handleEditMessage = useCallback((messageId: string, content: string) => {
        latestChatSessionForPluginsRef.current.editMessage(messageId, content);
    }, []);
    const handleForkMessage = useCallback(
        (messageId: string) => {
            void forkChatAtMessage(messageId);
        },
        [forkChatAtMessage],
    );

    const handleToggleChatFavorite = useCallback((chat: ChatSummary) => {
        void patchChatMetadata(chat.id, {
            metadata: { isFavorite: !chat.metadata?.isFavorite },
        });
    }, []);

    const handleToggleCharacterFavorite = useCallback(
        (characterId: string, isFavorite: boolean) => {
            void toggleCharacterFavorite(characterId, isFavorite);
        },
        [],
    );

    const handleThemeChange = useCallback((nextThemeId: string) => {
        changeTheme(nextThemeId);
    }, []);
    const handleNextSwipe = useCallback((messageId: string) => {
        void latestChatSessionForPluginsRef.current.nextSwipe(messageId);
    }, []);
    const handleCreateUserSwipe = useCallback((messageId: string) => {
        return latestChatSessionForPluginsRef.current.createUserSwipe(messageId);
    }, []);
    const handleContinueGeneration = useCallback((messageId: string) => {
        void latestChatSessionForPluginsRef.current.continueGeneration(messageId);
    }, []);
    const handlePreviousSwipe = useCallback((messageId: string) => {
        latestChatSessionForPluginsRef.current.previousSwipe(messageId);
    }, []);
    const handleSendMessage = useCallback(
        (draft: string, files?: Array<File | { file: File; description?: string }>) => {
            return latestChatSessionForPluginsRef.current.sendMessage(draft, files);
        },
        [],
    );
    const handleImpersonate = useCallback((onDraft: (content: string) => void) => {
        return latestChatSessionForPluginsRef.current.impersonate(onDraft);
    }, []);
    const handleUpdateChatMetadata = useCallback(
        (metadata: ChatMetadata) => {
            if (!activeChat) {
                return;
            }

            void patchChatMetadata(activeChat.id, { metadata });
        },
        [activeChat, patchChatMetadata],
    );
    const handleToggleCharacter = useMemo(() => {
        if (!characterSummaries.characters.length) {
            return undefined;
        }

        return toggleCharacter;
    }, [characterSummaries.characters.length, toggleCharacter]);
    const hasCharacters = characterSummaries.characters.length > 0;
    const chatEmptyState = useMemo(() => {
        if (!hasCharacters) {
            return {
                title: "No characters yet",
                description:
                    "Create or import a character to start chatting and roleplaying.",
                actionLabel: "Create character",
                onAction: handleCreateCharacterFromEmptyState,
            };
        }

        if (!activeChat) {
            return {
                title: `No chats with ${character.data.name}`,
                description:
                    "Start a new chat when you want this character to have a saved conversation.",
                actionLabel: "Start new chat",
                onAction: handleStartNewChatFromEmptyState,
            };
        }

        return undefined;
    }, [
        activeChat,
        character.data.name,
        handleCreateCharacterFromEmptyState,
        handleStartNewChatFromEmptyState,
        hasCharacters,
    ]);
    const activeChatIsGroup = activeChat ? isGroupChat(activeChat) : false;

    async function loadConnectionSettings() {
        try {
            // Connection profiles are safe to use remotely. Keys are not: a
            // remote browser now generates through the local Bun server, so a
            // denied secrets read must not hide the saved profiles.
            const settingsResponse = await loadConnectionSettingsRequest();
            const settings = normalizeConnectionSettings(settingsResponse);
            try {
                const secrets = normalizeConnectionSecrets(await loadConnectionSecrets());
                connectionSecretsAccessibleRef.current = true;
                setConnectionSecretsAccessible(true);
                setConnectionSettings(applyConnectionSecrets(settings, secrets));
                setConnectionLoadError("");
                setConnectionSecurityNotice("");
            } catch {
                connectionSecretsAccessibleRef.current = false;
                setConnectionSecretsAccessible(false);
                setConnectionSettings(settings);
                setConnectionSecurityNotice(
                    "Provider keys stay on this computer for remote sessions. Existing profiles can still generate securely through SmileyChat.",
                );
            }
            setConnectionSettingsLoaded(true);
        } catch (error) {
            connectionSecretsAccessibleRef.current = false;
            setConnectionSecretsAccessible(false);
            setConnectionSecurityNotice("");
            setConnectionLoadError(messageFromError(error));
            setConnectionSettingsLoaded(false);
        }
    }

    function closeSettings() {
        if (connectionSettingsLoaded) {
            queueConnectionSettingsSave(connectionSettings, { immediate: true });
        }
        closeSettingsSignal();
    }

    function updateConnectionSettings(nextSettings: ConnectionSettings) {
        setConnectionSettings(nextSettings);

        if (connectionSettingsLoadedRef.current) {
            queueConnectionSettingsSave(nextSettings);
        }
    }

    function queueConnectionSettingsSave(
        settings: ConnectionSettings,
        options: { immediate?: boolean } = {},
    ) {
        queuedConnectionSettingsSaveRef.current = settings;

        if (options.immediate) {
            clearConnectionSettingsSaveTimer();
            void flushQueuedConnectionSettingsSave();
            return;
        }

        if (connectionSettingsSaveInFlightRef.current) {
            return;
        }

        clearConnectionSettingsSaveTimer();
        connectionSettingsSaveTimerRef.current = window.setTimeout(() => {
            connectionSettingsSaveTimerRef.current = undefined;
            void flushQueuedConnectionSettingsSave();
        }, CONNECTION_SETTINGS_SAVE_DEBOUNCE_MS);
    }

    function clearConnectionSettingsSaveTimer() {
        if (connectionSettingsSaveTimerRef.current === undefined) {
            return;
        }

        window.clearTimeout(connectionSettingsSaveTimerRef.current);
        connectionSettingsSaveTimerRef.current = undefined;
    }

    async function flushQueuedConnectionSettingsSave() {
        if (connectionSettingsSaveInFlightRef.current) {
            return;
        }

        connectionSettingsSaveInFlightRef.current = true;

        try {
            while (queuedConnectionSettingsSaveRef.current) {
                const settings = queuedConnectionSettingsSaveRef.current;
                queuedConnectionSettingsSaveRef.current = undefined;
                await persistConnectionSettings(settings);
            }
        } finally {
            connectionSettingsSaveInFlightRef.current = false;
        }
    }

    async function persistConnectionSettings(settings: ConnectionSettings) {
        try {
            await saveConnectionSettings(sanitizeConnectionSettings(settings));
            if (connectionSecretsAccessibleRef.current) {
                await saveConnectionSecrets(
                    sanitizeConnectionSecrets(extractConnectionSecrets(settings)),
                );
                setConnectionLoadError("");
            }
        } catch (error) {
            setConnectionLoadError(messageFromError(error));
        }
    }

    function persistConnectionSettingsWithKeepAlive(settings: ConnectionSettings) {
        const safeSettings = sanitizeConnectionSettings(settings);
        const secrets = sanitizeConnectionSecrets(extractConnectionSecrets(settings));

        void localApiFetch("/api/connections", {
            body: JSON.stringify(safeSettings),
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            method: "PUT",
        }).catch((error) => {
            clientLogger.warn(
                "Could not persist connection settings before unload",
                error,
            );
        });
        if (connectionSecretsAccessibleRef.current) {
            void localApiFetch("/api/connections/secrets", {
                body: JSON.stringify(secrets),
                headers: { "Content-Type": "application/json" },
                keepalive: true,
                method: "PUT",
            }).catch((error) => {
                clientLogger.warn(
                    "Could not persist connection secrets before unload",
                    error,
                );
            });
        }
    }

    async function loadPresetCollection() {
        try {
            setPresetCollection(
                normalizePresetCollection(await loadPresetCollectionRequest()),
            );
            setPresetLoadError("");
        } catch (error) {
            setPresetLoadError(messageFromError(error));
        }
    }

    async function loadLorebookCollection() {
        try {
            setLorebookCollection(await loadLorebookSummaries());
            setLorebookLoadError("");
        } catch (error) {
            setLorebookLoadError(messageFromError(error, "Failed to load LoreBooks."));
        }
    }

    async function refreshSillyTavernSyncData() {
        clearLorebookCache();
        await refreshImportedData();
        await Promise.all([
            loadPersonaCollection(),
            loadPresetCollection(),
            loadLorebookCollection(),
        ]);
    }

    async function loadPreferences({
        applyStartupLayout,
    }: {
        applyStartupLayout: boolean;
    }) {
        try {
            const loadedPreferences = normalizeAppPreferences(await loadAppPreferences());
            setPreferences(loadedPreferences);
            latestPreferencesRef.current = loadedPreferences;
            preferencesLoadedRef.current = true;

            if (applyStartupLayout) {
                setMode(chatModeForTheme(loadedPreferences.appearance.defaultChatTheme));
                setTheme(loadedPreferences.appearance.defaultChatTheme);
                setTheme(loadedPreferences.appearance.defaultChatTheme);
                desktopCharacterOpen.value =
                    loadedPreferences.layout.characterPanelOpenByDefault;
                mobileCharacterOpen.value = false;
                mobileSidebarOpen.value = false;
            }

            setPreferencesLoadError("");
        } catch (error) {
            setPreferencesLoadError(messageFromError(error));
        }
    }

    async function loadStartupPreferences() {
        const loadedPreferences = normalizeAppPreferences(await loadAppPreferences());
        setPreferences(loadedPreferences);
        latestPreferencesRef.current = loadedPreferences;
        preferencesLoadedRef.current = true;
        setMode(chatModeForTheme(loadedPreferences.appearance.defaultChatTheme));
        desktopCharacterOpen.value = loadedPreferences.layout.characterPanelOpenByDefault;
        mobileCharacterOpen.value = false;
        mobileSidebarOpen.value = false;
        setPreferencesLoadError("");
        return loadedPreferences;
    }

    async function initializeStartup() {
        setStartupStatus("loading");
        setStartupError("");

        try {
            setStartupLabel("Loading preferences...");
            await loadStartupPreferences();
            setStartupLabel("Loading characters...");
            await loadInitialChatState();
            setStartupLabel("Opening chat...");
            setStartupStatus("ready");
            startBackgroundLoads();
        } catch (error) {
            setStartupError(messageFromError(error, "Failed to load SmileyChat."));
            setStartupStatus("error");
        }
    }

    function startBackgroundLoads() {
        if (backgroundLoadsStartedRef.current) {
            return;
        }

        backgroundLoadsStartedRef.current = true;
        void loadConnectionSettings();
        void loadLorebookCollection();
        void loadPresetCollection();
        void loadPersonaCollection();
        void loadPlugins();
    }

    function updatePreferences(nextPreferences: AppPreferences) {
        const normalizedPreferences = normalizeAppPreferences(nextPreferences);
        setPreferences(normalizedPreferences);
        latestPreferencesRef.current = normalizedPreferences;
        setPreferencesSaveStatus("Saving...");
        queuePreferencesSave(normalizedPreferences);
    }

    function queuePreferencesSave(preferencesToSave: AppPreferences) {
        queuedPreferencesSaveRef.current = preferencesToSave;

        if (preferencesSaveInFlightRef.current) {
            return;
        }

        clearPreferencesSaveTimer();
        preferencesSaveTimerRef.current = window.setTimeout(() => {
            preferencesSaveTimerRef.current = undefined;
            void flushQueuedPreferencesSave();
        }, PREFERENCES_SAVE_DEBOUNCE_MS);
    }

    function clearPreferencesSaveTimer() {
        if (preferencesSaveTimerRef.current === undefined) {
            return;
        }

        window.clearTimeout(preferencesSaveTimerRef.current);
        preferencesSaveTimerRef.current = undefined;
    }

    async function flushQueuedPreferencesSave() {
        if (preferencesSaveInFlightRef.current) {
            return;
        }

        preferencesSaveInFlightRef.current = true;

        try {
            while (queuedPreferencesSaveRef.current) {
                const preferencesToSave = queuedPreferencesSaveRef.current;
                queuedPreferencesSaveRef.current = undefined;

                try {
                    const response = await saveAppPreferences(preferencesToSave);
                    const savedPreferences = normalizeAppPreferences(
                        response.preferences,
                    );

                    if (latestPreferencesRef.current === preferencesToSave) {
                        latestPreferencesRef.current = savedPreferences;
                        setPreferences(savedPreferences);
                        setPreferencesSaveStatus("Saved.");
                    }
                } catch (error) {
                    if (latestPreferencesRef.current === preferencesToSave) {
                        setPreferencesSaveStatus(messageFromError(error));
                    }
                }
            }
        } finally {
            preferencesSaveInFlightRef.current = false;
        }
    }

    function persistPreferencesWithKeepAlive(preferencesToSave: AppPreferences) {
        void localApiFetch("/api/preferences", {
            body: JSON.stringify(preferencesToSave),
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            method: "PUT",
        }).catch((error) => {
            clientLogger.warn("Could not persist preferences before unload", error);
        });
    }

    const groupWorkspaces = useMemo(
        () =>
            sortChatsByInteraction(
                chatSummaries.chats.filter((chat) => isGroupWorkspace(chat)),
            ),
        [chatSummaries.chats],
    );
    const groupConversations = useMemo(
        () =>
            sortChatsByInteraction(
                chatSummaries.chats.filter(
                    (chat) =>
                        isGroupChat(chat) &&
                        getSmileyGroupMetadata(chat)?.role === "conversation",
                ),
            ),
        [chatSummaries.chats],
    );
    const activeGroupId =
        activeChat && isGroupChat(activeChat) ? groupWorkspaceId(activeChat) : "";

    useEffect(() => {
        const ids = [
            ...characterSummaries.characters.map((character) => character.id),
            ...groupWorkspaces.map((group) => group.id),
        ];
        const valid = new Set(ids);
        const retained = preferences.layout.railOrder.filter((id) => valid.has(id));
        const newIds = ids.filter((id) => !retained.includes(id));
        const railOrder = [...newIds, ...retained];
        if (railOrder.join("\u0000") !== preferences.layout.railOrder.join("\u0000")) {
            updatePreferences({
                ...preferences,
                layout: { ...preferences.layout, railOrder },
            });
        }
    }, [characterSummaries.characters, groupWorkspaces, preferences]);

    async function loadPlugins() {
        try {
            const response = await loadPluginManifests();
            await loadRuntimePlugins(response.plugins);
        } catch (error) {
            clientLogger.warn("Could not load plugins", error);
        }
    }

    async function generatePluginModelResponse(request: PluginModelGenerateRequest) {
        if (!Array.isArray(request.messages) || request.messages.length === 0) {
            throw new Error("Plugin model request must include at least one message.");
        }

        const profile = request.profileId
            ? connectionSettings.profiles.find(
                  (candidate) => candidate.id === request.profileId,
              )
            : getActiveConnectionProfile(connectionSettings);
        const connection =
            profile && !isNativeProvider(profile.provider)
                ? getAdapterForSettings(connectionSettings, profile.id, {
                      modelId: request.modelId,
                  })
                : createServerGenerationConnection(request.profileId, {
                      modelId: request.modelId,
                  });
        const preset =
            (request.presetId
                ? presetCollection.presets.find(
                      (candidate) => candidate.id === request.presetId,
                  )
                : activePresetForPlugins) ?? activePresetForPlugins;
        const promptMessages = await materializeChatGenerationMessageAttachments(
            request.messages,
        );

        return connection.generate({
            generation: preset?.generation,
            messages: [],
            onImage: request.onImage,
            onReasoningToken: request.onReasoningToken,
            onToken: request.onToken,
            promptMessages,
            signal: request.signal,
            stream: request.stream,
        });
    }

    function getPluginModelContextBudget(request: PluginModelContextBudgetRequest = {}) {
        const profile = request.profileId
            ? connectionSettings.profiles.find(
                  (candidate) => candidate.id === request.profileId,
              )
            : getActiveConnectionProfile(connectionSettings);

        return getEffectiveContextTokenBudget(profile).tokenBudget;
    }

    function openPersonasSettings() {
        openSettings("personas");
    }

    const uiFontFamily = preferences.appearance.uiFontFamily.trim();
    const chatFontFamily = preferences.appearance.chatFontFamily.trim();
    const codeblockFontFamily = preferences.appearance.codeblockFontFamily.trim();
    const handleClearLocalApiWarning = useEventCallback(() => {
        setLocalApiWarning("");
    });
    const handleOpenSettings = useEventCallback(() => {
        openSettings();
    });
    const handleOpenPersonasSettings = useEventCallback(() => {
        openPersonasSettings();
    });
    const handleSidebarCreateCharacter = useEventCallback(() => {
        void createCharacter();
    });
    const handleSidebarImportCharacterFiles = useEventCallback((files: File[]) => {
        void importCharacterFiles(files);
    });
    const handleSidebarImportChatFile = useEventCallback((file: File) => {
        void importChatFile(file);
    });
    const handleSidebarNewChat = useEventCallback(() => {
        if (activeGroupId) {
            void createGroupConversation(activeGroupId);
        } else {
            startNewChat();
        }
        if (isMobileLayout) {
            setActiveSidebarOpen(false);
        }
    });
    const handleSidebarNewGroupChat = useEventCallback(
        (characterIds: string[], title?: string, greetingMode?: GroupGreetingMode) => {
            void createGroupChat(characterIds, title, greetingMode);
            if (isMobileLayout) {
                setActiveSidebarOpen(false);
            }
        },
    );
    const handleSidebarDeleteCharacter = useEventCallback(
        (characterId: string, options?: { deleteChats?: boolean }) => {
            void deleteCharacter(characterId, options);
        },
    );
    const handleSidebarExportCharacter = useEventCallback(
        (characterId: string, format: "json" | "png") => {
            void exportCharacter(characterId, format);
        },
    );
    const handleSidebarRemoveCharacterAvatar = useEventCallback((characterId: string) => {
        void removeCharacterAvatar(characterId);
    });
    const handleSidebarDeleteChat = useEventCallback((chatId: string) => {
        void deleteChat(chatId);
    });
    const handleSidebarDeleteGroup = useEventCallback((groupId: string) => {
        void deleteGroup(groupId);
    });
    const handleSidebarChangeGroupAvatar = useEventCallback(
        (chatId: string, file: File) => {
            void changeGroupAvatar(chatId, file);
        },
    );
    const handleSidebarRenameChat = useEventCallback((chatId: string, title: string) => {
        void renameChat(chatId, title);
    });
    const handleSidebarSelectChat = useEventCallback((chatId: string) => {
        void (async () => {
            // Search can return a chat that belongs to another character. Switch
            // the character first so the rail, header and chat list stay in sync.
            const summary = chatSummaries.chats.find((chat) => chat.id === chatId);

            if (
                summary &&
                !isGroupChat(summary) &&
                summary.characterId !== character.id
            ) {
                await selectCharacter(summary.characterId);
            }

            await selectChat(chatId);
        })();
        if (isMobileLayout) {
            setActiveSidebarOpen(false);
        }
    });
    const handleSidebarSelectCharacter = useEventCallback((characterId: string) => {
        void selectCharacter(characterId);
    });
    const handleSidebarSelectGroup = useEventCallback((groupId: string) => {
        const conversations = sortChatsByInteraction(
            chatSummaries.chats.filter(
                (chat) =>
                    isGroupChat(chat) &&
                    getSmileyGroupMetadata(chat)?.role === "conversation" &&
                    groupWorkspaceId(chat) === groupId,
            ),
        );
        const next =
            conversations[0] ?? chatSummaries.chats.find((chat) => chat.id === groupId);
        if (next) void selectChat(next.id);
    });
    const handleSidebarReorderRail = useEventCallback((ids: string[]) => {
        updatePreferences({
            ...preferences,
            layout: { ...preferences.layout, railOrder: ids },
        });
    });
    const handleSidebarSelectPersona = useEventCallback((personaId: string) => {
        void selectPersona(personaId);
    });
    const handleGroupPanelChange = useEventCallback((nextChat: ChatSession) => {
        void updateActiveGroupChat(nextChat);
    });
    const handleGroupPanelChangeAvatar = useEventCallback(
        (chatId: string, file: File) => {
            void changeGroupAvatar(chatId, file);
        },
    );
    const handleGroupPanelForceReply = useEventCallback((characterId: string) => {
        void chatSession.forceGroupMemberResponse(characterId);
    });
    const handlePanelUpdateChatMetadata = useEventCallback((metadata: ChatMetadata) => {
        handleUpdateChatMetadata(metadata);
    });
    const handleShowDebugPayload = useEventCallback(() => {
        if (debugPayloadRequestRef.current > 0) {
            setIsPayloadModalOpen(true);
            return;
        }

        const requestId = debugPayloadRequestRef.current + 1;
        debugPayloadRequestRef.current = requestId;
        setDebugPayloadError("");
        setDebugPayloadData(null);
        setIsPayloadModalOpen(true);

        // Let the loading state paint before the compile can block the frame.
        void nextFrame(() =>
            chatSession
                .getDebugPayload()
                .then((data) => {
                    if (debugPayloadRequestRef.current !== requestId) {
                        return;
                    }

                    setDebugPayloadData(data);
                })
                .catch((error: unknown) => {
                    if (debugPayloadRequestRef.current !== requestId) {
                        return;
                    }

                    setDebugPayloadError(messageFromError(error));
                })
                .finally(() => {
                    if (debugPayloadRequestRef.current !== requestId) {
                        return;
                    }

                    debugPayloadRequestRef.current = 0;
                }),
        );
    });
    const handleClosePayloadModal = useEventCallback(() => {
        setIsPayloadModalOpen(false);
    });
    const handleCharacterPanelChange = useEventCallback(
        (nextCharacter: SmileyCharacter) => {
            updateActiveCharacter(nextCharacter);
        },
    );
    const handleCharacterPanelBeforeAvatarUpload = useEventCallback(() => {
        return prepareCharacterAvatarUpload();
    });
    const handleCharacterPanelSavedCharacter = useEventCallback(
        (savedCharacter: SmileyCharacter, summaries?: CharacterSummaryCollection) => {
            applySavedCharacter(savedCharacter, summaries);
        },
    );
    const handleOptionsClose = useEventCallback(() => {
        closeSettings();
    });
    const handleOptionsConnectionSettingsChange = useEventCallback(
        (nextSettings: ConnectionSettings) => {
            updateConnectionSettings(nextSettings);
        },
    );
    const handleOptionsCreatePersona = useEventCallback(() => {
        void createPersona();
    });
    const handleOptionsDeletePersona = useEventCallback((personaId: string) => {
        void deletePersona(personaId);
    });
    const handleOptionsPersonaChange = useEventCallback((nextPersona: SmileyPersona) => {
        void updatePersona(nextPersona);
    });
    const handleOptionsPersonaSelect = useEventCallback((personaId: string) => {
        void selectPersonaForEditing(personaId);
    });
    const handleOptionsSetActivePersona = useEventCallback((personaId: string) => {
        void selectPersona(personaId);
    });
    const handleOptionsPreferencesChange = useEventCallback(
        (nextPreferences: AppPreferences) => {
            updatePreferences(nextPreferences);
        },
    );

    if (startupStatus !== "ready") {
        return (
            <AppStartupScreen
                error={startupStatus === "error" ? startupError : undefined}
                label={startupLabel}
                onRetry={initializeStartup}
            />
        );
    }

    return (
        <main
            className={appShellClassName}
            style={{
                "--custom-ui-font-family": uiFontFamily
                    ? `${uiFontFamily}, var(--default-font-family)`
                    : undefined,
                "--custom-chat-font-family": chatFontFamily
                    ? `${chatFontFamily}, var(--default-font-family)`
                    : undefined,
                "--custom-codeblock-font-family": codeblockFontFamily
                    ? `${codeblockFontFamily}, var(--default-codeblock-font-family)`
                    : undefined,
            }}
        >
            {preferences.appearance.customCss && (
                <style>{preferences.appearance.customCss}</style>
            )}
            <ResponsiveBackdrops
                characterOpenSignal={characterOpenSignal}
                hasCharacters={hasCharacters}
                isCharacterDrawerLayout={isCharacterDrawerLayout}
                isMobileLayout={isMobileLayout}
                sidebarOpenSignal={sidebarOpenSignal}
            />
            {(serverUnreachable || localApiWarning) && (
                <div className="app-warning-stack">
                    {serverUnreachable && (
                        <div
                            className="app-warning-banner"
                            data-tone="danger"
                            role="status"
                        >
                            <span>Can't reach the local server. Retrying…</span>
                            <button type="button" onClick={() => void pingLocalServer()}>
                                Retry now
                            </button>
                        </div>
                    )}
                    {localApiWarning && (
                        <div className="app-warning-banner" role="alert">
                            <span>{localApiWarning}</span>
                            <button type="button" onClick={handleClearLocalApiWarning}>
                                Dismiss
                            </button>
                        </div>
                    )}
                </div>
            )}
            <SidebarHost
                activeChatId={activeChat?.id ?? ""}
                activeCharacterId={character.id}
                activeGroupId={activeGroupId}
                chats={activeCharacterChats}
                allChats={chatSummaries.chats}
                groupChats={groupWorkspaces}
                groupConversations={groupConversations}
                railOrder={preferences.layout.railOrder}
                chatImportStatus={chatImportStatus}
                chatImportStatusFading={chatImportStatusFading}
                chatLoadError={chatLoadError}
                characters={characterSummaries.characters}
                characterImportStatus={characterImportStatus}
                characterLoadError={characterLoadError}
                pendingCharacterId={pendingCharacterId}
                persona={persona}
                personas={personaSummaries.personas}
                pluginSnapshot={pluginSnapshot}
                userStatus={userStatus}
                hasCharacters={hasCharacters}
                isOpenSignal={sidebarOpenSignal}
                onCreateCharacter={handleSidebarCreateCharacter}
                onImportCharacterFiles={handleSidebarImportCharacterFiles}
                onImportChatFile={handleSidebarImportChatFile}
                onNewChat={handleSidebarNewChat}
                onOpenPalette={() => setPaletteOpen(true)}
                onRestoreChat={restoreChat}
                onNewGroupChat={handleSidebarNewGroupChat}
                onOpenSettings={handleOpenSettings}
                onOpenPersonasSettings={handleOpenPersonasSettings}
                onOpenChange={setActiveSidebarOpen}
                chatCountsByCharacterId={chatCountsByCharacterId}
                onDeleteCharacter={handleSidebarDeleteCharacter}
                onExportCharacter={handleSidebarExportCharacter}
                onRemoveCharacterAvatar={handleSidebarRemoveCharacterAvatar}
                onReorderCharacters={reorderCharacters}
                onReorderRail={handleSidebarReorderRail}
                onDeleteChat={handleSidebarDeleteChat}
                onDeleteGroup={handleSidebarDeleteGroup}
                onChangeGroupAvatar={handleSidebarChangeGroupAvatar}
                onRenameChat={handleSidebarRenameChat}
                onSelectChat={handleSidebarSelectChat}
                onSelectCharacter={handleSidebarSelectCharacter}
                onSelectGroup={handleSidebarSelectGroup}
                onSelectPersona={handleSidebarSelectPersona}
                onStatusChange={setUserStatus}
                onToggleChatFavorite={handleToggleChatFavorite}
                onToggleCharacterFavorite={handleToggleCharacterFavorite}
            />

            <ChatWorkspace
                activeChatId={activeChat?.id ?? ""}
                character={hasCharacters ? character : undefined}
                characterAvatarPath={
                    hasCharacters && !activeChatIsGroup
                        ? (character.avatar?.path ??
                          characterInitialAvatar(character.data.name))
                        : undefined
                }
                characterName={
                    activeChatIsGroup
                        ? activeChatTitle
                        : hasCharacters
                          ? character.data.name
                          : "No character selected"
                }
                chatTitle={hasCharacters ? activeChatTitle : "No active chat"}
                groupAvatarPath={
                    activeChatIsGroup && activeChat?.group?.avatar?.type === "custom"
                        ? activeChat.group.avatar.path
                        : undefined
                }
                groupCharacters={activeChatIsGroup ? groupCharacters : undefined}
                groupMembers={activeChatIsGroup ? activeChat?.members : undefined}
                errorMessage={chatSession.chatError}
                generatingSpeakerName={chatSession.generatingSpeaker?.name}
                isLoading={isChatLoading}
                chatLoadRequestId={chatLoadRequestId}
                isSending={chatSession.isSending}
                isImpersonating={chatSession.isImpersonating}
                uploadingAttachmentCount={chatSession.uploadingAttachmentCount}
                messages={chatSession.messages}
                mode={mode}
                theme={theme}
                preferences={preferences}
                pendingSwipeMessageId={chatSession.pendingSwipeMessageId}
                personas={personaSummaries.personas}
                canForkMessages={
                    Boolean(activeChat) &&
                    !chatSession.isSending &&
                    !chatSession.pendingSwipeMessageId
                }
                emptyState={chatEmptyState}
                onAbortGeneration={handleAbortGeneration}
                onImpersonate={handleImpersonate}
                onDeleteMessage={handleDeleteMessage}
                onDeleteMessageSwipe={handleDeleteMessageSwipe}
                onEditMessage={handleEditMessage}
                onForkMessage={handleForkMessage}
                onRemoveAttachment={handleRemoveAttachment}
                onRemoveAllAttachments={handleRemoveAllAttachments}
                onThemeChange={handleThemeChange}
                onNextSwipe={handleNextSwipe}
                onCreateUserSwipe={handleCreateUserSwipe}
                onContinueGeneration={handleContinueGeneration}
                onChatContentReady={completeChatLoad}
                onPreviousSwipe={handlePreviousSwipe}
                onSendMessage={handleSendMessage}
                onToggleSidebar={toggleSidebar}
                onToggleCharacter={handleToggleCharacter}
                pluginComposerState={pluginComposerState}
                contextUsage={promptUsage}
                saveState={chatSaveState}
                getPluginSnapshot={getPluginSnapshotForActions}
                pluginSnapshot={pluginSnapshot}
            />

            {hasCharacters && activeChatIsGroup && activeChat ? (
                <GroupPanelHost
                    characters={characterSummaries.characters}
                    chatMetadata={activeChat.metadata}
                    chat={activeChat}
                    isOpenSignal={characterOpenSignal}
                    lorebookCollection={lorebookCollection}
                    pluginSnapshot={pluginSnapshot}
                    onChange={handleGroupPanelChange}
                    onChangeAvatar={handleGroupPanelChangeAvatar}
                    onClose={() => {
                        mobileCharacterOpen.value = false;
                        desktopCharacterOpen.value = false;
                    }}
                    onForceReply={handleGroupPanelForceReply}
                    onShowDebugPayload={handleShowDebugPayload}
                    onUpdateChatMetadata={handlePanelUpdateChatMetadata}
                />
            ) : hasCharacters ? (
                <CharacterPanelHost
                    chatMetadata={activeChat?.metadata}
                    character={character}
                    isOpenSignal={characterOpenSignal}
                    lorebookCollection={lorebookCollection}
                    pluginSnapshot={pluginSnapshot}
                    tagSuggestions={tagSuggestions}
                    onChange={handleCharacterPanelChange}
                    onBeforeAvatarUpload={handleCharacterPanelBeforeAvatarUpload}
                    onClose={() => {
                        mobileCharacterOpen.value = false;
                        desktopCharacterOpen.value = false;
                    }}
                    onSavedCharacter={handleCharacterPanelSavedCharacter}
                    onShowDebugPayload={handleShowDebugPayload}
                    onUpdateChatMetadata={handlePanelUpdateChatMetadata}
                />
            ) : null}

            <CommandPalette
                characterNamesById={characterNamesById}
                characters={characterSummaries.characters}
                chats={chatSummaries.chats}
                isOpen={paletteOpen}
                onClose={() => {
                    setPaletteOpen(false);
                    document
                        .querySelector<HTMLTextAreaElement>(
                            ".chat-composer-area textarea",
                        )
                        ?.focus();
                }}
                onNewChat={handleSidebarNewChat}
                onOpenOptions={handleOpenSettings}
                onSelectCharacter={handleSidebarSelectCharacter}
                onSelectChat={handleSidebarSelectChat}
                onToggleCharacterPanel={() => handleToggleCharacter?.()}
            />

            <OptionsModalHost
                character={character}
                connectionLoadError={connectionLoadError}
                connectionSecurityNotice={connectionSecurityNotice}
                connectionSecretsAccessible={connectionSecretsAccessible}
                connectionSettings={connectionSettings}
                messages={chatSession.messages}
                mode={mode}
                preferences={preferences}
                preferencesLoadError={preferencesLoadError}
                preferencesSaveStatus={preferencesSaveStatus}
                lorebookCollection={lorebookCollection}
                lorebookLoadError={lorebookLoadError}
                isLorebooksPluginEnabled={isLorebooksPluginEnabled}
                persona={personaEditorPersona}
                personaCollection={personaSummaries}
                personaLoadError={personaLoadError}
                pluginSnapshot={pluginSnapshot}
                onClose={handleOptionsClose}
                onConnectionSettingsChange={handleOptionsConnectionSettingsChange}
                onCreatePersona={handleOptionsCreatePersona}
                onDeletePersona={handleOptionsDeletePersona}
                onLorebookCollectionChange={setLorebookCollection}
                onPersonaChange={handleOptionsPersonaChange}
                onPersonaSelect={handleOptionsPersonaSelect}
                onPersonaSaved={applySavedPersona}
                onSetActivePersona={handleOptionsSetActivePersona}
                onPreferencesChange={handleOptionsPreferencesChange}
                onPresetCollectionChange={setPresetCollection}
                onSillyTavernSyncComplete={refreshSillyTavernSyncData}
                presetCollection={presetCollection}
                presetLoadError={presetLoadError}
                userStatus={userStatus}
            />

            <PluginModalHost snapshot={pluginSnapshot} />
            <PluginConfirmHost />
            {isPayloadModalOpen ? (
                <ChatPayloadModal
                    data={debugPayloadData}
                    error={debugPayloadError}
                    onClose={handleClosePayloadModal}
                    onRetry={handleShowDebugPayload}
                />
            ) : null}
        </main>
    );
}
