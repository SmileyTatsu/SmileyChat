import { describe, expect, test } from "bun:test";

import {
    ApiError,
    missingPluginRequirements,
    unmetPluginRequirements,
} from "#frontend/lib/api/client";
import type {
    CapabilityNode,
    RegistryCapabilityEntry,
    RequirementStatus,
} from "#frontend/lib/plugins/capabilities";

import {
    capabilityName,
    capabilityReference,
    cascadeDisabledNote,
    dependentsText,
    describeRequirement,
    pluginNamesText,
    providesLines,
    requirementLines,
    storeRequirementPlan,
    summarizePluginRequirements,
    unmetRequirementMessage,
} from "./plugin-requirements";

function status(
    requires: { capability: string; version?: number; optional?: boolean },
    state: RequirementStatus["state"],
    providers: RequirementStatus["providers"] = [],
): RequirementStatus {
    return {
        requirement: {
            capability: requires.capability,
            version: requires.version ?? 1,
            optional: requires.optional ?? false,
        },
        state,
        providers,
    };
}

const provider = (id: string, name?: string) => ({ id, name });

describe("capability wording", () => {
    test("names a SmileyChat capability and keeps third-party ids as they are", () => {
        expect(capabilityName("embeddings")).toBe("Embeddings");
        expect(capabilityName("acme.search")).toBe("acme.search");
    });

    test("always shows the major version a plugin asks for", () => {
        expect(capabilityReference("embeddings", 1)).toBe("Embeddings @1");
        expect(capabilityReference("acme.search", 2)).toBe("acme.search @2");
    });

    test("lists provider chips without inventing a version of its own", () => {
        expect(providesLines([{ id: "embeddings", version: 1 }])).toEqual([
            { key: "provides-embeddings", text: "Embeddings @1" },
        ]);
        expect(providesLines(undefined)).toEqual([]);
    });

    test("joins names the way a sentence does", () => {
        expect(pluginNamesText([])).toBe("");
        expect(pluginNamesText(["A"])).toBe("A");
        expect(pluginNamesText(["A", "B"])).toBe("A and B");
        expect(pluginNamesText(["A", "B", "C"])).toBe("A, B and C");
    });
});

describe("describeRequirement", () => {
    test("says which provider to enable", () => {
        expect(
            describeRequirement(
                status({ capability: "embeddings" }, "provider-disabled", [
                    provider("local-embeddings", "Local Embeddings"),
                ]),
            ),
        ).toBe("Needs Embeddings @1. Enable Local Embeddings.");
    });

    test("names every matching provider when several are off", () => {
        expect(
            describeRequirement(
                status({ capability: "embeddings" }, "provider-disabled", [
                    provider("one", "One"),
                    provider("two", "Two"),
                ]),
            ),
        ).toBe("Needs Embeddings @1. Enable One and Two.");
    });

    test("separates another version from a missing provider", () => {
        expect(
            describeRequirement(
                status({ capability: "embeddings", version: 2 }, "version-mismatch", [
                    provider("old", "Old Embeddings"),
                ]),
            ),
        ).toBe("Needs Embeddings @2, but Old Embeddings provides another version.");

        expect(
            describeRequirement(status({ capability: "acme.search" }, "no-provider")),
        ).toBe("Needs acme.search @1. No installed plugin provides it.");
    });
});

describe("requirementLines", () => {
    test("names the provider that satisfies a requirement", () => {
        expect(
            requirementLines([
                status({ capability: "embeddings" }, "satisfied", [
                    provider("local", "Local Embeddings"),
                ]),
            ]),
        ).toEqual([
            {
                key: "requires-embeddings",
                capability: "Embeddings @1",
                detail: "Provided by Local Embeddings",
                tone: "satisfied",
            },
        ]);
    });

    test("keeps an optional requirement muted instead of warning", () => {
        const [line] = requirementLines([
            status({ capability: "embeddings", optional: true }, "no-provider"),
        ]);

        expect(line).toMatchObject({
            capability: "Embeddings @1",
            detail: "Optional, no provider is installed",
            tone: "optional",
        });
    });

    test("warns with the same sentence the toggle shows", () => {
        const [line] = requirementLines([
            status({ capability: "embeddings" }, "provider-disabled", [
                provider("local", "Local Embeddings"),
            ]),
        ]);

        expect(line).toMatchObject({
            detail: "Needs Embeddings @1. Enable Local Embeddings.",
            tone: "warning",
        });
    });
});

describe("summarizePluginRequirements", () => {
    const reader: CapabilityNode = {
        id: "summarizer",
        name: "Summarizer",
        provides: [{ id: "acme.summaries", version: 1 }],
        requires: [{ capability: "embeddings", version: 1, optional: false }],
    };
    const disabledProvider: CapabilityNode = {
        id: "local-embeddings",
        name: "Local Embeddings",
        enabled: false,
        provides: [{ id: "embeddings", version: 1 }],
    };

    test("blocks enabling and offers to turn the provider on", () => {
        const summary = summarizePluginRequirements(reader, [reader, disabledProvider]);

        expect(summary.blockedReason).toBe(
            "Needs Embeddings @1. Enable Local Embeddings.",
        );
        expect(summary.enableProviders).toEqual({
            ids: ["local-embeddings"],
            label: "Enable Local Embeddings too",
        });
        expect(summary.installHint).toBeUndefined();
    });

    test("does not offer a single action when real installs are mixed in", () => {
        const summary = summarizePluginRequirements(
            {
                ...reader,
                requires: [
                    { capability: "embeddings", version: 1, optional: false },
                    { capability: "acme.storage", version: 1, optional: false },
                ],
            },
            [reader, disabledProvider],
        );

        expect(summary.blockedReason).toContain("(+1 more)");
        expect(summary.enableProviders).toBeUndefined();
    });

    test("clears the block once the provider is enabled", () => {
        const summary = summarizePluginRequirements(reader, [
            reader,
            { ...disabledProvider, enabled: true },
        ]);

        expect(summary.blockedReason).toBeUndefined();
        expect(summary.enableProviders).toBeUndefined();
        expect(summary.unmet).toEqual([]);
        expect(summary.requires[0].detail).toBe("Provided by Local Embeddings");
    });

    test("does not offer to enable a provider that cannot run here", () => {
        const summary = summarizePluginRequirements(reader, [
            reader,
            {
                ...disabledProvider,
                compatibilityError: "Requires SmileyChat 9.0.0.",
            },
        ]);

        // The provider is installed but broken, so "enable it" would be a
        // control that cannot fix anything.
        expect(summary.enableProviders).toBeUndefined();
        expect(summary.blockedReason).toBe(
            "Needs Embeddings @1. Enable Local Embeddings.",
        );
    });

    test("points at the Store when the registry provides the missing capability", () => {
        const entry: RegistryCapabilityEntry = {
            id: "local-embeddings",
            name: "Local Embeddings",
            status: "official",
            provides: [{ id: "embeddings", version: 1 }],
        };

        const summary = summarizePluginRequirements(reader, [reader], [entry]);

        expect(summary.blockedReason).toBe(
            "Needs Embeddings @1. No installed plugin provides it.",
        );
        expect(summary.installHint).toBe(
            "Install Local Embeddings from the Store to enable this plugin.",
        );
        expect(summary.enableProviders).toBeUndefined();
    });

    test("stays silent when nothing in the registry provides it either", () => {
        const summary = summarizePluginRequirements(reader, [reader], []);
        expect(summary.installHint).toBeUndefined();
    });

    test("says nothing about requirements a plugin does not declare", () => {
        const summary = summarizePluginRequirements({ id: "plain" }, []);
        expect(summary).toEqual({
            provides: [],
            requires: [],
            unmet: [],
            blockedReason: undefined,
            enableProviders: undefined,
            installHint: undefined,
        });
    });
});

describe("storeRequirementPlan", () => {
    test("offers to install the providers by name", () => {
        expect(
            storeRequirementPlan(
                "install",
                {
                    install: ["local-embeddings"],
                    enable: [],
                    unresolved: [],
                },
                () => "Local Embeddings",
            ),
        ).toEqual({
            label: "Install with Local Embeddings",
            withRequirements: true,
            detail: "This also installs Local Embeddings.",
        });
    });

    test("mentions enabling an installed but disabled provider", () => {
        const plan = storeRequirementPlan(
            "update",
            { install: [], enable: ["local-embeddings"], unresolved: [] },
            () => "Local Embeddings",
        );

        expect(plan).toEqual({
            label: "Update",
            withRequirements: true,
            detail: "This also enables Local Embeddings.",
        });
    });

    test("names both when a provider must be installed and another enabled", () => {
        expect(
            storeRequirementPlan(
                "install",
                {
                    install: ["local-embeddings"],
                    enable: ["other-provider"],
                    unresolved: [],
                },
                (id) => (id === "local-embeddings" ? "Local Embeddings" : "Other"),
            ),
        ).toMatchObject({
            label: "Install with Local Embeddings",
            detail: "This also installs Local Embeddings and enables Other.",
        });
    });

    test("blocks install when no available plugin provides the capability", () => {
        const plan = storeRequirementPlan("install", {
            install: [],
            enable: [],
            unresolved: [{ capability: "embeddings", version: 2, optional: false }],
        });

        expect(plan).toEqual({
            label: "Install",
            withRequirements: false,
            blockedReason: "Needs Embeddings @2, which no available plugin provides.",
        });
    });

    test("keeps the plain label when requirements are already met", () => {
        expect(
            storeRequirementPlan("install", {
                install: [],
                enable: [],
                unresolved: [],
            }),
        ).toEqual({ label: "Install", withRequirements: false });
        expect(
            storeRequirementPlan("update", {
                install: [],
                enable: [],
                unresolved: [],
            }),
        ).toEqual({ label: "Update", withRequirements: false });
    });
});

describe("cascade wording", () => {
    test("names the dependents that a disable takes down", () => {
        expect(dependentsText(["Summarizer"])).toBe(
            "Summarizer will also be disabled, because it needs a capability this plugin provides.",
        );
        expect(dependentsText(["A", "B"])).toBe(
            "A and B will also be disabled, because they need a capability this plugin provides.",
        );
    });

    test("notes a cascade after the fact", () => {
        expect(cascadeDisabledNote([])).toBe("");
        expect(cascadeDisabledNote(["Summarizer"])).toBe(" Summarizer was disabled too.");
        expect(cascadeDisabledNote(["A", "B"])).toBe(" A and B were disabled too.");
    });

    test("turns a 409 payload into the sentences the toggle shows", () => {
        expect(
            unmetRequirementMessage([
                {
                    capability: "embeddings",
                    version: 1,
                    state: "provider-disabled",
                    providers: [provider("local", "Local Embeddings")],
                },
                {
                    capability: "acme.storage",
                    version: 1,
                    state: "no-provider",
                    providers: [],
                },
            ]),
        ).toBe(
            "Needs Embeddings @1. Enable Local Embeddings. Needs acme.storage @1. No installed plugin provides it.",
        );

        expect(unmetRequirementMessage([])).toBe("");
    });
});

describe("requirement payloads from a failed request", () => {
    const unmetBody = {
        error: "Summarizer needs embeddings@1.",
        code: "requirements-unmet",
        unmet: [
            {
                capability: "embeddings",
                version: 1,
                state: "provider-disabled" as const,
                providers: [{ id: "local", name: "Local Embeddings" }],
            },
        ],
    };

    test("reads the unmet list the server sends with a 409", () => {
        const error = new ApiError(
            "PUT /api/plugins/x failed: 409",
            409,
            "requirements-unmet",
            unmetBody,
        );

        expect(unmetPluginRequirements(error)).toEqual(unmetBody.unmet);
        expect(missingPluginRequirements(error)).toBeUndefined();
        expect(unmetPluginRequirements(new Error("nope"))).toBeUndefined();
        expect(
            unmetPluginRequirements(new ApiError("failed", 409, "other", {})),
        ).toBeUndefined();
    });

    test("reads the install resolution behind requirements-missing", () => {
        const error = new ApiError(
            "POST /api/plugins/install failed: 409",
            409,
            "requirements-missing",
            {
                error: "Summarizer needs embeddings@1.",
                code: "requirements-missing",
                install: ["local-embeddings"],
                enable: ["other-provider"],
                unresolved: [],
            },
        );

        expect(missingPluginRequirements(error)).toEqual({
            install: ["local-embeddings"],
            enable: ["other-provider"],
            unresolved: [],
        });
        expect(unmetPluginRequirements(error)).toBeUndefined();
    });

    test("ignores a malformed body instead of throwing", () => {
        expect(
            unmetPluginRequirements(
                new ApiError("failed", 409, "requirements-unmet", { unmet: "nope" }),
            ),
        ).toBeUndefined();
        expect(
            missingPluginRequirements(
                new ApiError("failed", 409, "requirements-missing", { install: "nope" }),
            ),
        ).toBeUndefined();
    });
});
