import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import { mergeCoreAndUserPluginManifests } from "#frontend/core-extensions";
import {
    deletePluginProfile,
    installManualArtifact,
    installPlugin,
    loadPluginManifests,
    loadPluginProfiles,
    loadPluginRegistry,
    missingPluginRequirements,
    savePluginEnabled,
    savePluginProfilesState,
    uninstallPlugin,
    unmetPluginRequirements,
    updatePlugin,
    type PluginRegistryEntry,
    type PluginProfilesPayload,
} from "#frontend/lib/api/client";
import { messageFromError } from "#frontend/lib/common/errors";
import { applyProfileToPlugins } from "#frontend/lib/plugins/activation";
import { resolveRequirements } from "#frontend/lib/plugins/capabilities";
import {
    BUILT_IN_PROFILES,
    buildAppliedEnabledMap,
    DEFAULT_PROFILE_ID,
    isStateCustom,
    type PluginProfile,
    type PluginProfilesState,
} from "#frontend/lib/plugins/profiles";
import {
    deactivatePlugin,
    getLoadedPlugins,
    getPluginSettingsPanels,
    setPluginEnabledState,
    subscribeToPluginRegistry,
} from "#frontend/lib/plugins/registry";
import { loadCoreRuntimePlugin, loadRuntimePlugin } from "#frontend/lib/plugins/runtime";
import {
    PLUGIN_CATEGORIES,
    PLUGIN_CATEGORY_LABELS,
    type PluginCategory,
    type PluginManifest,
} from "#frontend/lib/plugins/types";
import {
    type GrantablePluginPermission,
    getCachedPluginGrants,
    loadPluginPermissionGrants,
    setPluginPermissionGrant,
} from "#frontend/lib/plugins/grants";
import { collectAvailablePluginUpdates } from "#frontend/lib/plugins/updates";

import {
    pluginGrantErrorMessage,
    pluginGrantStatusMessage,
} from "./plugin-grant-descriptors";
import {
    type InstalledFilter,
    nextProfileName,
    pluginIdFromScopedId,
    type PluginsView,
    type RequestState,
    uniqueProfileId,
} from "./plugin-settings-helpers";
import {
    capabilityReference,
    cascadeDisabledNote,
    pluginNamesText,
    requirementNameResolver,
    requirementsNeeded,
    unmetRequirementMessage,
} from "./plugin-requirements";

export function usePluginSettings() {
    const [plugins, setPlugins] = useState<PluginManifest[]>([]);
    const [profilesPayload, setProfilesPayload] = useState<PluginProfilesPayload | null>(
        null,
    );
    const [requestState, setRequestState] = useState<RequestState>("idle");
    const [statusMessage, setStatusMessage] = useState("");
    const [openPluginId, setOpenPluginId] = useState("");
    const [searchTerm, setSearchTerm] = useState("");
    const [installedFilter, setInstalledFilter] = useState<InstalledFilter>("all");
    const [categoryFilter, setCategoryFilter] = useState<PluginCategory | "all">("all");
    const [activeView, setActiveView] = useState<PluginsView>("local");
    const [registryPlugins, setRegistryPlugins] = useState<PluginRegistryEntry[]>([]);
    const [registryLoaded, setRegistryLoaded] = useState(false);
    const [registryFailed, setRegistryFailed] = useState(false);
    /**
     * Only set after a successful manifest load: an empty list while the
     * request is in flight must not look like "everything is missing".
     */
    const [manifestsLoaded, setManifestsLoaded] = useState(false);
    const [movedCorePluginLegacyIds, setMovedCorePluginLegacyIds] = useState<string[]>(
        [],
    );
    const [manualArtifactAllowed, setManualArtifactAllowed] = useState(false);
    const [manualArtifactUrl, setManualArtifactUrl] = useState("");
    const [installingPluginId, setInstallingPluginId] = useState("");
    const [updatingPluginId, setUpdatingPluginId] = useState("");
    const [uninstallingPluginId, setUninstallingPluginId] = useState("");
    const [grantedByPlugin, setGrantedByPlugin] = useState<Record<string, string[]>>(() =>
        mapGrantedPermissions(getCachedPluginGrants().grants),
    );
    const [grantSavingPluginId, setGrantSavingPluginId] = useState("");
    const [manualInstallBusy, setManualInstallBusy] = useState(false);
    const [, setRegistryRevision] = useState(0);
    const operationInFlightRef = useRef(false);
    const loadedPlugins = getLoadedPlugins();
    const pluginSettingsPanels = getPluginSettingsPanels();

    useEffect(() => {
        void refreshAll();
    }, []);

    useEffect(
        () =>
            subscribeToPluginRegistry(() =>
                setRegistryRevision((revision) => revision + 1),
            ),
        [],
    );

    const currentEnabledMap = useMemo(() => {
        const map: Record<string, boolean> = {};
        for (const plugin of plugins) {
            map[plugin.id] = plugin.enabled !== false;
        }
        return map;
    }, [plugins]);

    const allProfiles = useMemo<PluginProfile[]>(() => {
        const builtins = profilesPayload?.builtinProfiles ?? BUILT_IN_PROFILES;
        const userProfiles = profilesPayload?.userProfiles ?? [];
        return [...builtins, ...userProfiles];
    }, [profilesPayload]);

    const activeProfileId = profilesPayload?.activeProfileId ?? DEFAULT_PROFILE_ID;
    const activeProfile =
        allProfiles.find((profile) => profile.id === activeProfileId) ?? allProfiles[0];
    const expectedEnabledMap = useMemo(() => {
        return activeProfile ? buildAppliedEnabledMap(activeProfile, plugins) : {};
    }, [activeProfile, plugins]);
    const isCustom = profilesPayload
        ? isStateCustom(currentEnabledMap, expectedEnabledMap)
        : false;
    const setProfilesStateFromSave = (state: PluginProfilesState) => {
        setProfilesPayload({
            activeProfileId: state.activeProfileId,
            lastApplied: state.lastApplied,
            customEnabledByProfile: state.customEnabledByProfile,
            builtinProfiles: profilesPayload?.builtinProfiles ?? BUILT_IN_PROFILES,
            userProfiles: state.userProfiles,
        });
    };

    const filteredPlugins = useMemo(() => {
        const search = searchTerm.trim().toLowerCase();
        return plugins.filter((plugin) => {
            const category = plugin.category ?? "other";
            const enabled = plugin.enabled !== false;

            if (categoryFilter !== "all" && category !== categoryFilter) {
                return false;
            }

            if (installedFilter === "installed" && !enabled) {
                return false;
            }

            if (installedFilter === "not-installed" && enabled) {
                return false;
            }

            if (search) {
                const haystack = [
                    plugin.name,
                    plugin.id,
                    plugin.description ?? "",
                    PLUGIN_CATEGORY_LABELS[category],
                ]
                    .join(" ")
                    .toLowerCase();

                if (!haystack.includes(search)) {
                    return false;
                }
            }

            return true;
        });
    }, [plugins, searchTerm, installedFilter, categoryFilter]);

    const groupedPlugins = useMemo(() => {
        const groups = new Map<PluginCategory, PluginManifest[]>();
        for (const plugin of filteredPlugins) {
            const category = plugin.category ?? "other";
            const bucket = groups.get(category) ?? [];
            bucket.push(plugin);
            groups.set(category, bucket);
        }
        return PLUGIN_CATEGORIES.filter((category) => groups.has(category)).map(
            (category) => [category, groups.get(category) ?? []] as const,
        );
    }, [filteredPlugins]);

    const categoryCounts = useMemo(() => {
        const counts = new Map<PluginCategory, number>();
        for (const plugin of plugins) {
            const category = plugin.category ?? "other";
            counts.set(category, (counts.get(category) ?? 0) + 1);
        }
        return counts;
    }, [plugins]);

    const localPluginIds = useMemo(
        () => new Set(plugins.map((plugin) => plugin.id)),
        [plugins],
    );

    const registryStatusById = useMemo(() => {
        const map = new Map<string, PluginRegistryEntry["status"]>();
        if (registryFailed) {
            return map;
        }
        for (const plugin of registryPlugins) {
            map.set(plugin.id, plugin.status);
        }
        return map;
    }, [registryFailed, registryPlugins]);

    const pluginUpdatesById = useMemo(
        () => collectAvailablePluginUpdates(plugins, registryPlugins),
        [plugins, registryPlugins],
    );

    const filteredRegistryPlugins = useMemo(() => {
        const search = searchTerm.trim().toLowerCase();
        return registryPlugins.filter((plugin) => {
            const installed = localPluginIds.has(plugin.id);

            if (categoryFilter !== "all" && plugin.category !== categoryFilter) {
                return false;
            }

            if (installedFilter === "installed" && !installed) {
                return false;
            }

            if (installedFilter === "not-installed" && installed) {
                return false;
            }

            if (search) {
                const haystack = [
                    plugin.name,
                    plugin.id,
                    plugin.description ?? "",
                    plugin.author ?? "",
                    PLUGIN_CATEGORY_LABELS[plugin.category],
                ]
                    .join(" ")
                    .toLowerCase();

                if (!haystack.includes(search)) {
                    return false;
                }
            }

            return true;
        });
    }, [categoryFilter, installedFilter, localPluginIds, registryPlugins, searchTerm]);

    const registryCategoryCounts = useMemo(() => {
        const counts = new Map<PluginCategory, number>();
        for (const plugin of registryPlugins) {
            counts.set(plugin.category, (counts.get(plugin.category) ?? 0) + 1);
        }
        return counts;
    }, [registryPlugins]);

    async function refreshAll() {
        if (operationInFlightRef.current) {
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");

        try {
            const [manifestResponse, profilesResponse] = await Promise.all([
                loadPluginManifests(),
                loadPluginProfiles(),
            ]);
            setPlugins(mergeCoreAndUserPluginManifests(manifestResponse.plugins));
            setProfilesPayload(profilesResponse);
            setMovedCorePluginLegacyIds(manifestResponse.movedCorePluginLegacyIds ?? []);
            setManifestsLoaded(true);
            setGrantedByPlugin(
                mapGrantedPermissions((await loadPluginPermissionGrants()).grants),
            );
            void refreshRegistry(false);
            setStatusMessage("");
            setRequestState("success");
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not load plugins."));
            setRequestState("error");
        } finally {
            operationInFlightRef.current = false;
        }
    }

    async function refreshRegistry(showStatus = true) {
        try {
            const registry = await loadPluginRegistry();
            setRegistryPlugins(registry.plugins);
            setManualArtifactAllowed(registry.allowManualArtifactInstall === true);
            setRegistryLoaded(true);
            setRegistryFailed(false);
        } catch (error) {
            setRegistryPlugins([]);
            setManualArtifactAllowed(false);
            setRegistryLoaded(true);
            setRegistryFailed(true);
            if (showStatus) {
                setStatusMessage(
                    messageFromError(error, "Could not load extension registry."),
                );
                setRequestState("error");
            }
        }
    }

    /**
     * Replaces the manifest list with the server's current one.
     *
     * `serverStatus` is computed per request, so any operation that can start or
     * stop a plugin's server module has to re-read the list or the card keeps
     * showing the old state.
     */
    async function refreshPluginManifests() {
        try {
            const response = await loadPluginManifests();
            setPlugins(mergeCoreAndUserPluginManifests(response.plugins));
            setMovedCorePluginLegacyIds(response.movedCorePluginLegacyIds ?? []);
        } catch {
            // The mutation already succeeded; a stale status line is better than
            // reporting a failure the user did not cause.
        }
    }

    /**
     * Saves one runtime approval and reactivates the plugin.
     *
     * The capability is baked into the API object handed to `activate()`, so a
     * live plugin only sees the new answer after it is loaded again. The server
     * also starts or stops the plugin's server module before it answers, which
     * is why the manifest list is re-read afterwards.
     */
    async function togglePluginGrant(
        plugin: PluginManifest,
        permission: GrantablePluginPermission,
        granted: boolean,
    ) {
        setGrantSavingPluginId(plugin.id);

        try {
            const payload = await setPluginPermissionGrant(
                plugin.id,
                permission,
                granted,
            );
            setGrantedByPlugin(mapGrantedPermissions(payload.grants));
            setStatusMessage(pluginGrantStatusMessage(permission, plugin.name, granted));

            if (plugin.enabled !== false) {
                await loadRuntimePlugin(plugin);
            }

            await refreshPluginManifests();
            setRequestState("success");
        } catch (error) {
            // Nothing was granted, so the switch stays off and the message says
            // why this machine cannot approve it.
            setStatusMessage(pluginGrantErrorMessage(error));
            setRequestState("error");
        } finally {
            setGrantSavingPluginId("");
        }
    }

    /**
     * Saves one enable/disable and applies everything it implies: runtime
     * activation, the plugins the server cascaded off, a manifest re-read, and
     * the profile override. Throws so the caller decides what the user sees.
     */
    async function performPluginEnabledChange(
        plugin: PluginManifest,
        nextEnabled: boolean,
    ) {
        const response = await savePluginEnabled(plugin.id, nextEnabled);
        const cascadeDisabled = response.cascadeDisabled ?? [];

        setPlugins(mergeCoreAndUserPluginManifests(response.plugins ?? []));
        setPluginEnabledState(plugin.id, nextEnabled);

        if (plugin.source === "core") {
            if (nextEnabled) {
                await loadCoreRuntimePlugin(plugin.id);
            } else {
                deactivatePlugin(plugin.id);
            }
        } else if (nextEnabled) {
            const nextPlugin =
                response.plugins?.find((item) => item.id === plugin.id) ??
                response.plugin;
            if (nextPlugin) {
                await loadRuntimePlugin(nextPlugin);
            }
        } else {
            deactivatePlugin(plugin.id);
        }

        // A provider that went off takes its dependents with it; the server
        // returns the ids because it is the one that decides.
        for (const id of cascadeDisabled) {
            setPluginEnabledState(id, false);
            deactivatePlugin(id);
        }

        await refreshPluginManifests();
        await recordProfileToggle(plugin.id, nextEnabled);

        return cascadeDisabled;
    }

    async function recordProfileToggle(pluginId: string, nextEnabled: boolean) {
        if (!profilesPayload || !activeProfile) {
            return;
        }

        const profileDefaults = buildAppliedEnabledMap(activeProfile, plugins);
        const currentOverrides =
            profilesPayload.customEnabledByProfile[activeProfile.id] ?? {};
        const nextOverrides = { ...currentOverrides };

        if (nextEnabled === profileDefaults[pluginId]) {
            delete nextOverrides[pluginId];
        } else {
            nextOverrides[pluginId] = nextEnabled;
        }

        const customEnabledByProfile = {
            ...profilesPayload.customEnabledByProfile,
        };
        if (Object.keys(nextOverrides).length > 0) {
            customEnabledByProfile[activeProfile.id] = nextOverrides;
        } else {
            delete customEnabledByProfile[activeProfile.id];
        }

        const saved = await savePluginProfilesState({
            version: 1,
            activeProfileId: profilesPayload.activeProfileId,
            lastApplied: profilesPayload.lastApplied,
            customEnabledByProfile,
            userProfiles: profilesPayload.userProfiles,
        });
        setProfilesStateFromSave(saved.state);
    }

    async function togglePlugin(plugin: PluginManifest) {
        if (operationInFlightRef.current) {
            return;
        }

        operationInFlightRef.current = true;
        const nextEnabled = plugin.enabled === false;
        const enablingUnverified =
            nextEnabled &&
            plugin.source !== "core" &&
            plugin.install?.source !== "registry" &&
            !registryStatusById.has(plugin.id);
        setRequestState("loading");

        try {
            const cascadeDisabled = await performPluginEnabledChange(plugin, nextEnabled);
            const cascadeNames = cascadeDisabled.map(nameOfPlugin);

            setStatusMessage(
                `${plugin.name} ${nextEnabled ? "enabled" : "disabled"}.${cascadeDisabledNote(
                    cascadeNames,
                )}${
                    enablingUnverified
                        ? " This plugin is unverified; keep it enabled only if you completely trust the author."
                        : ""
                }`,
            );
            setRequestState("success");
        } catch (error) {
            // The card disables this control when a requirement is unmet, so a
            // 409 here means the state moved under it. Show the server's own
            // account and re-read the list so the card agrees.
            const unmet = unmetPluginRequirements(error);

            if (unmet) {
                setStatusMessage(
                    `${plugin.name} could not be enabled. ${unmetRequirementMessage(unmet)}`,
                );
                await refreshPluginManifests();
            } else {
                setStatusMessage(messageFromError(error, "Could not update plugin."));
            }

            setRequestState("error");
        } finally {
            operationInFlightRef.current = false;
        }
    }

    /**
     * "Enable X too": turns each provider on through the same path as its own
     * toggle — including loading it into the runtime — then enables this plugin.
     * The server still gates every step, so its errors surface unchanged.
     */
    async function enablePluginWithProviders(
        plugin: PluginManifest,
        providerIds: readonly string[],
    ) {
        if (operationInFlightRef.current) {
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");

        try {
            const enabledNames: string[] = [];

            for (const providerId of providerIds) {
                const provider = plugins.find((item) => item.id === providerId);

                if (!provider || provider.enabled !== false) {
                    continue;
                }

                await performPluginEnabledChange(provider, true);
                enabledNames.push(provider.name);
            }

            await performPluginEnabledChange(plugin, true);

            setStatusMessage(
                `${plugin.name} enabled.${
                    enabledNames.length > 0
                        ? ` ${pluginNamesText(enabledNames)} ${
                              enabledNames.length === 1 ? "was" : "were"
                          } enabled first.`
                        : ""
                }`,
            );
            setRequestState("success");
        } catch (error) {
            const unmet = unmetPluginRequirements(error);

            if (unmet) {
                setStatusMessage(
                    `${plugin.name} could not be enabled. ${unmetRequirementMessage(unmet)}`,
                );
                await refreshPluginManifests();
            } else {
                setStatusMessage(
                    messageFromError(error, "Could not enable the required plugins."),
                );
            }

            setRequestState("error");
        } finally {
            operationInFlightRef.current = false;
        }
    }

    function nameOfPlugin(pluginId: string) {
        return requirementNameResolver(plugins, registryPlugins)(pluginId);
    }

    /** " Also installed X and enabled Y." from an install/update response. */
    function installedRequirementsNote(result: {
        installedRequirements?: string[];
        enabledRequirements?: string[];
    }) {
        const parts: string[] = [];
        const installed = (result.installedRequirements ?? []).map(nameOfPlugin);
        const enabled = (result.enabledRequirements ?? []).map(nameOfPlugin);

        if (installed.length > 0) {
            parts.push(`installed ${pluginNamesText(installed)}`);
        }

        if (enabled.length > 0) {
            parts.push(`enabled ${pluginNamesText(enabled)}`);
        }

        return parts.length > 0 ? ` Also ${parts.join(" and ")} for it.` : "";
    }

    /**
     * A 409 `requirements-missing` is the server's list of what an install has
     * to bring along; say it instead of showing the generic request failure.
     */
    function installRequirementErrorMessage(error: unknown, fallback: string) {
        const missing = missingPluginRequirements(error);

        if (!missing) {
            return messageFromError(error, fallback);
        }

        const sentences: string[] = [];
        const providers = [
            ...missing.install.map(nameOfPlugin),
            ...missing.enable.map(nameOfPlugin),
        ];

        if (providers.length === 0) {
            // Nothing actionable to name (for example a Store entry whose
            // providers are only known to the server): the server's sentence
            // is the honest one.
            return messageFromError(error, fallback);
        }

        sentences.push(`Install or enable ${pluginNamesText(providers)} first.`);

        if (missing.unresolved.length > 0) {
            sentences.push(
                `No available plugin provides ${missing.unresolved
                    .map((item) => capabilityReference(item.capability, item.version))
                    .join(", ")}.`,
            );
        }

        return `${fallback.replace(/\.$/, "")}. ${sentences.join(" ")}`.trim();
    }

    /**
     * What an install or update of this plugin still needs. Computed from the
     * same rules the server applies, so the UI and the request agree on
     * whether `withRequirements` has to be sent.
     */
    function requirementResolutionFor(entry: {
        id: string;
        provides?: PluginManifest["provides"];
        requires?: PluginManifest["requires"];
    }) {
        return resolveRequirements(entry, plugins, registryPlugins);
    }

    async function installStorePlugin(plugin: PluginRegistryEntry) {
        if (operationInFlightRef.current) {
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");
        setInstallingPluginId(plugin.id);

        try {
            const resolution = requirementResolutionFor(plugin);
            const installedPlugin = await installAndApplyEnabled(plugin.id, true, () =>
                installPlugin(plugin.id, {
                    withRequirements: requirementsNeeded(resolution),
                }),
            );
            setStatusMessage(
                `${plugin.name} installed and enabled.${installedRequirementsNote(
                    installedPlugin,
                )}`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(
                installRequirementErrorMessage(error, "Could not install extension."),
            );
            setRequestState("error");
        } finally {
            setInstallingPluginId("");
            operationInFlightRef.current = false;
        }
    }

    async function updateStorePlugin(plugin: PluginRegistryEntry) {
        if (operationInFlightRef.current) {
            return;
        }

        const installedPlugin = plugins.find((item) => item.id === plugin.id);

        if (!installedPlugin) {
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");
        setUpdatingPluginId(plugin.id);

        try {
            const shouldRemainEnabled = installedPlugin.enabled !== false;
            const resolution = requirementResolutionFor(plugin);
            const updatedPlugin = await installAndApplyEnabled(
                plugin.id,
                shouldRemainEnabled,
                // Store updates intentionally resolve the current registry artifact.
                // The managed update endpoint preserves the installed source, which is
                // correct for Local Plugins but wrong for replacing a manual artifact
                // with the verified Store entry of the same ID.
                () =>
                    installPlugin(plugin.id, {
                        withRequirements: requirementsNeeded(resolution),
                    }),
            );
            setStatusMessage(
                `${updatedPlugin.name} updated from the Extension Store${
                    shouldRemainEnabled ? " and enabled" : ""
                }.${installedRequirementsNote(updatedPlugin)}`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(
                installRequirementErrorMessage(error, "Could not update extension."),
            );
            setRequestState("error");
        } finally {
            setUpdatingPluginId("");
            operationInFlightRef.current = false;
        }
    }

    async function installManualPlugin() {
        if (operationInFlightRef.current) {
            return;
        }

        const artifactUrl = manualArtifactUrl.trim();

        if (!artifactUrl) {
            setStatusMessage("Enter an HTTPS ZIP artifact URL.");
            setRequestState("error");
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");
        setManualInstallBusy(true);

        try {
            const installedPlugin = await installAndApplyEnabled("", true, () =>
                installManualArtifact(artifactUrl),
            );
            setManualArtifactUrl("");
            setStatusMessage(
                `${installedPlugin.name} installed from a manual artifact and enabled. Keep it enabled only if you trust the source.`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(
                messageFromError(error, "Could not install manual artifact."),
            );
            setRequestState("error");
        } finally {
            setManualInstallBusy(false);
            operationInFlightRef.current = false;
        }
    }

    async function updateManagedPlugin(plugin: PluginManifest) {
        if (!plugin.install || operationInFlightRef.current) {
            return;
        }

        operationInFlightRef.current = true;
        setRequestState("loading");
        setUpdatingPluginId(plugin.id);

        try {
            const shouldRemainEnabled = plugin.enabled !== false;
            // The new version may add a hard requirement; the managed update is
            // the only place that can satisfy it for this plugin.
            const registryEntry = registryPlugins.find((item) => item.id === plugin.id);
            const resolution = requirementResolutionFor(registryEntry ?? plugin);
            const updatedPlugin = await installAndApplyEnabled(
                plugin.id,
                shouldRemainEnabled,
                () =>
                    updatePlugin(plugin.id, {
                        withRequirements: requirementsNeeded(resolution),
                    }),
            );
            setStatusMessage(
                `${updatedPlugin.name} updated${
                    shouldRemainEnabled ? " and enabled" : ""
                }.${installedRequirementsNote(updatedPlugin)}`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(
                installRequirementErrorMessage(error, "Could not update plugin."),
            );
            setRequestState("error");
        } finally {
            setUpdatingPluginId("");
            operationInFlightRef.current = false;
        }
    }

    async function uninstallManagedPlugin(
        plugin: PluginManifest,
        options: { deleteData?: boolean } = {},
    ): Promise<{ ok: boolean; message: string }> {
        if (!plugin.install || operationInFlightRef.current) {
            return { ok: false, message: "This plugin cannot be uninstalled." };
        }

        operationInFlightRef.current = true;
        setRequestState("loading");
        setUninstallingPluginId(plugin.id);

        try {
            const response = await uninstallPlugin(plugin.id, options);
            const cascadeDisabled = response.cascadeDisabled ?? [];

            deactivatePlugin(plugin.id);
            setPlugins(mergeCoreAndUserPluginManifests(response.plugins ?? []));
            setOpenPluginId((current) => (current === plugin.id ? "" : current));

            // Dependents the server switched off lose their runtime too, exactly
            // like a disable through their own toggle.
            for (const id of cascadeDisabled) {
                setPluginEnabledState(id, false);
                deactivatePlugin(id);
            }

            await prunePluginProfileState(plugin.id);
            const message = `${
                options.deleteData
                    ? `${plugin.name} uninstalled and its saved data was deleted.`
                    : `${plugin.name} uninstalled. Its saved data was kept for a future reinstall.`
            }${cascadeDisabledNote(cascadeDisabled.map(nameOfPlugin))}`;
            setStatusMessage(message);
            setRequestState("success");
            return { ok: true, message };
        } catch (error) {
            const message = messageFromError(error, "Could not uninstall plugin.");
            setStatusMessage(message);
            setRequestState("error");
            return { ok: false, message };
        } finally {
            setUninstallingPluginId("");
            operationInFlightRef.current = false;
        }
    }

    /**
     * Stale profile keys are harmless for activation (profiles only iterate
     * installed plugins), but they would count as a "custom" profile state
     * after the plugin disappears. Drop the removed id from the two maps that
     * drive that comparison.
     */
    async function prunePluginProfileState(pluginId: string) {
        if (!profilesPayload) {
            return;
        }

        const lastApplied = { ...profilesPayload.lastApplied };
        let changed = Object.prototype.hasOwnProperty.call(lastApplied, pluginId);
        delete lastApplied[pluginId];

        const customEnabledByProfile: Record<string, Record<string, boolean>> = {};

        for (const [profileId, overrides] of Object.entries(
            profilesPayload.customEnabledByProfile,
        )) {
            if (Object.prototype.hasOwnProperty.call(overrides, pluginId)) {
                const next = { ...overrides };
                delete next[pluginId];
                changed = true;

                if (Object.keys(next).length > 0) {
                    customEnabledByProfile[profileId] = next;
                }

                continue;
            }

            customEnabledByProfile[profileId] = overrides;
        }

        if (!changed) {
            return;
        }

        try {
            const saved = await savePluginProfilesState({
                version: 1,
                activeProfileId: profilesPayload.activeProfileId,
                lastApplied,
                customEnabledByProfile,
                userProfiles: profilesPayload.userProfiles,
            });
            setProfilesStateFromSave(saved.state);
        } catch {
            // Profile cleanup is best effort; stale ids never block discovery.
        }
    }

    async function installAndApplyEnabled(
        requestedPluginId: string,
        enabled: boolean,
        installRequest: () => Promise<{
            ok: true;
            plugin: PluginManifest;
            plugins: PluginManifest[];
            installedRequirements?: string[];
            enabledRequirements?: string[];
        }>,
    ) {
        const installResponse = await installRequest();
        let installedPlugin = installResponse.plugin;
        const pluginId = requestedPluginId || installedPlugin.id;
        let nextPlugins = installResponse.plugins;

        if ((installedPlugin.enabled !== false) !== enabled) {
            const enableResponse = await savePluginEnabled(pluginId, enabled);
            installedPlugin = enableResponse.plugins?.find(
                (item) => item.id === pluginId,
            ) ??
                enableResponse.plugin ?? { ...installedPlugin, enabled };
            nextPlugins = enableResponse.plugins ?? nextPlugins;
        }

        setPlugins(mergeCoreAndUserPluginManifests(nextPlugins));
        setPluginEnabledState(pluginId, enabled);

        if (enabled) {
            await loadRuntimePlugin({ ...installedPlugin, enabled: true });
        } else {
            deactivatePlugin(pluginId);
        }

        // Install/update can restart a server module; the returned manifests
        // predate that, so re-read them once the activation settled.
        await refreshPluginManifests();

        return {
            ...installedPlugin,
            enabled,
            installedRequirements: installResponse.installedRequirements,
            enabledRequirements: installResponse.enabledRequirements,
        };
    }

    function loadedState(plugin: PluginManifest) {
        return loadedPlugins.find((item) => item.manifest.id === plugin.id);
    }

    function settingsPanelsForPlugin(pluginId: string) {
        return pluginSettingsPanels.filter(
            (panel) => pluginIdFromScopedId(panel.id) === pluginId,
        );
    }

    async function applyProfile(profile: PluginProfile) {
        if (!profilesPayload) return;
        setRequestState("loading");

        try {
            const profileOverrides =
                profilesPayload.customEnabledByProfile[profile.id] ?? {};
            const profileWithOverrides: PluginProfile = {
                ...profile,
                enabledPlugins: {
                    ...profile.enabledPlugins,
                    ...profileOverrides,
                },
            };
            const { appliedEnabled, enabledChanges, configChanges } =
                await applyProfileToPlugins(profileWithOverrides, plugins);
            const refreshed = await loadPluginManifests();
            setPlugins(mergeCoreAndUserPluginManifests(refreshed.plugins));

            const nextState: PluginProfilesState = {
                version: 1,
                activeProfileId: profile.id,
                lastApplied: appliedEnabled,
                customEnabledByProfile: profilesPayload.customEnabledByProfile,
                userProfiles: profilesPayload.userProfiles,
            };
            const saved = await savePluginProfilesState(nextState);
            setProfilesStateFromSave(saved.state);

            const summary =
                enabledChanges.length === 0 && configChanges.length === 0
                    ? `${profile.name} applied. No plugins needed to change.`
                    : `${profile.name} applied. ${enabledChanges.length} toggled, ${configChanges.length} config${configChanges.length === 1 ? "" : "s"} restored.`;
            setStatusMessage(summary);
            setRequestState("success");
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not apply profile."));
            setRequestState("error");
        }
    }

    async function createNewProfile() {
        if (!profilesPayload) return;
        const name = nextProfileName("Plugin profile", allProfiles);
        const id = uniqueProfileId(name, allProfiles);

        setRequestState("loading");
        try {
            const newProfile: PluginProfile = {
                id,
                name,
                description: "Starts from each plugin's installed default state.",
                builtin: false,
                enabledPlugins: {},
            };
            const { appliedEnabled, enabledChanges } = await applyProfileToPlugins(
                newProfile,
                plugins,
            );
            const refreshed = await loadPluginManifests();
            setPlugins(mergeCoreAndUserPluginManifests(refreshed.plugins));

            const nextState: PluginProfilesState = {
                version: 1,
                activeProfileId: id,
                lastApplied: appliedEnabled,
                customEnabledByProfile: profilesPayload.customEnabledByProfile,
                userProfiles: [
                    ...profilesPayload.userProfiles.filter(
                        (profile) => profile.id !== id,
                    ),
                    newProfile,
                ],
            };
            const saved = await savePluginProfilesState(nextState);
            setProfilesStateFromSave(saved.state);
            setStatusMessage(
                `Created "${name}" from plugin defaults. ${enabledChanges.length} toggled.`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not create profile."));
            setRequestState("error");
        }
    }

    async function duplicateActiveProfile() {
        if (!profilesPayload || !activeProfile) return;
        const name = nextProfileName(`${activeProfile.name} Copy`, allProfiles);
        const id = uniqueProfileId(name, allProfiles);

        setRequestState("loading");
        try {
            const duplicated: PluginProfile = {
                ...activeProfile,
                id,
                name,
                builtin: false,
                description: activeProfile.description || "User-defined profile.",
                enabledPlugins: { ...activeProfile.enabledPlugins },
                pluginConfig: activeProfile.pluginConfig
                    ? structuredClone(activeProfile.pluginConfig)
                    : undefined,
            };
            const nextState: PluginProfilesState = {
                version: 1,
                activeProfileId: id,
                lastApplied: { ...profilesPayload.lastApplied },
                customEnabledByProfile: {
                    ...profilesPayload.customEnabledByProfile,
                    ...(profilesPayload.customEnabledByProfile[activeProfile.id]
                        ? {
                              [id]: {
                                  ...profilesPayload.customEnabledByProfile[
                                      activeProfile.id
                                  ],
                              },
                          }
                        : {}),
                },
                userProfiles: [...profilesPayload.userProfiles, duplicated],
            };
            const saved = await savePluginProfilesState(nextState);
            setProfilesStateFromSave(saved.state);
            setStatusMessage(`Duplicated "${activeProfile.name}" as "${name}".`);
            setRequestState("success");
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not duplicate profile."));
            setRequestState("error");
        }
    }

    async function deleteActiveProfile() {
        if (!profilesPayload || !activeProfile || activeProfile.builtin) return;
        setRequestState("loading");
        try {
            const response = await deletePluginProfile(activeProfile.id);
            const fallbackProfile =
                allProfiles.find(
                    (profile) => profile.id === response.state.activeProfileId,
                ) ?? BUILT_IN_PROFILES[0];
            const fallbackOverrides =
                response.state.customEnabledByProfile[fallbackProfile.id] ?? {};
            const { appliedEnabled, enabledChanges, configChanges } =
                await applyProfileToPlugins(
                    {
                        ...fallbackProfile,
                        enabledPlugins: {
                            ...fallbackProfile.enabledPlugins,
                            ...fallbackOverrides,
                        },
                    },
                    plugins,
                );
            const refreshed = await loadPluginManifests();
            setPlugins(mergeCoreAndUserPluginManifests(refreshed.plugins));

            const saved = await savePluginProfilesState({
                ...response.state,
                lastApplied: appliedEnabled,
            });
            setProfilesStateFromSave(saved.state);
            setStatusMessage(
                `Deleted "${activeProfile.name}" and applied ${fallbackProfile.name}. ${enabledChanges.length} toggled${
                    configChanges.length > 0
                        ? `; ${configChanges.length} config restored.`
                        : "."
                }`,
            );
            setRequestState("success");
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not delete profile."));
            setRequestState("error");
        }
    }

    async function updateActiveProfileDetails(details: {
        description: string;
        name: string;
    }) {
        if (!profilesPayload || !activeProfile || activeProfile.builtin) {
            return false;
        }

        const name = details.name.trim();
        const description = details.description.trim();

        if (!name) {
            setStatusMessage("Profile name cannot be empty.");
            setRequestState("error");
            return false;
        }

        const nameTaken = allProfiles.some(
            (profile) =>
                profile.id !== activeProfile.id &&
                profile.name.trim().toLowerCase() === name.toLowerCase(),
        );

        if (nameTaken) {
            setStatusMessage(`A profile named "${name}" already exists.`);
            setRequestState("error");
            return false;
        }

        setRequestState("loading");

        try {
            const nextState: PluginProfilesState = {
                version: 1,
                activeProfileId: profilesPayload.activeProfileId,
                lastApplied: profilesPayload.lastApplied,
                customEnabledByProfile: profilesPayload.customEnabledByProfile,
                userProfiles: profilesPayload.userProfiles.map((profile) =>
                    profile.id === activeProfile.id
                        ? {
                              ...profile,
                              name,
                              description: description || undefined,
                          }
                        : profile,
                ),
            };
            const saved = await savePluginProfilesState(nextState);

            setProfilesStateFromSave(saved.state);
            setStatusMessage(`Updated "${name}".`);
            setRequestState("success");
            return true;
        } catch (error) {
            setStatusMessage(messageFromError(error, "Could not update profile."));
            setRequestState("error");
            return false;
        }
    }

    return {
        activeProfile,
        activeView,
        allProfiles,
        applyProfile,
        categoryCounts,
        categoryFilter,
        createNewProfile,
        deleteActiveProfile,
        duplicateActiveProfile,
        filteredPlugins,
        filteredRegistryPlugins,
        groupedPlugins,
        installedFilter,
        installingPluginId,
        installStorePlugin,
        updateStorePlugin,
        installManualPlugin,
        isCustom,
        loadedState,
        localPluginIds,
        manualArtifactAllowed,
        manualArtifactUrl,
        manualInstallBusy,
        openPluginId,
        manifestsLoaded,
        movedCorePluginLegacyIds,
        plugins,
        pluginUpdatesById,
        refreshAll,
        refreshRegistry,
        registryCategoryCounts,
        registryFailed,
        registryLoaded,
        registryPlugins,
        registryStatusById,
        requestState,
        searchTerm,
        setActiveView,
        setCategoryFilter,
        setInstalledFilter,
        setManualArtifactUrl,
        setOpenPluginId,
        setSearchTerm,
        settingsPanelsForPlugin,
        statusMessage,
        grantSavingPluginId,
        grantedByPlugin,
        togglePlugin,
        enablePluginWithProviders,
        togglePluginGrant,
        uninstallManagedPlugin,
        uninstallingPluginId,
        updatingPluginId,
        updateManagedPlugin,
        updateActiveProfileDetails,
    };
}

function mapGrantedPermissions(
    grants: Record<string, { permissions: string[] }>,
): Record<string, string[]> {
    const map: Record<string, string[]> = {};
    for (const [pluginId, grant] of Object.entries(grants)) {
        map[pluginId] = grant.permissions;
    }
    return map;
}
