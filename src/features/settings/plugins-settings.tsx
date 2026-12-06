import { useMemo, useState } from "preact/hooks";
import {
    AlertTriangle,
    Boxes,
    Download,
    Layers,
    RefreshCw,
    Search,
    ShieldAlert,
    ShieldCheck,
    Star,
    XCircle,
} from "lucide-preact";

import { ConfirmDialog } from "#frontend/components/ui/confirm-dialog";
import type { PluginRegistryEntry } from "#frontend/lib/api/client";
import {
    cascadeDisableSet,
    resolveRequirements,
} from "#frontend/lib/plugins/capabilities";

import {
    PLUGIN_CATEGORIES,
    PLUGIN_CATEGORY_LABELS,
    type PluginAppSnapshot,
    type PluginCategory,
    type PluginManifest,
} from "#frontend/lib/plugins/types";

import { MOVED_CORE_PLUGINS } from "#frontend/lib/plugins/moved-plugins";

import { PluginInstallConsentDialog } from "./plugins/plugin-install-consent";

import { PluginCard } from "./plugins/plugin-card";
import { PluginIcon } from "./plugins/plugin-icon";
import { PluginPermissionList } from "./plugins/plugin-permission-list";
import { findNewPluginPermissions } from "./plugins/plugin-permissions";
import {
    dependentsText,
    requirementNameResolver,
    summarizePluginRequirements,
} from "./plugins/plugin-requirements";
import { ProfileBar } from "./plugins/profile-bar";
import { CATEGORY_ICONS, storeEntryState } from "./plugins/plugin-settings-helpers";
import { StorePluginCard } from "./plugins/store-plugin-card";
import { usePluginSettings } from "./plugins/use-plugin-settings";

type PluginsSettingsProps = {
    pluginSnapshot: PluginAppSnapshot;
};

export function PluginsSettings({ pluginSnapshot }: PluginsSettingsProps) {
    const pluginSettings = usePluginSettings();
    const {
        activeProfile,
        activeView,
        allProfiles,
        applyProfile,
        categoryCounts,
        categoryFilter,
        createNewProfile,
        deleteActiveProfile,
        duplicateActiveProfile,
        enablePluginWithProviders,
        filteredPlugins,
        filteredRegistryPlugins,
        grantSavingPluginId,
        grantedByPlugin,
        groupedPlugins,
        installedFilter,
        installingPluginId,
        installManualPlugin,
        installStorePlugin,
        isCustom,
        loadedState,
        localPluginIds,
        manualArtifactAllowed,
        manualArtifactUrl,
        manualInstallBusy,
        manifestsLoaded,
        movedCorePluginLegacyIds,
        openPluginId,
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
        togglePlugin,
        togglePluginGrant,
        uninstallManagedPlugin,
        uninstallingPluginId,
        updatingPluginId,
        updateManagedPlugin,
        updateStorePlugin,
        updateActiveProfileDetails,
    } = pluginSettings;
    // Extensions that left the bundle are announced only when this install
    // actually used them: their data folder is the evidence. A fresh install
    // never had them, so nothing is shown as "missing".
    const movedPluginRows = !manifestsLoaded
        ? []
        : MOVED_CORE_PLUGINS.filter(
              (moved) =>
                  movedCorePluginLegacyIds.includes(moved.id) &&
                  !plugins.some((plugin) => plugin.id === moved.id),
          ).map((moved) => ({
              moved,
              entry: registryPlugins.find((plugin) => plugin.id === moved.id),
          }));
    // Installing from the notice asks for permissions first, exactly like the
    // Store card: the same extension must not install differently depending on
    // which button was clicked.
    const [movedConsentId, setMovedConsentId] = useState<string | null>(null);
    const movedConsentEntry = movedPluginRows.find(
        (row) => row.moved.id === movedConsentId,
    )?.entry;

    const unverifiedLocalPlugins = plugins.filter((plugin) => {
        if (plugin.source === "core") {
            return false;
        }

        if (plugin.install) {
            return plugin.install.source !== "registry";
        }

        return !registryStatusById.has(plugin.id);
    });
    const enabledUnverifiedCount = unverifiedLocalPlugins.filter(
        (plugin) => plugin.enabled !== false,
    ).length;
    const selectedLocalPlugin =
        filteredPlugins.find((plugin) => plugin.id === openPluginId) ??
        filteredPlugins[0];
    // The Store mirrors Local Plugins: a compact list, and the selected entry
    // shows its description and permissions on demand instead of stacking a
    // full card per extension.
    const [openStorePluginId, setOpenStorePluginId] = useState<string | null>(null);
    const selectedStorePlugin =
        filteredRegistryPlugins.find((plugin) => plugin.id === openStorePluginId) ??
        filteredRegistryPlugins[0];
    const groupedRegistryPlugins = useMemo(() => {
        const groups = new Map<PluginCategory, PluginRegistryEntry[]>();

        for (const plugin of filteredRegistryPlugins) {
            const bucket = groups.get(plugin.category) ?? [];
            bucket.push(plugin);
            groups.set(plugin.category, bucket);
        }

        return PLUGIN_CATEGORIES.filter((category) => groups.has(category)).map(
            (category) => [category, groups.get(category) ?? []] as const,
        );
    }, [filteredRegistryPlugins]);
    const installedStorePlugin = selectedStorePlugin
        ? plugins.find((plugin) => plugin.id === selectedStorePlugin.id)
        : undefined;
    const resolveRequirementName = useMemo(
        () => requirementNameResolver(plugins, registryPlugins),
        [plugins, registryPlugins],
    );
    // What the selected local plugin provides, and what it needs from the rest
    // of the install. One helper drives both cards so their wording matches.
    const localRequirements = useMemo(
        () =>
            selectedLocalPlugin
                ? summarizePluginRequirements(
                      selectedLocalPlugin,
                      plugins,
                      registryPlugins,
                      resolveRequirementName,
                  )
                : undefined,
        [selectedLocalPlugin, plugins, registryPlugins, resolveRequirementName],
    );
    const storeRequirements = useMemo(
        () =>
            selectedStorePlugin
                ? summarizePluginRequirements(
                      selectedStorePlugin,
                      plugins,
                      registryPlugins,
                      resolveRequirementName,
                  )
                : undefined,
        [selectedStorePlugin, plugins, registryPlugins, resolveRequirementName],
    );
    const storeResolution = useMemo(
        () =>
            selectedStorePlugin
                ? resolveRequirements(selectedStorePlugin, plugins, registryPlugins)
                : undefined,
        [selectedStorePlugin, plugins, registryPlugins],
    );
    const [uninstallTarget, setUninstallTarget] = useState<PluginManifest | null>(null);
    const [deletePluginData, setDeletePluginData] = useState(false);
    const isUninstallingTarget = Boolean(
        uninstallTarget && uninstallingPluginId === uninstallTarget.id,
    );
    // Enabling a plugin whose provider is off is a one-click repair. Disabling
    // or removing a plugin others depend on is not, so it asks first.
    const [disableTarget, setDisableTarget] = useState<{
        plugin: PluginManifest;
        dependents: PluginManifest[];
    } | null>(null);

    function dependentsOf(pluginId: string) {
        return cascadeDisableSet(pluginId, plugins)
            .map((id) => plugins.find((plugin) => plugin.id === id))
            .filter((plugin): plugin is PluginManifest => Boolean(plugin));
    }

    const uninstallDependents = uninstallTarget ? dependentsOf(uninstallTarget.id) : [];

    // Local "Update" re-resolves the registry artifact like the Store does, so
    // it must ask for consent whenever the new version adds permissions.
    const [updateConsent, setUpdateConsent] = useState<{
        plugin: PluginManifest;
        addedPermissions: string[];
    } | null>(null);

    function requestManagedUpdate(plugin: PluginManifest) {
        const registryEntry = registryPlugins.find((item) => item.id === plugin.id);
        const addedPermissions =
            plugin.install?.source === "registry"
                ? findNewPluginPermissions(registryEntry?.permissions, plugin.permissions)
                : [];

        if (addedPermissions.length === 0) {
            void updateManagedPlugin(plugin);
            return;
        }

        setUpdateConsent({ plugin, addedPermissions });
    }

    function requestUninstall(plugin: PluginManifest) {
        setDeletePluginData(false);
        setUninstallTarget(plugin);
    }

    function requestToggle(plugin: PluginManifest) {
        // Turning something off is safe to do in one click unless other plugins
        // depend on it; the server would switch those off too.
        if (plugin.enabled !== false) {
            const dependents = dependentsOf(plugin.id);

            if (dependents.length > 0) {
                setDisableTarget({ plugin, dependents });
                return;
            }
        }

        void togglePlugin(plugin);
    }

    async function confirmUninstall() {
        const target = uninstallTarget;

        if (!target) {
            return;
        }

        const result = await uninstallManagedPlugin(target, {
            deleteData: deletePluginData,
        });

        if (!result.ok) {
            throw new Error(result.message);
        }

        setUninstallTarget(null);
    }

    return (
        <section className="tool-window plugins-settings">
            <header className="settings-section-heading plugins-heading">
                <div>
                    <h2>Plugins</h2>
                    <p>
                        Core extensions and trusted local plugins. Switch profiles to tune
                        the engine for the experience you want.
                    </p>
                </div>
                <button
                    type="button"
                    disabled={requestState === "loading"}
                    onClick={() => void refreshAll()}
                >
                    <RefreshCw size={16} />
                    Refresh
                </button>
            </header>

            <div className="plugins-view-switcher">
                {(
                    [
                        ["local", "Local Plugins"],
                        ["store", "Extension Store"],
                    ] as const
                ).map(([value, label]) => (
                    <button
                        key={value}
                        type="button"
                        className={activeView === value ? "active" : ""}
                        onClick={() => {
                            setActiveView(value);
                            if (value === "store" && !registryLoaded) {
                                void refreshRegistry();
                            }
                        }}
                    >
                        {label}
                        {value === "store" && pluginUpdatesById.size > 0 && (
                            <span
                                className="plugins-view-dot"
                                title="Plugin updates available"
                                role="img"
                                aria-label="Plugin updates available"
                            />
                        )}
                    </button>
                ))}
            </div>

            {activeView === "local" && movedPluginRows.length > 0 && (
                <div className="plugin-moved-list">
                    {movedPluginRows.map(({ moved, entry }) => (
                        <div className="plugin-moved" key={moved.id} role="note">
                            <Boxes size={17} aria-hidden="true" />
                            <div className="plugin-moved-text">
                                <strong>{moved.name}</strong>
                                <p>
                                    {moved.description} This extension now installs from
                                    the Store, so it can be updated without an app
                                    release. Your saved settings move with it.
                                </p>
                            </div>
                            <button
                                type="button"
                                className="plugin-install-button"
                                disabled={
                                    !entry ||
                                    installingPluginId === moved.id ||
                                    requestState === "loading"
                                }
                                onClick={() => entry && setMovedConsentId(moved.id)}
                            >
                                {installingPluginId === moved.id
                                    ? "Installing…"
                                    : entry
                                      ? "Install"
                                      : "Not in Store"}
                            </button>
                        </div>
                    ))}
                </div>
            )}

            {activeView === "local" && (
                <ProfileBar
                    profiles={allProfiles}
                    activeProfile={activeProfile}
                    isCustom={isCustom}
                    isBusy={requestState === "loading"}
                    onApply={applyProfile}
                    onCreateNew={() => void createNewProfile()}
                    onDuplicateActive={() => void duplicateActiveProfile()}
                    onDeleteActive={deleteActiveProfile}
                    onUpdateActiveDetails={updateActiveProfileDetails}
                />
            )}

            {activeView === "local" && unverifiedLocalPlugins.length > 0 && (
                <div className="plugin-global-warning" role="note">
                    <AlertTriangle size={17} aria-hidden="true" />
                    <p>
                        {enabledUnverifiedCount > 0
                            ? `${enabledUnverifiedCount} unverified local plugin${
                                  enabledUnverifiedCount === 1 ? " is" : "s are"
                              } enabled.`
                            : "Unverified local plugins are installed."}{" "}
                        Local plugins run as trusted browser code and can read chats, app
                        state, and connection secrets. Only enable plugins from authors
                        you trust.
                    </p>
                </div>
            )}

            <div className="marketplace-toolbar">
                <input
                    type="search"
                    className="marketplace-search"
                    name="plugin-search"
                    autoComplete="off"
                    value={searchTerm}
                    placeholder="Search extensions…"
                    onInput={(event) =>
                        setSearchTerm((event.currentTarget as HTMLInputElement).value)
                    }
                />
                <div className="marketplace-filter-pills">
                    {(
                        [
                            ["all", "All"],
                            [
                                "installed",
                                activeView === "store" ? "Installed" : "Enabled",
                            ],
                            [
                                "not-installed",
                                activeView === "store" ? "Available" : "Disabled",
                            ],
                        ] as const
                    ).map(([value, label]) => (
                        <button
                            key={value}
                            type="button"
                            className={
                                installedFilter === value ? "pill pill-active" : "pill"
                            }
                            onClick={() => setInstalledFilter(value)}
                        >
                            {label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="marketplace-category-tabs">
                <button
                    type="button"
                    className={
                        categoryFilter === "all"
                            ? "category-tab category-tab-active"
                            : "category-tab"
                    }
                    onClick={() => setCategoryFilter("all")}
                >
                    <Layers size={14} />
                    All
                    <span className="category-tab-count">
                        {activeView === "store" ? registryPlugins.length : plugins.length}
                    </span>
                </button>
                {PLUGIN_CATEGORIES.map((category) => {
                    const Icon = CATEGORY_ICONS[category];
                    const count =
                        activeView === "store"
                            ? (registryCategoryCounts.get(category) ?? 0)
                            : (categoryCounts.get(category) ?? 0);
                    if (count === 0) return null;
                    return (
                        <button
                            key={category}
                            type="button"
                            className={
                                categoryFilter === category
                                    ? "category-tab category-tab-active"
                                    : "category-tab"
                            }
                            onClick={() => setCategoryFilter(category)}
                        >
                            <Icon size={14} />
                            {PLUGIN_CATEGORY_LABELS[category]}
                            <span className="category-tab-count">{count}</span>
                        </button>
                    );
                })}
            </div>

            {activeView === "local" ? (
                <div className="plugins-workspace">
                    <div className="plugin-browser" aria-label="Installed plugins">
                        {groupedPlugins.map(([category, list]) => (
                            <div className="plugin-category-group" key={category}>
                                {categoryFilter === "all" && (
                                    <h3 className="plugin-category-heading">
                                        {(() => {
                                            const Icon = CATEGORY_ICONS[category];
                                            return <Icon size={15} aria-hidden="true" />;
                                        })()}
                                        {PLUGIN_CATEGORY_LABELS[category]}
                                        <span>{list.length}</span>
                                    </h3>
                                )}
                                {list.map((plugin) => (
                                    <PluginListItem
                                        key={plugin.id}
                                        plugin={plugin}
                                        selected={selectedLocalPlugin?.id === plugin.id}
                                        updateAvailable={pluginUpdatesById.has(plugin.id)}
                                        official={
                                            registryStatusForPlugin(
                                                plugin,
                                                registryStatusById,
                                            ) === "official"
                                        }
                                        onSelect={() => setOpenPluginId(plugin.id)}
                                    />
                                ))}
                            </div>
                        ))}

                        {filteredPlugins.length === 0 && plugins.length > 0 && (
                            <div className="empty-plugin-state">
                                <Search size={20} aria-hidden="true" />
                                <p>No extensions match these filters.</p>
                            </div>
                        )}

                        {plugins.length === 0 && (
                            <div className="empty-plugin-state">
                                <Boxes size={20} aria-hidden="true" />
                                <p>
                                    Place local plugins in userData/plugins to install
                                    them.
                                </p>
                            </div>
                        )}
                    </div>

                    <div className="plugin-detail-pane" aria-live="polite">
                        {selectedLocalPlugin ? (
                            <PluginCard
                                key={selectedLocalPlugin.id}
                                plugin={selectedLocalPlugin}
                                registryStatus={registryStatusForPlugin(
                                    selectedLocalPlugin,
                                    registryStatusById,
                                )}
                                loaded={loadedState(selectedLocalPlugin)}
                                showConfiguration
                                settingsPanels={settingsPanelsForPlugin(
                                    selectedLocalPlugin.id,
                                )}
                                pluginSnapshot={pluginSnapshot}
                                requestState={requestState}
                                availableVersion={pluginUpdatesById.get(
                                    selectedLocalPlugin.id,
                                )}
                                isUpdating={updatingPluginId === selectedLocalPlugin.id}
                                isUninstalling={
                                    uninstallingPluginId === selectedLocalPlugin.id
                                }
                                requirements={localRequirements}
                                onToggle={() => requestToggle(selectedLocalPlugin)}
                                onEnableWithProviders={(providerIds) =>
                                    void enablePluginWithProviders(
                                        selectedLocalPlugin,
                                        providerIds,
                                    )
                                }
                                grantedPermissions={
                                    grantedByPlugin[selectedLocalPlugin.id] ?? []
                                }
                                grantBusy={grantSavingPluginId === selectedLocalPlugin.id}
                                onToggleGrant={(permission, granted) =>
                                    void togglePluginGrant(
                                        selectedLocalPlugin,
                                        permission,
                                        granted,
                                    )
                                }
                                onUpdate={() => requestManagedUpdate(selectedLocalPlugin)}
                                onUninstall={() => requestUninstall(selectedLocalPlugin)}
                            />
                        ) : (
                            <div className="empty-plugin-state">
                                <Boxes size={20} aria-hidden="true" />
                                <p>Select a plugin to inspect its settings.</p>
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <>
                    <div className="plugins-workspace">
                        <div className="plugin-browser" aria-label="Extension Store">
                            {groupedRegistryPlugins.map(([category, list]) => (
                                <div className="plugin-category-group" key={category}>
                                    {categoryFilter === "all" && (
                                        <h3 className="plugin-category-heading">
                                            {(() => {
                                                const Icon = CATEGORY_ICONS[category];
                                                return (
                                                    <Icon size={15} aria-hidden="true" />
                                                );
                                            })()}
                                            {PLUGIN_CATEGORY_LABELS[category]}
                                            <span>{list.length}</span>
                                        </h3>
                                    )}
                                    {list.map((plugin) => (
                                        <StorePluginListItem
                                            key={plugin.id}
                                            plugin={plugin}
                                            installedPlugin={plugins.find(
                                                (installed) => installed.id === plugin.id,
                                            )}
                                            selected={
                                                selectedStorePlugin?.id === plugin.id
                                            }
                                            onSelect={() =>
                                                setOpenStorePluginId(plugin.id)
                                            }
                                        />
                                    ))}
                                </div>
                            ))}

                            {registryFailed && (
                                <div className="empty-plugin-state">
                                    <XCircle size={20} />
                                    <p>Extension registry is unavailable.</p>
                                </div>
                            )}

                            {!registryFailed && filteredRegistryPlugins.length === 0 && (
                                <div className="empty-plugin-state">
                                    <Search size={20} />
                                    <p>No extensions match these filters.</p>
                                </div>
                            )}
                        </div>

                        <div className="plugin-detail-pane" aria-live="polite">
                            {selectedStorePlugin ? (
                                <StorePluginCard
                                    key={selectedStorePlugin.id}
                                    plugin={selectedStorePlugin}
                                    installed={localPluginIds.has(selectedStorePlugin.id)}
                                    installedPlugin={installedStorePlugin}
                                    isBusy={
                                        requestState === "loading" &&
                                        installingPluginId === selectedStorePlugin.id
                                    }
                                    isUpdating={
                                        updatingPluginId === selectedStorePlugin.id
                                    }
                                    isUninstalling={
                                        uninstallingPluginId === selectedStorePlugin.id
                                    }
                                    isBlocked={requestState === "loading"}
                                    requirements={storeRequirements}
                                    resolution={storeResolution}
                                    onInstall={() =>
                                        installStorePlugin(selectedStorePlugin)
                                    }
                                    onUpdate={() =>
                                        updateStorePlugin(selectedStorePlugin)
                                    }
                                    onUninstall={() => {
                                        if (installedStorePlugin) {
                                            requestUninstall(installedStorePlugin);
                                        }
                                    }}
                                />
                            ) : (
                                <div className="empty-plugin-state">
                                    <ShieldCheck size={20} aria-hidden="true" />
                                    <p>
                                        Select an extension to review its permissions
                                        before installing.
                                    </p>
                                </div>
                            )}
                        </div>
                    </div>

                    {manualArtifactAllowed && (
                        <form
                            className="manual-plugin-install"
                            onSubmit={(event) => {
                                event.preventDefault();
                                void installManualPlugin();
                            }}
                        >
                            <div className="plugin-warning-panel" role="note">
                                <AlertTriangle size={16} aria-hidden="true" />
                                <div>
                                    <strong>Manual Artifact Install</strong>
                                    <p>
                                        Manual plugins are trusted local code. Install
                                        only ZIP artifacts from authors you trust.
                                    </p>
                                </div>
                            </div>
                            <label>
                                Artifact URL
                                <input
                                    type="url"
                                    name="manual-plugin-artifact-url"
                                    inputMode="url"
                                    autoComplete="off"
                                    value={manualArtifactUrl}
                                    placeholder="https://example.com/plugin-1.0.0.zip..."
                                    disabled={manualInstallBusy}
                                    onInput={(event) =>
                                        setManualArtifactUrl(
                                            (event.currentTarget as HTMLInputElement)
                                                .value,
                                        )
                                    }
                                />
                            </label>
                            <button
                                type="submit"
                                className="plugin-install-button"
                                disabled={manualInstallBusy || requestState === "loading"}
                            >
                                <Download size={15} aria-hidden="true" />
                                {manualInstallBusy ? "Installing..." : "Install Artifact"}
                            </button>
                        </form>
                    )}
                </>
            )}

            {statusMessage && (
                <p
                    className={`connection-status ${requestState}`}
                    role="status"
                    aria-live="polite"
                >
                    {statusMessage}
                </p>
            )}

            {updateConsent && (
                <ConfirmDialog
                    title={`Update ${updateConsent.plugin.name}?`}
                    icon={<ShieldAlert size={19} aria-hidden="true" />}
                    confirmLabel="Update"
                    onConfirm={() => {
                        const { plugin } = updateConsent;
                        setUpdateConsent(null);
                        return updateManagedPlugin(plugin);
                    }}
                    onClose={() => setUpdateConsent(null)}
                    body={
                        <>
                            <p>
                                This update asks for permissions the installed version did
                                not declare.
                            </p>
                            <PluginPermissionList
                                permissions={updateConsent.addedPermissions}
                                label="New permissions"
                            />
                        </>
                    }
                />
            )}

            {movedConsentEntry && (
                <PluginInstallConsentDialog
                    plugin={movedConsentEntry}
                    isBusy={installingPluginId === movedConsentEntry.id}
                    onConfirm={async () => {
                        const entry = movedConsentEntry;
                        setMovedConsentId(null);
                        await installStorePlugin(entry);
                    }}
                    onClose={() => setMovedConsentId(null)}
                />
            )}

            {uninstallTarget && (
                <ConfirmDialog
                    title={`Uninstall ${uninstallTarget.name}?`}
                    message={`${uninstallTarget.name} will stop loading immediately and its plugin files will be removed. Saved plugin data is kept unless you choose to delete it below.`}
                    confirmLabel={isUninstallingTarget ? "Uninstalling…" : "Uninstall"}
                    variant="danger"
                    isBusy={isUninstallingTarget}
                    confirmDisabled={isUninstallingTarget}
                    onConfirm={confirmUninstall}
                    onClose={() => {
                        if (!isUninstallingTarget) {
                            setUninstallTarget(null);
                        }
                    }}
                    body={
                        <>
                            {uninstallDependents.length > 0 && (
                                <div className="plugin-dependents" role="note">
                                    <p>
                                        {dependentsText(
                                            uninstallDependents.map(
                                                (plugin) => plugin.name,
                                            ),
                                        )}
                                    </p>
                                    <ul>
                                        {uninstallDependents.map((plugin) => (
                                            <li key={plugin.id}>{plugin.name}</li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                            <label className="checkbox-field">
                                <input
                                    type="checkbox"
                                    checked={deletePluginData}
                                    disabled={isUninstallingTarget}
                                    onChange={(event) =>
                                        setDeletePluginData(
                                            (event.currentTarget as HTMLInputElement)
                                                .checked,
                                        )
                                    }
                                />
                                <span>Also delete this plugin's saved data</span>
                            </label>
                        </>
                    }
                />
            )}

            {disableTarget && (
                <ConfirmDialog
                    title={`Disable ${disableTarget.plugin.name}?`}
                    icon={<AlertTriangle size={19} aria-hidden="true" />}
                    confirmLabel="Disable"
                    isBusy={requestState === "loading"}
                    confirmDisabled={requestState === "loading"}
                    onConfirm={async () => {
                        const target = disableTarget;
                        setDisableTarget(null);

                        if (target) {
                            await togglePlugin(target.plugin);
                        }
                    }}
                    onClose={() => setDisableTarget(null)}
                    body={
                        <div className="plugin-dependents" role="note">
                            <p>
                                {dependentsText(
                                    disableTarget.dependents.map((plugin) => plugin.name),
                                )}
                            </p>
                            <ul>
                                {disableTarget.dependents.map((plugin) => (
                                    <li key={plugin.id}>{plugin.name}</li>
                                ))}
                            </ul>
                        </div>
                    }
                />
            )}
        </section>
    );
}

function PluginListItem({
    plugin,
    selected,
    updateAvailable,
    official,
    onSelect,
}: {
    plugin: PluginManifest;
    selected: boolean;
    updateAvailable: boolean;
    official: boolean;
    onSelect: () => void;
}) {
    const category = plugin.category ?? "other";
    const enabled = plugin.enabled !== false;

    return (
        <button
            className={`plugin-list-item ${selected ? "active" : ""} ${
                updateAvailable ? "has-update" : ""
            }`.trim()}
            type="button"
            aria-pressed={selected}
            onClick={onSelect}
        >
            <PluginIcon
                id={plugin.id}
                name={plugin.name}
                iconUrl={plugin.iconUrl}
                category={category}
                size={32}
            />
            <span className="plugin-list-item-copy">
                <span className="plugin-list-item-title">
                    <strong>{plugin.name}</strong>
                    {official && <OfficialMark />}
                </span>
                <small>{PLUGIN_CATEGORY_LABELS[category]}</small>
            </span>
            {updateAvailable && (
                <span
                    className="plugin-list-update"
                    title="Update available"
                    role="img"
                    aria-label="Update available"
                />
            )}
            <span className={`plugin-list-status ${enabled ? "enabled" : ""}`}>
                {enabled ? "On" : "Off"}
            </span>
        </button>
    );
}

function OfficialMark() {
    return (
        <Star
            size={12}
            fill="currentColor"
            className="plugin-list-official"
            role="img"
            aria-label="Official plugin"
            title="Official plugin"
        />
    );
}

function StorePluginListItem({
    plugin,
    installedPlugin,
    selected,
    onSelect,
}: {
    plugin: PluginRegistryEntry;
    installedPlugin?: PluginManifest;
    selected: boolean;
    onSelect: () => void;
}) {
    const { canUpdate, installed, installedLocally, incompatible } = storeEntryState(
        plugin,
        installedPlugin,
    );
    const description = plugin.description?.trim();
    const status = canUpdate
        ? { label: "Update", tone: "update", title: `Update to ${plugin.version}` }
        : installedLocally
          ? {
                label: "Local",
                tone: "local",
                title: "Installed from a local folder",
            }
          : installed
            ? {
                  label: "Installed",
                  tone: "installed",
                  title: "Installed and up to date",
              }
            : incompatible
              ? {
                    label: "Unavailable",
                    tone: "blocked",
                    title: "Not compatible with this SmileyChat version",
                }
              : null;

    return (
        <button
            className={`plugin-list-item ${selected ? "active" : ""}`.trim()}
            type="button"
            aria-pressed={selected}
            onClick={onSelect}
        >
            <PluginIcon
                id={plugin.id}
                name={plugin.name}
                iconUrl={installedPlugin?.iconUrl ?? plugin.icon}
                category={plugin.category}
                size={32}
            />
            <span className="plugin-list-item-copy">
                <span className="plugin-list-item-title">
                    <strong>{plugin.name}</strong>
                    {plugin.status === "official" && <OfficialMark />}
                </span>
                <small title={description ? `${plugin.name}: ${description}` : undefined}>
                    {PLUGIN_CATEGORY_LABELS[plugin.category]}
                    {description ? ` · ${description}` : ""}
                </small>
            </span>
            {status && (
                <span
                    className={`plugin-list-status ${status.tone}`}
                    title={status.title}
                >
                    {status.label}
                </span>
            )}
        </button>
    );
}

function registryStatusForPlugin(
    plugin: { id: string; install?: { source: string }; source?: string },
    registryStatusById: Map<string, "official" | "verified">,
) {
    if (plugin.source === "core" || plugin.install?.source === "manual-artifact") {
        return undefined;
    }

    return registryStatusById.get(plugin.id);
}
