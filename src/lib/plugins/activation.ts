import {
    loadPluginStorageSnapshot,
    savePluginEnabled,
    savePluginStorageSnapshot,
} from "../api/client";
import { createClientLogger } from "../logging/client-logger";
import { planActivation } from "./capabilities";
import {
    buildAppliedEnabledMap,
    type PluginConfigSnapshot,
    type PluginProfile,
} from "./profiles";
import { deactivatePlugin, recordLoadedPlugin, setPluginEnabledState } from "./registry";
import { loadCoreRuntimePlugin, loadRuntimePlugin } from "./runtime";
import type { PluginManifest } from "./types";

export type ProfileActivationResult = {
    appliedEnabled: Record<string, boolean>;
    enabledChanges: Array<{ plugin: PluginManifest; enabled: boolean }>;
    configChanges: string[];
};

export async function applyProfileToPlugins(
    profile: PluginProfile,
    plugins: PluginManifest[],
): Promise<ProfileActivationResult> {
    const appliedEnabled = buildAppliedEnabledMap(profile, plugins);
    const configsToApply: Record<string, PluginConfigSnapshot> =
        profile.pluginConfig ?? {};
    const enabledChanges: Array<{ plugin: PluginManifest; enabled: boolean }> = [];
    const configChanges = new Set<string>();

    for (const [pluginId, snapshot] of Object.entries(configsToApply)) {
        try {
            await savePluginStorageSnapshot(pluginId, snapshot);
            configChanges.add(pluginId);
        } catch (error) {
            createClientLogger(pluginId).warn(
                `Could not restore plugin storage for ${pluginId}`,
                error,
            );
        }
    }

    const isTargetEnabled = (plugin: PluginManifest) => appliedEnabled[plugin.id] ?? true;
    const pluginsById = new Map(plugins.map((plugin) => [plugin.id, plugin]));

    // A plugin must stop before the provider it needs goes away, so disabling
    // walks the current graph backwards.
    const currentPlan = planActivation(
        plugins.map((plugin) => ({ ...plugin, enabled: plugin.enabled !== false })),
    );
    const currentWave = new Map<string, number>();

    currentPlan.waves.forEach((wave, index) => {
        for (const pluginId of wave) {
            currentWave.set(pluginId, index);
        }
    });

    const disableTargets = plugins
        .filter((plugin) => plugin.enabled !== false && !isTargetEnabled(plugin))
        .sort(
            (left, right) =>
                (currentWave.get(right.id) ?? -1) - (currentWave.get(left.id) ?? -1),
        );

    for (const plugin of disableTargets) {
        await applyEnabledChange(plugin, false);
        enabledChanges.push({ plugin, enabled: false });
    }

    // The target state decides the start order: providers first, dependents
    // after them. A plugin whose provider the profile turns off is blocked
    // instead of being started without it.
    const targetPlan = planActivation(
        plugins.map((plugin) => ({ ...plugin, enabled: isTargetEnabled(plugin) })),
    );

    for (const [pluginId, reason] of Object.entries(targetPlan.blocked)) {
        const plugin = pluginsById.get(pluginId);

        if (!plugin) {
            continue;
        }

        // Keep the profile's "enabled" intent, but never start it: Options shows
        // the reason where it shows any other load error.
        if (plugin.enabled !== false) {
            deactivatePlugin(pluginId);
        } else {
            await savePluginEnabled(pluginId, true);
            setPluginEnabledState(pluginId, true);
            enabledChanges.push({ plugin, enabled: true });
        }

        recordLoadedPlugin({
            manifest: { ...plugin, enabled: true },
            status: "error",
            error: reason,
        });
    }

    const previouslyBlocked = new Set(Object.keys(currentPlan.blocked));

    for (const wave of targetPlan.waves) {
        for (const pluginId of wave) {
            const plugin = pluginsById.get(pluginId);

            if (!plugin) {
                continue;
            }

            if (plugin.enabled === false) {
                await applyEnabledChange(plugin, true);
                enabledChanges.push({ plugin, enabled: true });
                continue;
            }

            // Already on, but its stored settings changed, or it could not run
            // before and its provider now exists: restart it in place at its
            // dependency position.
            if (configChanges.has(plugin.id) || previouslyBlocked.has(plugin.id)) {
                await reactivatePlugin(plugin);
            }
        }
    }

    return { appliedEnabled, enabledChanges, configChanges: [...configChanges] };
}

export async function snapshotAllPluginConfigs(
    plugins: PluginManifest[],
): Promise<Record<string, PluginConfigSnapshot>> {
    const result: Record<string, PluginConfigSnapshot> = {};

    for (const plugin of plugins) {
        try {
            const response = await loadPluginStorageSnapshot(plugin.id);
            result[plugin.id] = response.storage;
        } catch (error) {
            createClientLogger(plugin.id).warn(
                `Could not snapshot plugin storage for ${plugin.id}`,
                error,
            );
        }
    }

    return result;
}

async function applyEnabledChange(plugin: PluginManifest, enabled: boolean) {
    const response = await savePluginEnabled(plugin.id, enabled);
    setPluginEnabledState(plugin.id, enabled);

    if (plugin.source === "core") {
        if (enabled) {
            await loadCoreRuntimePlugin(plugin.id);
        } else {
            deactivatePlugin(plugin.id);
        }
        return;
    }

    if (enabled) {
        const nextPlugin =
            response.plugins?.find((item) => item.id === plugin.id) ?? response.plugin;

        if (nextPlugin) {
            await loadRuntimePlugin(nextPlugin);
        }
    } else {
        deactivatePlugin(plugin.id);
    }
}

async function reactivatePlugin(plugin: PluginManifest) {
    deactivatePlugin(plugin.id);
    if (plugin.source === "core") {
        await loadCoreRuntimePlugin(plugin.id);
    } else {
        await loadRuntimePlugin(plugin);
    }
}
