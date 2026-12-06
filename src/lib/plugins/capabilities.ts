/**
 * Plugin capabilities: named services one plugin provides and others require.
 *
 * A manifest can declare:
 *
 * - `provides`: capabilities the plugin registers at runtime through
 *   `api.services.provide`, for example `"embeddings@1"`.
 * - `requires`: capabilities it needs. A requirement is *hard* by default (the
 *   plugin cannot run without a provider) or *soft* with `optional: true` (the
 *   plugin runs either way and reacts to a provider appearing).
 *
 * This module is pure: it parses declarations and answers graph questions (is a
 * requirement met, what has to start first, what breaks when a plugin goes
 * away). The server (enable/disable/install gating), the client loader
 * (activation order) and the Options UI all call it, so they cannot disagree.
 *
 * Capability ids without a dot belong to SmileyChat (`WELL_KNOWN_CAPABILITIES`,
 * whose TypeScript contracts live in `service-types.ts`). Anything else must be
 * namespaced, such as `acme.sql`, so two plugins cannot collide on a name.
 * A capability's version is a whole-number major; a requirement is met only by
 * a provider of the same major.
 */

/** Capabilities defined by SmileyChat itself. Everything else needs a dot. */
export const WELL_KNOWN_CAPABILITIES = ["embeddings"] as const;

export type WellKnownCapability = (typeof WELL_KNOWN_CAPABILITIES)[number];

export type PluginCapabilityProvision = {
    id: string;
    version: number;
};

export type PluginCapabilityRequirement = {
    capability: string;
    version: number;
    /** `true` makes the requirement soft: the plugin runs without a provider. */
    optional: boolean;
};

export type PluginCapabilityDeclarations = {
    provides: PluginCapabilityProvision[];
    requires: PluginCapabilityRequirement[];
};

export type CapabilityDeclarationResult =
    | ({ ok: true } & PluginCapabilityDeclarations)
    | { ok: false; error: string };

const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)*$/;
const MAX_CAPABILITY_ID_LENGTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `embeddings@1` -> `{ id: "embeddings", version: 1 }`; no suffix means version 1. */
function parseReference(
    text: string,
): { id: string; version: number } | { error: string } {
    const [id, suffix, ...rest] = text.trim().split("@");

    if (rest.length > 0) {
        return { error: `"${text}" has more than one "@".` };
    }

    if (suffix === undefined) {
        return { id, version: 1 };
    }

    if (!/^[1-9][0-9]*$/.test(suffix)) {
        return {
            error: `"${text}" needs a whole-number version after "@", such as "${id}@1".`,
        };
    }

    return { id, version: Number(suffix) };
}

function checkCapabilityId(id: string): string | undefined {
    if (!id || id.length > MAX_CAPABILITY_ID_LENGTH || !CAPABILITY_ID_PATTERN.test(id)) {
        return `"${id}" is not a valid capability id. Use lowercase letters, digits, "-" and ".", for example "acme.sql".`;
    }

    if (
        !id.includes(".") &&
        !(WELL_KNOWN_CAPABILITIES as readonly string[]).includes(id)
    ) {
        return `"${id}" is not a SmileyChat capability. Third-party capabilities must be namespaced, for example "acme.${id}".`;
    }

    return undefined;
}

function checkVersion(value: unknown, field: string): string | undefined {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        return `${field} must be a whole number of 1 or higher.`;
    }

    return undefined;
}

/**
 * Validates the raw `provides` / `requires` of a manifest. A malformed value is
 * an error rather than a silent drop: a plugin that quietly lost a hard
 * requirement would run without something it needs.
 */
export function parseCapabilityDeclarations(raw: {
    provides?: unknown;
    requires?: unknown;
}): CapabilityDeclarationResult {
    const provides: PluginCapabilityProvision[] = [];
    const requires: PluginCapabilityRequirement[] = [];

    if (raw.provides !== undefined) {
        if (!Array.isArray(raw.provides)) {
            return { ok: false, error: '"provides" must be a list.' };
        }

        for (const entry of raw.provides) {
            let id: string;
            let version = 1;

            if (typeof entry === "string") {
                const parsed = parseReference(entry);

                if ("error" in parsed) {
                    return { ok: false, error: `"provides": ${parsed.error}` };
                }

                id = parsed.id;
                version = parsed.version;
            } else if (isRecord(entry) && typeof entry.id === "string") {
                id = entry.id.trim();

                if (entry.version !== undefined) {
                    const versionError = checkVersion(
                        entry.version,
                        `The version of provided capability "${id}"`,
                    );

                    if (versionError) {
                        return { ok: false, error: versionError };
                    }

                    version = entry.version as number;
                }
            } else {
                return {
                    ok: false,
                    error: '"provides" entries must be "id@1" or { "id", "version" }.',
                };
            }

            const idError = checkCapabilityId(id);

            if (idError) {
                return { ok: false, error: idError };
            }

            if (provides.some((item) => item.id === id)) {
                return { ok: false, error: `"provides" lists "${id}" twice.` };
            }

            provides.push({ id, version });
        }
    }

    if (raw.requires !== undefined) {
        if (!Array.isArray(raw.requires)) {
            return { ok: false, error: '"requires" must be a list.' };
        }

        for (const entry of raw.requires) {
            let capability: string;
            let version = 1;
            let optional = false;

            if (typeof entry === "string") {
                const parsed = parseReference(entry);

                if ("error" in parsed) {
                    return { ok: false, error: `"requires": ${parsed.error}` };
                }

                capability = parsed.id;
                version = parsed.version;
            } else if (isRecord(entry) && typeof entry.capability === "string") {
                capability = entry.capability.trim();

                if (entry.version !== undefined) {
                    const versionError = checkVersion(
                        entry.version,
                        `The version of required capability "${capability}"`,
                    );

                    if (versionError) {
                        return { ok: false, error: versionError };
                    }

                    version = entry.version as number;
                }

                if (entry.optional !== undefined) {
                    if (typeof entry.optional !== "boolean") {
                        return {
                            ok: false,
                            error: `"optional" on required capability "${capability}" must be true or false.`,
                        };
                    }

                    optional = entry.optional;
                }
            } else {
                return {
                    ok: false,
                    error: '"requires" entries must be "id@1" or { "capability", "version", "optional" }.',
                };
            }

            const idError = checkCapabilityId(capability);

            if (idError) {
                return { ok: false, error: idError };
            }

            if (requires.some((item) => item.capability === capability)) {
                return { ok: false, error: `"requires" lists "${capability}" twice.` };
            }

            if (provides.some((item) => item.id === capability)) {
                return {
                    ok: false,
                    error: `A plugin cannot both provide and require "${capability}".`,
                };
            }

            requires.push({ capability, version, optional });
        }
    }

    return { ok: true, provides, requires };
}

/** Message for a manifest whose declarations are malformed; `undefined` when fine. */
export function capabilityDeclarationError(
    plugin: { id: string; name?: string },
    raw: { provides?: unknown; requires?: unknown },
): string | undefined {
    const result = parseCapabilityDeclarations(raw);

    if (result.ok) {
        return undefined;
    }

    return `${plugin.name?.trim() || plugin.id} declares invalid capabilities: ${result.error}`;
}

/** The slice of a manifest the graph functions read. */
export type CapabilityNode = {
    id: string;
    name?: string;
    enabled?: boolean;
    compatibilityError?: string;
    provides?: PluginCapabilityProvision[];
    requires?: PluginCapabilityRequirement[];
};

export type RequirementState =
    /** An enabled, compatible plugin provides this capability and major. */
    | "satisfied"
    /** The right provider is installed but disabled or incompatible. */
    | "provider-disabled"
    /** Providers exist, but only for another major version. */
    | "version-mismatch"
    /** No installed plugin provides the capability. */
    | "no-provider";

export type RequirementStatus = {
    requirement: PluginCapabilityRequirement;
    state: RequirementState;
    /** Installed plugins relevant to the state (the matching or mismatching providers). */
    providers: Array<{ id: string; name?: string }>;
};

function isActive(node: CapabilityNode) {
    return node.enabled !== false && !node.compatibilityError;
}

function providesVersion(node: CapabilityNode, id: string, version: number) {
    return (node.provides ?? []).some(
        (provision) => provision.id === id && provision.version === version,
    );
}

function providesAnyVersion(node: CapabilityNode, id: string) {
    return (node.provides ?? []).some((provision) => provision.id === id);
}

/** Status of every requirement of `plugin` against the installed plugins. */
export function evaluateRequirements(
    plugin: CapabilityNode,
    plugins: readonly CapabilityNode[],
): RequirementStatus[] {
    return (plugin.requires ?? []).map((requirement) => {
        const others = plugins.filter((node) => node.id !== plugin.id);
        const matching = others.filter((node) =>
            providesVersion(node, requirement.capability, requirement.version),
        );
        const active = matching.filter(isActive);

        if (active.length > 0) {
            return {
                requirement,
                state: "satisfied",
                providers: active.map(({ id, name }) => ({ id, name })),
            };
        }

        if (matching.length > 0) {
            return {
                requirement,
                state: "provider-disabled",
                providers: matching.map(({ id, name }) => ({ id, name })),
            };
        }

        const otherVersions = others.filter((node) =>
            providesAnyVersion(node, requirement.capability),
        );

        if (otherVersions.length > 0) {
            return {
                requirement,
                state: "version-mismatch",
                providers: otherVersions.map(({ id, name }) => ({ id, name })),
            };
        }

        return { requirement, state: "no-provider", providers: [] };
    });
}

/** Hard requirements of `plugin` that no enabled provider currently meets. */
export function unmetHardRequirements(
    plugin: CapabilityNode,
    plugins: readonly CapabilityNode[],
): RequirementStatus[] {
    return evaluateRequirements(plugin, plugins).filter(
        (status) => !status.requirement.optional && status.state !== "satisfied",
    );
}

/** One line explaining an unmet requirement, for logs, errors and the UI. */
export function describeUnmetRequirement(status: RequirementStatus): string {
    const { capability, version } = status.requirement;
    const label = `${capability}@${version}`;
    const names = status.providers.map((provider) => provider.name || provider.id);

    switch (status.state) {
        case "provider-disabled":
            return `Needs ${label}. Enable ${names.join(" or ")}.`;
        case "version-mismatch":
            return `Needs ${label}, but ${names.join(" or ")} provides another version.`;
        case "no-provider":
            return `Needs ${label}. No installed plugin provides it.`;
        default:
            return `${label} is available.`;
    }
}

export type ActivationPlan = {
    /** Plugin ids to activate, one wave after another; a wave can load in parallel. */
    waves: string[][];
    /** Enabled plugins that must not activate, with the reason. */
    blocked: Record<string, string>;
};

/**
 * Orders activation so providers start before the plugins that need them, and
 * leaves out enabled plugins whose hard requirements cannot be met.
 *
 * Hard and soft requirements both order the start (a soft dependent is better
 * off seeing its provider already registered), but only hard ones can block. If
 * soft edges form a cycle they are dropped for the plugins stuck in it; a cycle
 * of hard requirements blocks every plugin in it.
 */
export function planActivation(plugins: readonly CapabilityNode[]): ActivationPlan {
    const blocked: Record<string, string> = {};
    // Blocked plugins are marked disabled so their dependents see them as gone,
    // while the requirement state still tells "installed but off" from "absent".
    let nodes: CapabilityNode[] = [...plugins];

    for (;;) {
        const current = nodes;
        let changed = false;

        nodes = current.map((plugin) => {
            if (!isActive(plugin)) {
                return plugin;
            }

            const unmet = unmetHardRequirements(plugin, current);

            if (unmet.length === 0) {
                return plugin;
            }

            blocked[plugin.id] = describeUnmetRequirement(unmet[0]);
            changed = true;
            return { ...plugin, enabled: false };
        });

        if (!changed) {
            break;
        }
    }

    const candidates = nodes.filter(isActive);

    const providersOf = (plugin: CapabilityNode, soft: boolean) => {
        const ids = new Set<string>();

        for (const requirement of plugin.requires ?? []) {
            if (requirement.optional && !soft) {
                continue;
            }

            for (const node of candidates) {
                if (
                    node.id !== plugin.id &&
                    providesVersion(node, requirement.capability, requirement.version)
                ) {
                    ids.add(node.id);
                }
            }
        }

        return ids;
    };

    const waves: string[][] = [];
    const placed = new Set<string>();
    let remaining = [...candidates];
    let useSoft = true;

    while (remaining.length > 0) {
        const wave = remaining.filter((plugin) =>
            [...providersOf(plugin, useSoft)].every((id) => placed.has(id)),
        );

        if (wave.length === 0) {
            if (useSoft) {
                // Soft edges may only order, never deadlock.
                useSoft = false;
                continue;
            }

            for (const plugin of remaining) {
                blocked[plugin.id] =
                    `Its required capabilities form a dependency cycle with ${remaining
                        .filter((item) => item.id !== plugin.id)
                        .map((item) => item.name || item.id)
                        .join(", ")}.`;
            }

            break;
        }

        waves.push(wave.map((plugin) => plugin.id));
        wave.forEach((plugin) => placed.add(plugin.id));
        remaining = remaining.filter((plugin) => !placed.has(plugin.id));
        useSoft = true;
    }

    return { waves, blocked };
}

/**
 * Plugins that stop being able to run when `pluginId` is disabled or removed:
 * enabled plugins left with an unmet hard requirement, then the plugins that
 * needed those, and so on. `pluginId` itself is not in the result.
 */
export function cascadeDisableSet(
    pluginId: string,
    plugins: readonly CapabilityNode[],
): string[] {
    const disabled = new Set<string>([pluginId]);
    const result: string[] = [];

    for (;;) {
        const simulated = plugins.map((node) =>
            disabled.has(node.id) ? { ...node, enabled: false } : node,
        );
        const affected = simulated.filter(
            (node) =>
                !disabled.has(node.id) &&
                isActive(node) &&
                unmetHardRequirements(node, simulated).length > 0,
        );

        if (affected.length === 0) {
            return result;
        }

        for (const node of affected) {
            disabled.add(node.id);
            result.push(node.id);
        }
    }
}

/** A registry entry as far as requirement resolution is concerned. */
export type RegistryCapabilityEntry = CapabilityNode & {
    status?: "official" | "verified";
};

export type RequirementResolution = {
    /** Registry plugins to install, in order: providers before dependents. */
    install: string[];
    /** Installed but disabled plugins that have to be enabled first. */
    enable: string[];
    /** Hard requirements nothing installed or listed can satisfy. */
    unresolved: PluginCapabilityRequirement[];
};

/**
 * What it takes to make the hard requirements of `plugin` (a registry entry or
 * a freshly unpacked manifest) hold: install missing providers from the
 * registry, enable installed ones. When several registry plugins provide a
 * capability the official one wins, then the lowest id, so the choice is stable.
 */
export function resolveRequirements(
    plugin: CapabilityNode,
    installed: readonly CapabilityNode[],
    registry: readonly RegistryCapabilityEntry[],
): RequirementResolution {
    const install: string[] = [];
    const enable: string[] = [];
    const unresolved: PluginCapabilityRequirement[] = [];
    const visiting = new Set<string>([plugin.id]);

    const rank = (entry: RegistryCapabilityEntry) =>
        entry.status === "official" ? 0 : 1;

    const resolve = (target: CapabilityNode) => {
        for (const status of unmetHardRequirements(target, installed)) {
            const { capability, version } = status.requirement;

            if (status.state === "provider-disabled") {
                const provider = status.providers[0];

                if (!enable.includes(provider.id)) {
                    enable.push(provider.id);
                }

                continue;
            }

            const alreadyChosen = install.some((id) =>
                registry.some(
                    (entry) =>
                        entry.id === id && providesVersion(entry, capability, version),
                ),
            );

            if (alreadyChosen) {
                continue;
            }

            const candidate = registry
                .filter(
                    (entry) =>
                        entry.id !== plugin.id &&
                        !entry.compatibilityError &&
                        providesVersion(entry, capability, version),
                )
                .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))[0];

            if (!candidate || visiting.has(candidate.id)) {
                unresolved.push(status.requirement);
                continue;
            }

            visiting.add(candidate.id);
            // The provider's own hard requirements come first in the order.
            resolve(candidate);
            install.push(candidate.id);
        }
    };

    resolve(plugin);

    return { install, enable, unresolved };
}
