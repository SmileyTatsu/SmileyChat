import { h } from "preact";

import {
    corePlugins,
    getCorePlugin,
    mergeCoreAndUserPluginManifests,
} from "#frontend/core-extensions";

import { localApiFetch } from "../api/client";
import { APP_VERSION } from "../app-version";
import {
    describeUnmetRequirement,
    planActivation,
    unmetHardRequirements,
    type ActivationPlan,
} from "./capabilities";
import { pluginCompatibilityError } from "./compatibility";
import { getPluginGrantedPermissions, loadPluginPermissionGrants } from "./grants";
// Side-effect import: publishes the app's Preact instance for plugin modules
// built with `--external preact` before any plugin is imported.
import "./preact-sdk";
import {
    createPluginApi,
    deactivatePlugin,
    getKnownPluginManifests,
    getLoadedPlugins,
    initializePluginEnabledStates,
    recordLoadedPlugin,
    recordPluginDisposer,
} from "./registry";
import { requireDeclaredPluginPermission } from "./permissions";
import type {
    PluginManifest,
    PluginNetworkApi,
    PluginNetworkFetchInit,
    PluginStorageApi,
    SmileyPluginModule,
} from "./types";

export async function loadRuntimePlugins(manifests: PluginManifest[]) {
    const startedAt = performance.now();
    // Grants are read synchronously by createPluginApi, so the cache has to be
    // warm before the first activation. Failure here is treated as "no grants".
    await loadPluginPermissionGrants();
    const runtimeManifests = mergeCoreAndUserPluginManifests(manifests);
    initializePluginEnabledStates(runtimeManifests);

    const manifestsById = new Map(
        runtimeManifests.map((manifest) => [manifest.id, manifest]),
    );
    const activators = new Map<string, () => Promise<void>>();

    for (const plugin of corePlugins) {
        const manifest = manifestsById.get(plugin.manifest.id) ?? plugin.manifest;

        if (manifest.enabled === false) {
            continue;
        }

        activators.set(plugin.manifest.id, () =>
            loadBundledRuntimePlugin(manifest, plugin.module),
        );
    }

    for (const manifest of manifests) {
        if (
            manifest.enabled === false ||
            !manifest.entryUrl ||
            runtimeManifests.some(
                (runtimeManifest) =>
                    runtimeManifest.source === "core" &&
                    runtimeManifest.id === manifest.id,
            )
        ) {
            continue;
        }

        activators.set(manifest.id, () => loadRuntimePlugin(manifest));
    }

    // Waves keep providers ahead of the plugins that need them. Plugins without
    // capability declarations all land in the first wave, so startup stays one
    // parallel batch for the common case.
    const plan = planActivation(
        runtimeManifests.map((manifest) => ({
            ...manifest,
            enabled: manifest.enabled !== false,
        })),
    );

    // The plan leaves out incompatible plugins. They still go through their own
    // loader so it can record why they cannot run, exactly as before.
    const planned = new Set([...plan.waves.flat(), ...Object.keys(plan.blocked)]);
    const unplanned = [...activators.keys()].filter((id) => !planned.has(id));
    const runnablePlan: ActivationPlan = {
        ...plan,
        waves: [[...(plan.waves[0] ?? []), ...unplanned], ...plan.waves.slice(1)],
    };

    await activatePluginPlan(
        runnablePlan,
        manifestsById,
        (manifest) => activators.get(manifest.id)?.() ?? Promise.resolve(),
    );

    const attempted = new Set(runnablePlan.waves.flat());
    const activated = getLoadedPlugins().filter(
        (plugin) => attempted.has(plugin.manifest.id) && plugin.status === "loaded",
    );
    void localApiFetch("/api/plugins/runtime/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            level: "info",
            message: `Activated ${activated.length} plugins`,
            detail: {
                durationMs: Math.round(performance.now() - startedAt),
                blocked: Object.keys(plan.blocked),
                plugins: activated.map((plugin) => plugin.manifest.id),
            },
        }),
    }).catch(() => undefined);
}

/**
 * Activates a plan wave by wave: every plugin of a wave starts together and the
 * next wave waits until the current one settled. An enabled plugin the plan
 * blocked is recorded as a load error instead of being activated, and a plugin
 * that throws on activation cannot take its wave-mates or later waves down.
 */
export async function activatePluginPlan(
    plan: ActivationPlan,
    manifests: ReadonlyMap<string, PluginManifest>,
    activate: (manifest: PluginManifest) => Promise<void>,
) {
    for (const [pluginId, reason] of Object.entries(plan.blocked)) {
        const manifest = manifests.get(pluginId);

        if (manifest && manifest.enabled !== false) {
            recordLoadedPlugin({ manifest, status: "error", error: reason });
        }
    }

    for (const wave of plan.waves) {
        await Promise.all(
            wave.map(async (pluginId) => {
                const manifest = manifests.get(pluginId);

                if (!manifest) {
                    return;
                }

                try {
                    await activate(manifest);
                } catch (error) {
                    // The loaders record their own failures; an unexpected throw
                    // still has to leave the rest of the run intact.
                    recordLoadedPlugin({
                        manifest,
                        status: "error",
                        error:
                            error instanceof Error
                                ? error.message
                                : "Could not load plugin.",
                    });
                }
            }),
        );
    }
}

async function loadBundledRuntimePlugin(
    manifest: PluginManifest,
    module: SmileyPluginModule,
) {
    try {
        deactivatePlugin(manifest.id);

        const dispose = await module.activate(
            createPluginApi(
                manifest,
                createPluginStorage(manifest.id),
                h,
                createPluginNetwork(manifest.id),
                { coreConnectionSecrets: true },
            ),
        );

        recordPluginDisposer(
            manifest.id,
            typeof dispose === "function" ? dispose : undefined,
        );
        recordLoadedPlugin({ manifest, status: "loaded" });
    } catch (error) {
        deactivatePlugin(manifest.id);
        recordLoadedPlugin({
            manifest,
            status: "error",
            error:
                error instanceof Error ? error.message : "Could not load core extension.",
        });
    }
}

export async function loadCoreRuntimePlugin(pluginId: string) {
    const plugin = getCorePlugin(pluginId);

    if (!plugin) {
        throw new Error(`Core extension ${pluginId} was not found.`);
    }

    await loadBundledRuntimePlugin(plugin.manifest, plugin.module);
}

export async function loadRuntimePlugin(manifest: PluginManifest) {
    try {
        // Enabling a plugin from Options (or a profile) must not start it when
        // the capability it needs has no enabled provider: it would come up
        // half-working instead of saying what it is missing.
        const unmet = unmetHardRequirements(manifest, getKnownPluginManifests());

        if (unmet.length > 0) {
            deactivatePlugin(manifest.id);
            recordLoadedPlugin({
                manifest,
                status: "error",
                error: unmet.map(describeUnmetRequirement).join(" "),
            });
            return;
        }

        // Reloading one plugin (enable, grant toggle) must see the same grants
        // as the initial activation.
        await loadPluginPermissionGrants();
        if (!manifest.entryUrl) {
            throw new Error(`${manifest.name} does not define a plugin entry URL.`);
        }

        // Local folders are not gated by the installer, so the loader repeats the
        // compatibility decision instead of activating against an unknown API.
        const compatibilityError = pluginCompatibilityError(manifest, APP_VERSION);

        if (compatibilityError) {
            throw new Error(compatibilityError);
        }

        assertLocalPluginAssetUrl(manifest.entryUrl, "entry URL");
        deactivatePlugin(manifest.id);

        if (manifest.styleUrls?.length) {
            requireDeclaredPluginPermission(manifest, "ui:styles");
        }

        for (const styleUrl of manifest.styleUrls ?? []) {
            assertLocalPluginAssetUrl(styleUrl, "stylesheet URL");
            attachPluginStylesheet(manifest.id, styleUrl);
        }

        const module = (await import(
            /* @vite-ignore */ manifest.entryUrl
        )) as Partial<SmileyPluginModule>;

        if (typeof module.activate !== "function") {
            throw new Error(`${manifest.name} does not export activate(api).`);
        }

        const dispose = await module.activate(
            createPluginApi(
                manifest,
                createPluginStorage(manifest.id),
                h,
                createPluginNetwork(manifest.id),
                { grantedPermissions: getPluginGrantedPermissions(manifest.id) },
            ),
        );

        recordPluginDisposer(
            manifest.id,
            typeof dispose === "function" ? dispose : undefined,
        );
        recordLoadedPlugin({ manifest, status: "loaded" });
    } catch (error) {
        deactivatePlugin(manifest.id);
        recordLoadedPlugin({
            manifest,
            status: "error",
            error: error instanceof Error ? error.message : "Could not load plugin.",
        });
    }
}

function attachPluginStylesheet(pluginId: string, href: string) {
    if (document.querySelector(pluginStylesheetSelector(pluginId, href))) {
        return;
    }

    const link = document.createElement("link");
    link.dataset.pluginId = pluginId;
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
}

export function createPluginStorage(pluginId: string): PluginStorageApi {
    return {
        async getJson(key, fallback) {
            const response = await localApiFetch(pluginStorageUrl(pluginId, key));

            if (response.status === 404) {
                return fallback;
            }

            if (!response.ok) {
                throw new Error(`Load plugin storage failed: ${response.status}`);
            }

            return (await response.json()) as typeof fallback;
        },
        async setJson(key, value) {
            const response = await localApiFetch(pluginStorageUrl(pluginId, key), {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(value),
            });

            if (!response.ok) {
                throw new Error(`Save plugin storage failed: ${response.status}`);
            }
        },
        async remove(key) {
            const response = await localApiFetch(pluginStorageUrl(pluginId, key), {
                method: "DELETE",
            });

            if (!response.ok && response.status !== 404) {
                throw new Error(`Remove plugin storage failed: ${response.status}`);
            }
        },
    };
}

function createPluginNetwork(pluginId: string): PluginNetworkApi {
    return {
        async fetch(url, init = {}) {
            const response = await localApiFetch("/api/plugins/fetch", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    pluginId,
                    url,
                    ...serializeNetworkFetchInit(init),
                }),
            });

            return response;
        },
    };
}

function serializeNetworkFetchInit(init: PluginNetworkFetchInit) {
    return {
        body: init.body,
        headers: init.headers ? Object.fromEntries(new Headers(init.headers)) : undefined,
        maxResponseBytes: init.maxResponseBytes,
        method: init.method,
    };
}

function pluginStorageUrl(pluginId: string, key: string) {
    return `/api/plugins/${encodeURIComponent(pluginId)}/storage/${encodeURIComponent(key)}`;
}

export function isLocalPluginAssetUrl(
    value: string,
    baseHref = globalThis.location?.href,
) {
    try {
        const base = baseHref ?? "http://smileychat.local/";
        const url = new URL(value, base);
        const baseUrl = new URL(base);

        return url.origin === baseUrl.origin && url.pathname.startsWith("/plugins/");
    } catch {
        return false;
    }
}

export function assertLocalPluginAssetUrl(value: string, label: string) {
    if (isLocalPluginAssetUrl(value)) {
        return;
    }

    throw new Error(`Plugin ${label} must be a local /plugins/... URL.`);
}

export function pluginStylesheetSelector(pluginId: string, href: string) {
    return `link[data-plugin-id="${CSS.escape(pluginId)}"][href="${CSS.escape(href)}"]`;
}
