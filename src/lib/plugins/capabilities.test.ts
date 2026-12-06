import { describe, expect, test } from "bun:test";

import {
    cascadeDisableSet,
    describeUnmetRequirement,
    evaluateRequirements,
    parseCapabilityDeclarations,
    planActivation,
    resolveRequirements,
    unmetHardRequirements,
    type CapabilityNode,
    type RegistryCapabilityEntry,
} from "./capabilities";

const provider = (
    id: string,
    extra: Partial<RegistryCapabilityEntry> = {},
): RegistryCapabilityEntry => ({
    id,
    name: id,
    provides: [{ id: "embeddings", version: 1 }],
    ...extra,
});

const consumer = (
    id: string,
    optional = false,
    extra: Partial<CapabilityNode> = {},
): CapabilityNode => ({
    id,
    name: id,
    requires: [{ capability: "embeddings", version: 1, optional }],
    ...extra,
});

describe("parseCapabilityDeclarations", () => {
    test("accepts shorthand and object forms and normalizes them", () => {
        const result = parseCapabilityDeclarations({
            provides: ["embeddings@2", { id: "acme.sql" }],
            requires: ["acme.search", { capability: "acme.cache", optional: true }],
        });

        expect(result).toEqual({
            ok: true,
            provides: [
                { id: "embeddings", version: 2 },
                { id: "acme.sql", version: 1 },
            ],
            requires: [
                { capability: "acme.search", version: 1, optional: false },
                { capability: "acme.cache", version: 1, optional: true },
            ],
        });
    });

    test("treats missing fields as empty lists", () => {
        expect(parseCapabilityDeclarations({})).toEqual({
            ok: true,
            provides: [],
            requires: [],
        });
    });

    test.each([
        [{ provides: "embeddings" }, "must be a list"],
        [{ requires: { capability: "embeddings" } }, "must be a list"],
        [{ provides: ["sql"] }, "must be namespaced"],
        [{ provides: ["Embeddings"] }, "not a valid capability id"],
        [{ provides: ["embeddings@x"] }, "whole-number version"],
        [{ provides: ["embeddings@0"] }, "whole-number version"],
        [{ provides: [{ id: "embeddings", version: 1.5 }] }, "whole number"],
        [{ provides: ["embeddings", "embeddings@2"] }, "twice"],
        [{ requires: ["embeddings", "embeddings"] }, "twice"],
        [{ requires: [{ capability: "embeddings", optional: "yes" }] }, "true or false"],
        [{ requires: [42] }, "entries must be"],
        [
            { provides: ["embeddings"], requires: ["embeddings"] },
            "cannot both provide and require",
        ],
    ])("rejects %j", (raw, message) => {
        const result = parseCapabilityDeclarations(raw);

        expect(result.ok).toBe(false);
        expect(result.ok ? "" : result.error).toContain(message);
    });
});

describe("evaluateRequirements", () => {
    test("is satisfied by an enabled, compatible provider of the same major", () => {
        const [status] = evaluateRequirements(consumer("memory"), [
            provider("engine"),
            consumer("memory"),
        ]);

        expect(status.state).toBe("satisfied");
        expect(status.providers).toEqual([{ id: "engine", name: "engine" }]);
    });

    test("reports a disabled or incompatible provider as provider-disabled", () => {
        for (const extra of [{ enabled: false }, { compatibilityError: "too old" }]) {
            const [status] = evaluateRequirements(consumer("memory"), [
                provider("engine", extra),
            ]);

            expect(status.state).toBe("provider-disabled");
        }
    });

    test("reports other majors as version-mismatch and nothing as no-provider", () => {
        const v2 = provider("engine", { provides: [{ id: "embeddings", version: 2 }] });

        expect(evaluateRequirements(consumer("memory"), [v2])[0].state).toBe(
            "version-mismatch",
        );
        expect(evaluateRequirements(consumer("memory"), [])[0].state).toBe("no-provider");
    });

    test("a plugin never satisfies its own requirement", () => {
        const odd = {
            ...consumer("odd"),
            provides: [{ id: "embeddings", version: 1 }],
        };

        expect(evaluateRequirements(odd, [odd])[0].state).toBe("no-provider");
    });

    test("only hard requirements count as unmet", () => {
        expect(unmetHardRequirements(consumer("a", true), [])).toEqual([]);
        expect(unmetHardRequirements(consumer("a", false), [])).toHaveLength(1);
    });

    test("describes each unmet state with an action", () => {
        const memory = consumer("memory");

        expect(describeUnmetRequirement(evaluateRequirements(memory, [])[0])).toContain(
            "No installed plugin provides it",
        );
        expect(
            describeUnmetRequirement(
                evaluateRequirements(memory, [provider("engine", { enabled: false })])[0],
            ),
        ).toContain("Enable engine");
    });
});

describe("planActivation", () => {
    test("starts providers before the plugins that need them", () => {
        const plan = planActivation([consumer("memory"), provider("engine")]);

        expect(plan.waves).toEqual([["engine"], ["memory"]]);
        expect(plan.blocked).toEqual({});
    });

    test("loads independent plugins in the same wave", () => {
        const plan = planActivation([
            { id: "a" },
            { id: "b" },
            consumer("memory"),
            provider("engine"),
        ]);

        expect(plan.waves[0].sort()).toEqual(["a", "b", "engine"]);
        expect(plan.waves[1]).toEqual(["memory"]);
    });

    test("blocks a hard dependent with no enabled provider but not a soft one", () => {
        const plan = planActivation([
            consumer("hard"),
            consumer("soft", true),
            provider("engine", { enabled: false }),
        ]);

        expect(Object.keys(plan.blocked)).toEqual(["hard"]);
        expect(plan.blocked.hard).toContain("Enable engine");
        expect(plan.waves.flat()).toEqual(["soft"]);
    });

    test("orders a soft dependent after its provider when one is enabled", () => {
        const plan = planActivation([consumer("soft", true), provider("engine")]);

        expect(plan.waves).toEqual([["engine"], ["soft"]]);
    });

    test("ignores disabled plugins entirely", () => {
        const plan = planActivation([consumer("memory", false, { enabled: false })]);

        expect(plan).toEqual({ waves: [], blocked: {} });
    });

    test("blocks a plugin whose provider is itself blocked", () => {
        const middle: CapabilityNode = {
            id: "middle",
            provides: [{ id: "acme.search", version: 1 }],
            requires: [{ capability: "embeddings", version: 1, optional: false }],
        };
        const top: CapabilityNode = {
            id: "top",
            requires: [{ capability: "acme.search", version: 1, optional: false }],
        };
        const plan = planActivation([top, middle]);

        expect(plan.waves).toEqual([]);
        expect(Object.keys(plan.blocked).sort()).toEqual(["middle", "top"]);
    });

    test("breaks a cycle of soft requirements instead of blocking", () => {
        const a: CapabilityNode = {
            id: "a",
            provides: [{ id: "acme.a", version: 1 }],
            requires: [{ capability: "acme.b", version: 1, optional: true }],
        };
        const b: CapabilityNode = {
            id: "b",
            provides: [{ id: "acme.b", version: 1 }],
            requires: [{ capability: "acme.a", version: 1, optional: true }],
        };
        const plan = planActivation([a, b]);

        expect(plan.blocked).toEqual({});
        expect(plan.waves.flat().sort()).toEqual(["a", "b"]);
    });

    test("blocks both plugins of a hard cycle", () => {
        const a: CapabilityNode = {
            id: "a",
            provides: [{ id: "acme.a", version: 1 }],
            requires: [{ capability: "acme.b", version: 1, optional: false }],
        };
        const b: CapabilityNode = {
            id: "b",
            provides: [{ id: "acme.b", version: 1 }],
            requires: [{ capability: "acme.a", version: 1, optional: false }],
        };
        const plan = planActivation([a, b]);

        expect(plan.waves).toEqual([]);
        expect(plan.blocked.a).toContain("dependency cycle");
        expect(plan.blocked.b).toContain("dependency cycle");
    });
});

describe("cascadeDisableSet", () => {
    test("lists enabled plugins that lose their only provider", () => {
        expect(
            cascadeDisableSet("engine", [
                provider("engine"),
                consumer("memory"),
                consumer("soft", true),
            ]),
        ).toEqual(["memory"]);
    });

    test("keeps dependents when another enabled provider remains", () => {
        expect(
            cascadeDisableSet("engine", [
                provider("engine"),
                provider("other"),
                consumer("memory"),
            ]),
        ).toEqual([]);
    });

    test("follows chains and skips plugins that are already disabled", () => {
        const middle: CapabilityNode = {
            id: "middle",
            provides: [{ id: "acme.search", version: 1 }],
            requires: [{ capability: "embeddings", version: 1, optional: false }],
        };
        const top: CapabilityNode = {
            id: "top",
            requires: [{ capability: "acme.search", version: 1, optional: false }],
        };
        const off = consumer("off", false, { enabled: false });

        expect(
            cascadeDisableSet("engine", [provider("engine"), middle, top, off]),
        ).toEqual(["middle", "top"]);
    });
});

describe("resolveRequirements", () => {
    const registry = [
        provider("community-engine", { status: "verified" }),
        provider("engine", { status: "official" }),
        consumer("memory"),
    ];

    test("installs the official provider of a missing capability", () => {
        expect(resolveRequirements(consumer("memory"), [], registry)).toEqual({
            install: ["engine"],
            enable: [],
            unresolved: [],
        });
    });

    test("enables an installed but disabled provider instead of installing", () => {
        expect(
            resolveRequirements(
                consumer("memory"),
                [provider("engine", { enabled: false })],
                registry,
            ),
        ).toEqual({ install: [], enable: ["engine"], unresolved: [] });
    });

    test("needs nothing when an enabled provider is installed", () => {
        expect(
            resolveRequirements(consumer("memory"), [provider("other")], registry),
        ).toEqual({ install: [], enable: [], unresolved: [] });
    });

    test("ignores soft requirements", () => {
        expect(resolveRequirements(consumer("memory", true), [], registry)).toEqual({
            install: [],
            enable: [],
            unresolved: [],
        });
    });

    test("reports a requirement nobody provides", () => {
        const result = resolveRequirements(
            {
                id: "x",
                requires: [{ capability: "acme.sql", version: 1, optional: false }],
            },
            [],
            registry,
        );

        expect(result.install).toEqual([]);
        expect(result.unresolved).toEqual([
            { capability: "acme.sql", version: 1, optional: false },
        ]);
    });

    test("installs a provider's own requirements first", () => {
        const search: CapabilityNode = {
            id: "search",
            provides: [{ id: "acme.search", version: 1 }],
            requires: [{ capability: "embeddings", version: 1, optional: false }],
        };
        const top: CapabilityNode = {
            id: "top",
            requires: [{ capability: "acme.search", version: 1, optional: false }],
        };

        expect(resolveRequirements(top, [], [...registry, search, top])).toEqual({
            install: ["engine", "search"],
            enable: [],
            unresolved: [],
        });
    });
});
