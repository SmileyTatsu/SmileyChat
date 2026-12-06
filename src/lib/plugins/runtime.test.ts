import { afterEach, describe, expect, test } from "bun:test";

import { planActivation } from "./capabilities";
import { getLoadedPlugins, initializePluginEnabledStates } from "./registry";
import {
    activatePluginPlan,
    assertLocalPluginAssetUrl,
    isLocalPluginAssetUrl,
    loadRuntimePlugin,
    pluginStylesheetSelector,
} from "./runtime";
import type { PluginManifest } from "./types";

const originalCss = globalThis.CSS;
const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.CSS = originalCss;
    globalThis.fetch = originalFetch;
});

describe("plugin runtime loading helpers", () => {
    test("accepts only same-origin plugin asset URLs", () => {
        const base = "http://127.0.0.1:4173/app/";

        expect(isLocalPluginAssetUrl("/plugins/example/dist/index.js?v=1", base)).toBe(
            true,
        );
        expect(
            isLocalPluginAssetUrl(
                "http://127.0.0.1:4173/plugins/example/dist/index.js",
                base,
            ),
        ).toBe(true);
        expect(
            isLocalPluginAssetUrl("https://example.com/plugins/example/index.js", base),
        ).toBe(false);
        expect(
            isLocalPluginAssetUrl("//example.com/plugins/example/index.js", base),
        ).toBe(false);
        expect(isLocalPluginAssetUrl("/api/plugins/example/storage", base)).toBe(false);
    });

    test("throws a clear error for remote plugin asset URLs", () => {
        expect(() =>
            assertLocalPluginAssetUrl("https://example.com/plugin.js", "entry URL"),
        ).toThrow("Plugin entry URL must be a local /plugins/... URL.");
    });

    test("escapes stylesheet selector values", () => {
        globalThis.CSS = {
            escape(value: string) {
                return `escaped(${value})`;
            },
        } as typeof CSS;

        expect(pluginStylesheetSelector('plugin"id', '/plugins/plugin/style".css')).toBe(
            'link[data-plugin-id="escaped(plugin"id)"][href="escaped(/plugins/plugin/style".css)"]',
        );
    });
});

describe("plugin activation plan", () => {
    test("settles a provider's activation before starting its hard consumer", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const events: string[] = [];
        let releaseProvider!: () => void;
        const providerActivation = new Promise<void>((resolve) => {
            releaseProvider = resolve;
        });
        const plan = planActivation([
            { id: providerId, provides },
            { id: consumerId, requires },
        ]);

        const run = activatePluginPlan(
            plan,
            manifestsById(manifest(providerId), manifest(consumerId)),
            async (entry) => {
                events.push(`start:${entry.id}`);

                if (entry.id === providerId) {
                    await providerActivation;
                }

                events.push(`settle:${entry.id}`);
            },
        );

        await flush();
        expect(events).toEqual([`start:${providerId}`]);

        releaseProvider();
        await run;

        expect(events).toEqual([
            `start:${providerId}`,
            `settle:${providerId}`,
            `start:${consumerId}`,
            `settle:${consumerId}`,
        ]);
    });

    test("starts a soft consumer after its provider but without needing it", async () => {
        const providerId = uniqueId("provider");
        const softId = uniqueId("soft");
        const { provides, requires } = capability();
        const started: string[] = [];
        const plan = planActivation([
            { id: providerId, provides },
            {
                id: softId,
                requires: [{ ...requires[0], optional: true }],
            },
        ]);

        await activatePluginPlan(
            plan,
            manifestsById(manifest(providerId), manifest(softId)),
            async (entry) => {
                started.push(entry.id);
            },
        );

        expect(started).toEqual([providerId, softId]);
        expect(plan.blocked).toEqual({});
    });

    test("loads a plugin without declarations in the first wave", async () => {
        const providerId = uniqueId("provider");
        const plainId = uniqueId("plain");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const started: string[] = [];
        const plan = planActivation([
            { id: providerId, provides },
            { id: plainId },
            { id: consumerId, requires },
        ]);

        await activatePluginPlan(
            plan,
            manifestsById(manifest(providerId), manifest(plainId), manifest(consumerId)),
            async (entry) => {
                started.push(entry.id);
            },
        );

        expect(plan.waves[0]).toContain(plainId);
        expect(started.indexOf(plainId)).toBeLessThan(started.indexOf(consumerId));
    });

    test("records a blocked hard consumer as an error instead of activating it", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const activated: string[] = [];
        const plan = planActivation([
            {
                id: providerId,
                enabled: false,
                provides,
            },
            { id: consumerId, requires },
        ]);

        await activatePluginPlan(
            plan,
            manifestsById(manifest(providerId), manifest(consumerId)),
            async (entry) => {
                activated.push(entry.id);
            },
        );

        expect(activated).toEqual([]);

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === consumerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toContain("Enable");
    });

    test("a failing provider does not stop its wave-mates or later waves", async () => {
        const providerId = uniqueId("provider");
        const plainId = uniqueId("plain");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const activated: string[] = [];
        const plan = planActivation([
            { id: providerId, provides },
            { id: plainId },
            { id: consumerId, requires },
        ]);

        await activatePluginPlan(
            plan,
            manifestsById(manifest(providerId), manifest(plainId), manifest(consumerId)),
            async (entry) => {
                if (entry.id === providerId) {
                    throw new Error("embeddings backend crashed");
                }

                activated.push(entry.id);
            },
        );

        expect(activated.sort()).toEqual([plainId, consumerId].sort());

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === providerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toBe("embeddings backend crashed");
    });
});

describe("single plugin activation", () => {
    test("refuses to activate a plugin whose hard requirement has no enabled provider", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const consumer = manifest(consumerId, {
            entryUrl: `/plugins/${consumerId}/dist/index.js`,
            requires,
        });
        initializePluginEnabledStates([
            manifest(providerId, { enabled: false, provides }),
            consumer,
        ]);
        mockFetch(() => jsonResponse({ grants: {} }));

        await loadRuntimePlugin(consumer);

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === consumerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toContain("Enable " + providerId);
    });

    test("lets a plugin with a satisfied requirement reach its own loading", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const consumer = manifest(consumerId, { requires });
        initializePluginEnabledStates([manifest(providerId, { provides }), consumer]);
        mockFetch(() => jsonResponse({ grants: {} }));

        await loadRuntimePlugin(consumer);

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === consumerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toContain("does not define a plugin entry URL");
    });
});

/**
 * A capability only this test knows about: another test file's provider cannot
 * accidentally satisfy it through the shared plugin registry.
 */
function capability() {
    const id = uniqueId("acme.embedding");

    return {
        provides: [{ id, version: 1 }],
        requires: [{ capability: id, version: 1, optional: false }],
    };
}

let idCounter = 0;

function uniqueId(prefix: string) {
    idCounter += 1;
    return `${prefix}-${idCounter}`;
}

function manifest(id: string, patch: Partial<PluginManifest> = {}): PluginManifest {
    return {
        id,
        main: "dist/index.js",
        name: id,
        version: "1.0.0",
        ...patch,
    };
}

function manifestsById(...manifests: PluginManifest[]) {
    return new Map(manifests.map((entry) => [entry.id, entry]));
}

function flush() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
    });
}

function mockFetch(handler: () => Response) {
    globalThis.fetch = Object.assign(async () => handler(), {
        preconnect: originalFetch.preconnect.bind(originalFetch),
    }) as typeof fetch;
}
