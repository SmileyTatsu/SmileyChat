import type { UnmetPluginRequirement } from "#frontend/lib/api/client";
import {
    evaluateRequirements,
    resolveRequirements,
    type CapabilityNode,
    type PluginCapabilityProvision,
    type RegistryCapabilityEntry,
    type RequirementResolution,
    type RequirementStatus,
} from "#frontend/lib/plugins/capabilities";

/**
 * Wording for capability requirements in Options > Plugins.
 *
 * Everything here is pure: the local card, the Store card and the hook's status
 * messages read the same helpers, so "needs embeddings" cannot read one way on
 * the card and another in the toast. State itself always comes from
 * `evaluateRequirements` / `resolveRequirements` in lib/plugins/capabilities.
 */

/** Capabilities SmileyChat names itself; anything else is shown by its id. */
const CAPABILITY_LABELS: Record<string, string> = {
    embeddings: "Embeddings",
};

export function capabilityName(capability: string) {
    return CAPABILITY_LABELS[capability] ?? capability;
}

/** `embeddings@1` reads as `Embeddings @1`. */
export function capabilityReference(capability: string, version: number) {
    return `${capabilityName(capability)} @${version}`;
}

export function providerNames(providers: readonly { id: string; name?: string }[]) {
    return providers.map((provider) => provider.name?.trim() || provider.id);
}

/** `A`, `A and B`, `A, B and C`. */
export function pluginNamesText(names: readonly string[]) {
    if (names.length === 0) {
        return "";
    }

    if (names.length === 1) {
        return names[0];
    }

    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Display name for a plugin id, from what the panel already loaded: the
 * installed manifest first (it is what the user sees on their card), then the
 * registry entry, then the raw id.
 */
export function requirementNameResolver(
    installed: readonly { id: string; name?: string }[],
    registry: readonly { id: string; name?: string }[] = [],
): (pluginId: string) => string {
    return (pluginId) =>
        installed.find((plugin) => plugin.id === pluginId)?.name?.trim() ||
        registry.find((plugin) => plugin.id === pluginId)?.name?.trim() ||
        pluginId;
}

export type ProvidesLine = { key: string; text: string };

/** One chip per capability a plugin registers. */
export function providesLines(
    provides: readonly PluginCapabilityProvision[] | undefined,
): ProvidesLine[] {
    return (provides ?? []).map((provision) => ({
        key: `provides-${provision.id}`,
        text: capabilityReference(provision.id, provision.version),
    }));
}

export type RequirementLineTone = "satisfied" | "optional" | "warning";

export type RequirementLine = {
    key: string;
    /** `Embeddings @1` */
    capability: string;
    /** What the state means for this plugin, with provider names. */
    detail: string;
    tone: RequirementLineTone;
};

/** Why a hard requirement is not met, in the words the card and the toast use. */
export function describeRequirement(status: RequirementStatus): string {
    const { capability, version } = status.requirement;
    const label = capabilityReference(capability, version);
    const names = providerNames(status.providers);

    switch (status.state) {
        case "provider-disabled":
            return `Needs ${label}. Enable ${pluginNamesText(names)}.`;
        case "version-mismatch":
            return `Needs ${label}, but ${pluginNamesText(names)} provides another version.`;
        case "no-provider":
            return `Needs ${label}. No installed plugin provides it.`;
        default:
            return `${label} is available.`;
    }
}

function requirementDetail(status: RequirementStatus): string {
    const { capability, version, optional } = status.requirement;
    const label = capabilityReference(capability, version);
    const names = pluginNamesText(providerNames(status.providers));

    if (status.state === "satisfied") {
        return `Provided by ${names}`;
    }

    if (optional) {
        switch (status.state) {
            case "provider-disabled":
                return `Optional, ${names} is disabled`;
            case "version-mismatch":
                return `Optional, ${names} provides another version`;
            default:
                return "Optional, no provider is installed";
        }
    }

    return describeRequirement(status);
}

/** One row per requirement, in declaration order. */
export function requirementLines(
    statuses: readonly RequirementStatus[],
): RequirementLine[] {
    return statuses.map((status) => ({
        key: `requires-${status.requirement.capability}`,
        capability: capabilityReference(
            status.requirement.capability,
            status.requirement.version,
        ),
        detail: requirementDetail(status),
        tone:
            status.state === "satisfied"
                ? "satisfied"
                : status.requirement.optional
                  ? "optional"
                  : "warning",
    }));
}

export type PluginRequirementsSummary = {
    provides: ProvidesLine[];
    requires: RequirementLine[];
    /** Hard requirements no enabled provider meets. */
    unmet: RequirementStatus[];
    /** One line next to the enable control; undefined when enabling works. */
    blockedReason?: string;
    /** Set when enabling the providers is all that stands in the way. */
    enableProviders?: { ids: string[]; label: string };
    /** "Install X from the Store" when the registry can supply a provider. */
    installHint?: string;
};

/**
 * Everything the local plugin card needs to show and gate one plugin's
 * capabilities. `installed` is every installed manifest, enabled or not: the
 * states distinguish "installed but off" from "absent".
 */
export function summarizePluginRequirements(
    plugin: CapabilityNode,
    installed: readonly CapabilityNode[],
    registry: readonly RegistryCapabilityEntry[] = [],
    resolveName: (pluginId: string) => string = requirementNameResolver(
        installed,
        registry,
    ),
): PluginRequirementsSummary {
    const statuses = evaluateRequirements(plugin, installed);
    const unmet = statuses.filter(
        (status) => !status.requirement.optional && status.state !== "satisfied",
    );
    const reasons = unmet.map(describeRequirement);

    let enableProviders: PluginRequirementsSummary["enableProviders"];

    // Turning providers on is a single action only when every blocker is an
    // installed, compatible provider that is merely disabled: that is always
    // safe, while installing, upgrading or repairing a broken provider is a
    // different decision.
    if (
        unmet.length > 0 &&
        unmet.every((status) => status.state === "provider-disabled")
    ) {
        const ids = [
            ...new Set(
                unmet
                    .map((status) => status.providers[0]?.id)
                    .filter((id): id is string => Boolean(id)),
            ),
        ];
        const canEnableAll = ids.every((id) => {
            const provider = installed.find((node) => node.id === id);
            return Boolean(provider && !provider.compatibilityError);
        });

        if (ids.length > 0 && canEnableAll) {
            enableProviders = {
                ids,
                label: `Enable ${pluginNamesText(ids.map(resolveName))} too`,
            };
        }
    }

    let installHint: string | undefined;

    if (registry.length > 0) {
        const resolution = resolveRequirements(plugin, installed, registry);

        if (resolution.install.length > 0 && resolution.unresolved.length === 0) {
            installHint = `Install ${pluginNamesText(
                resolution.install.map(resolveName),
            )} from the Store to enable this plugin.`;
        }
    }

    return {
        provides: providesLines(plugin.provides),
        requires: requirementLines(statuses),
        unmet,
        blockedReason:
            reasons.length === 0
                ? undefined
                : reasons.length === 1
                  ? reasons[0]
                  : `${reasons[0]} (+${reasons.length - 1} more)`,
        enableProviders,
        installHint,
    };
}

export type StoreRequirementPlan = {
    /** Primary button wording. */
    label: string;
    /** Send `withRequirements: true` with this install or update. */
    withRequirements: boolean;
    /** Line under the description when providers come along. */
    detail?: string;
    /** Set when nothing available provides a hard requirement. */
    blockedReason?: string;
};

/**
 * How the Store's primary action reads for one registry entry: installing its
 * providers in the same request, enabling installed ones, or refusing because
 * no available plugin provides a hard requirement.
 */
export function storeRequirementPlan(
    action: "install" | "update",
    resolution: RequirementResolution | undefined,
    resolveName: (pluginId: string) => string = (pluginId) => pluginId,
): StoreRequirementPlan {
    const verb = action === "install" ? "Install" : "Update";
    const { install, enable, unresolved } = resolution ?? {
        install: [],
        enable: [],
        unresolved: [],
    };

    if (unresolved.length > 0) {
        const missing = unresolved[0];

        return {
            label: verb,
            withRequirements: false,
            blockedReason: `Needs ${capabilityReference(
                missing.capability,
                missing.version,
            )}, which no available plugin provides.`,
        };
    }

    const installNames = install.map(resolveName);
    const enableNames = enable.map(resolveName);

    if (installNames.length === 0 && enableNames.length === 0) {
        return { label: verb, withRequirements: false };
    }

    const parts: string[] = [];

    if (installNames.length > 0) {
        parts.push(`installs ${pluginNamesText(installNames)}`);
    }

    if (enableNames.length > 0) {
        parts.push(`enables ${pluginNamesText(enableNames)}`);
    }

    return {
        label:
            installNames.length > 0
                ? `${verb} with ${pluginNamesText(installNames)}`
                : verb,
        withRequirements: true,
        detail: `This also ${parts.join(" and ")}.`,
    };
}

/** Whether an install or update has to carry `withRequirements`. */
export function requirementsNeeded(resolution: RequirementResolution) {
    return (
        resolution.unresolved.length === 0 &&
        (resolution.install.length > 0 || resolution.enable.length > 0)
    );
}

/** Sentence for the confirm dialog that warns about cascaded disables. */
export function dependentsText(names: readonly string[]) {
    if (names.length === 0) {
        return "";
    }

    return names.length === 1
        ? `${pluginNamesText(names)} will also be disabled, because it needs a capability this plugin provides.`
        : `${pluginNamesText(names)} will also be disabled, because they need a capability this plugin provides.`;
}

/** Short note for the status line after the server cascaded a disable. */
export function cascadeDisabledNote(names: readonly string[]) {
    if (names.length === 0) {
        return "";
    }

    return ` ${pluginNamesText(names)} ${
        names.length === 1 ? "was" : "were"
    } disabled too.`;
}

/** The sentences behind a 409 `requirements-unmet`, for the status line. */
export function unmetRequirementMessage(requirements: readonly UnmetPluginRequirement[]) {
    return requirements
        .map((requirement) =>
            describeRequirement({
                requirement: {
                    capability: requirement.capability,
                    version: requirement.version,
                    optional: false,
                },
                state: requirement.state,
                providers: requirement.providers,
            }),
        )
        .join(" ");
}
