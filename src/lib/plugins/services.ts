/**
 * Runtime registry behind `api.services`.
 *
 * Providers register an implementation per capability; consumers hold handles
 * that always resolve to the best provider at the moment of the call. Which
 * provider is active when several exist: a `ready` one beats `starting`, which
 * beats `unavailable`; ties go to the lowest plugin id so the choice is stable.
 *
 * Both sides must have declared the capability in their manifest. That keeps
 * the Store and Options honest about what a plugin does (they show `provides` /
 * `requires`), and it is a declaration check, not a security boundary: plugins
 * share one page and are trusted code.
 */

import { createClientLogger } from "../logging/client-logger";
import type {
    PluginServicesApi,
    ServiceHandle,
    ServiceHandleStatus,
    ServiceProvision,
    ServiceStatus,
    ServiceUnavailableError,
} from "./service-types";
import type { PluginManifest } from "./types";

type Provision = {
    pluginId: string;
    capability: string;
    version: number;
    implementation: unknown;
    status: ServiceStatus;
};

type Subscription = {
    pluginId: string;
    capability: string;
    version: number;
    listener: (status: ServiceHandleStatus) => void;
    /** What the listener last saw, so unchanged state does not re-notify. */
    lastSignature: string;
};

const provisions: Provision[] = [];
const subscriptions = new Set<Subscription>();

const STATE_RANK: Record<ServiceStatus["state"], number> = {
    ready: 0,
    starting: 1,
    unavailable: 2,
};

function activeProvision(capability: string, version: number) {
    return provisions
        .filter((item) => item.capability === capability && item.version === version)
        .sort(
            (a, b) =>
                STATE_RANK[a.status.state] - STATE_RANK[b.status.state] ||
                a.pluginId.localeCompare(b.pluginId),
        )[0];
}

function statusOf(capability: string, version: number): ServiceHandleStatus {
    const active = activeProvision(capability, version);

    if (!active) {
        return { state: "missing" };
    }

    return {
        state: active.status.state,
        ...(active.status.message ? { message: active.status.message } : {}),
        providerId: active.pluginId,
    };
}

function signatureOf(status: ServiceHandleStatus, changeCounter: number) {
    return `${status.providerId ?? ""}|${status.state}|${status.message ?? ""}|${changeCounter}`;
}

/** Bumped by `notifyChanged` so listeners hear about changes a status cannot express. */
const changeCounters = new Map<string, number>();

function counterKey(capability: string, version: number) {
    return `${capability}@${version}`;
}

function notify(capability: string, version: number) {
    for (const subscription of [...subscriptions]) {
        if (subscription.capability !== capability || subscription.version !== version) {
            continue;
        }

        const status = statusOf(capability, version);
        const signature = signatureOf(
            status,
            changeCounters.get(counterKey(capability, version)) ?? 0,
        );

        if (signature === subscription.lastSignature) {
            continue;
        }

        subscription.lastSignature = signature;

        try {
            subscription.listener(status);
        } catch (error) {
            createClientLogger(subscription.pluginId).warn(
                `Service listener for ${capability} failed`,
                error,
            );
        }
    }
}

function removeProvision(provision: Provision) {
    const index = provisions.indexOf(provision);

    if (index === -1) {
        return;
    }

    provisions.splice(index, 1);
    notify(provision.capability, provision.version);
}

/** Drops everything a plugin registered or subscribed to. Called when it is deactivated. */
export function releasePluginServices(pluginId: string) {
    for (const subscription of [...subscriptions]) {
        if (subscription.pluginId === pluginId) {
            subscriptions.delete(subscription);
        }
    }

    for (const provision of provisions.filter((item) => item.pluginId === pluginId)) {
        removeProvision(provision);
    }
}

/** Test helper: forgets every provision and subscription. */
export function resetServicesForTests() {
    provisions.length = 0;
    subscriptions.clear();
    changeCounters.clear();
}

/** Current status of a capability at a version, for the UI and diagnostics. */
export function getServiceStatus(capability: string, version = 1): ServiceHandleStatus {
    return statusOf(capability, version);
}

function unavailableError(capability: string): ServiceUnavailableError {
    const error = new Error(
        `No plugin has registered the "${capability}" service. Enable a plugin that provides it.`,
    ) as ServiceUnavailableError;
    error.name = "ServiceUnavailableError";
    error.capability = capability;
    return error;
}

function validStatus(status: ServiceStatus | undefined): ServiceStatus {
    if (
        status &&
        (status.state === "ready" ||
            status.state === "starting" ||
            status.state === "unavailable")
    ) {
        return {
            state: status.state,
            ...(typeof status.message === "string" && status.message
                ? { message: status.message }
                : {}),
        };
    }

    return { state: "ready" };
}

export function createServicesApi(manifest: PluginManifest): PluginServicesApi {
    return {
        provide(
            capability: string,
            implementation: unknown,
            options: { version?: number; status?: ServiceStatus } = {},
        ): ServiceProvision {
            const declared = manifest.provides?.find((item) => item.id === capability);

            if (!declared) {
                throw new Error(
                    `${manifest.name} must list "${capability}" in "provides" in plugin.json before registering it.`,
                );
            }

            const version = options.version ?? declared.version;

            if (version !== declared.version) {
                throw new Error(
                    `${manifest.name} declares ${capability}@${declared.version} but registered version ${version}.`,
                );
            }

            if (implementation === null || implementation === undefined) {
                throw new Error(
                    `${manifest.name} registered an empty "${capability}" service.`,
                );
            }

            // One implementation per plugin and capability: a re-register replaces it.
            for (const previous of provisions.filter(
                (item) => item.pluginId === manifest.id && item.capability === capability,
            )) {
                provisions.splice(provisions.indexOf(previous), 1);
            }

            const provision: Provision = {
                pluginId: manifest.id,
                capability,
                version,
                implementation,
                status: validStatus(options.status),
            };

            provisions.push(provision);
            notify(capability, version);

            return {
                setStatus(status) {
                    provision.status = validStatus(status);
                    notify(capability, version);
                },
                notifyChanged() {
                    const key = counterKey(capability, version);
                    changeCounters.set(key, (changeCounters.get(key) ?? 0) + 1);
                    notify(capability, version);
                },
                dispose() {
                    removeProvision(provision);
                },
            };
        },

        use<T>(capability: string): ServiceHandle<T> {
            const requirement = manifest.requires?.find(
                (item) => item.capability === capability,
            );

            if (!requirement) {
                throw new Error(
                    `${manifest.name} must list "${capability}" in "requires" in plugin.json before using it.`,
                );
            }

            const version = requirement.version;

            return {
                capability,
                status: () => statusOf(capability, version),
                get: () =>
                    activeProvision(capability, version)?.implementation as T | undefined,
                require() {
                    const active = activeProvision(capability, version);

                    if (!active) {
                        throw unavailableError(capability);
                    }

                    return active.implementation as T;
                },
                onChange(listener) {
                    const subscription: Subscription = {
                        pluginId: manifest.id,
                        capability,
                        version,
                        listener,
                        lastSignature: signatureOf(
                            statusOf(capability, version),
                            changeCounters.get(counterKey(capability, version)) ?? 0,
                        ),
                    };

                    subscriptions.add(subscription);

                    return () => {
                        subscriptions.delete(subscription);
                    };
                },
            };
        },
    } as PluginServicesApi;
}
