import { afterEach, describe, expect, test } from "bun:test";

import { applyProfileToPlugins } from "./activation";
import { getLoadedPlugins, initializePluginEnabledStates } from "./registry";
import type { PluginManifest } from "./types";

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe("plugin profile activation", () => {
    test("does not overwrite plugin storage when a profile has no config snapshot", async () => {
        const requests: string[] = [];
        mockFetch(async (input) => {
            requests.push(String(input));
            return jsonResponse({ ok: true });
        });

        const result = await applyProfileToPlugins(
            {
                builtin: true,
                defaultEnabled: true,
                enabledPlugins: {},
                id: "default",
                name: "Default",
            },
            [pluginManifest("plugin-a"), pluginManifest("plugin-b")],
        );

        expect(result).toEqual({
            appliedEnabled: {
                "plugin-a": true,
                "plugin-b": true,
            },
            configChanges: [],
            enabledChanges: [],
        });
        expect(requests).toEqual([]);
    });

    test("keeps disabled-by-default plugins disabled for the Default profile", async () => {
        const result = await applyProfileToPlugins(
            {
                builtin: true,
                enabledPlugins: {},
                id: "default",
                name: "Default",
            },
            [
                pluginManifest("enabled-plugin", { defaultEnabled: true }),
                pluginManifest("disabled-plugin", {
                    defaultEnabled: false,
                    enabled: false,
                }),
            ],
        );

        expect(result).toEqual({
            appliedEnabled: {
                "enabled-plugin": true,
                "disabled-plugin": false,
            },
            configChanges: [],
            enabledChanges: [],
        });
    });

    test("restores only explicit plugin config snapshots", async () => {
        const requests: Array<{ body?: string; method?: string; url: string }> = [];
        mockFetch(async (input, init) => {
            const url = String(input);
            requests.push({
                body: typeof init?.body === "string" ? init.body : undefined,
                method: init?.method,
                url,
            });

            if (url === "/api/csrf") {
                return jsonResponse({ token: "csrf-token" });
            }

            return jsonResponse({ ok: true });
        });

        const result = await applyProfileToPlugins(
            {
                builtin: false,
                enabledPlugins: {
                    "plugin-a": false,
                    "plugin-b": false,
                },
                id: "profile-a",
                name: "Profile A",
                pluginConfig: {
                    "plugin-a": {
                        settings: {
                            enabled: true,
                        },
                    },
                },
            },
            [
                pluginManifest("plugin-a", { enabled: false }),
                pluginManifest("plugin-b", { enabled: false }),
            ],
        );

        expect(result.configChanges).toEqual(["plugin-a"]);
        expect(result.enabledChanges).toEqual([]);
        expect(requests).toEqual([
            {
                body: undefined,
                method: undefined,
                url: "/api/csrf",
            },
            {
                body: JSON.stringify({
                    storage: {
                        settings: {
                            enabled: true,
                        },
                    },
                }),
                method: "PUT",
                url: "/api/plugins/plugin-a/storage",
            },
        ]);
    });

    test("enables a provider before the plugin that needs it", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const provider = pluginManifest(providerId, {
            enabled: false,
            provides,
        });
        const consumer = pluginManifest(consumerId, {
            enabled: false,
            requires,
        });
        initializePluginEnabledStates([provider, consumer]);
        const enabledCalls = mockEnabledCalls();

        const result = await applyProfileToPlugins(
            {
                builtin: false,
                enabledPlugins: { [providerId]: true, [consumerId]: true },
                id: "with-embeddings",
                name: "With embeddings",
            },
            // The profile's plugin list is not ordered by dependency.
            [consumer, provider],
        );

        expect(enabledCalls).toEqual([
            { enabled: true, id: providerId },
            { enabled: true, id: consumerId },
        ]);
        expect(
            result.enabledChanges.map((change) => [change.plugin.id, change.enabled]),
        ).toEqual([
            [providerId, true],
            [consumerId, true],
        ]);
    });

    test("does not start a dependent when the profile disables its provider", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const provider = pluginManifest(providerId, { provides });
        const consumer = pluginManifest(consumerId, { requires });
        initializePluginEnabledStates([provider, consumer]);
        const enabledCalls = mockEnabledCalls();

        const result = await applyProfileToPlugins(
            {
                builtin: false,
                enabledPlugins: { [providerId]: false },
                id: "without-embeddings",
                name: "Without embeddings",
            },
            [provider, consumer],
        );

        expect(enabledCalls).toEqual([{ enabled: false, id: providerId }]);
        expect(
            result.enabledChanges.map((change) => [change.plugin.id, change.enabled]),
        ).toEqual([[providerId, false]]);

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === consumerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toContain("Enable " + providerId);
    });

    test("keeps a blocked plugin enabled but unloaded when the profile enables it", async () => {
        const providerId = uniqueId("provider");
        const consumerId = uniqueId("consumer");
        const { provides, requires } = capability();
        const provider = pluginManifest(providerId, {
            enabled: false,
            provides,
        });
        const consumer = pluginManifest(consumerId, {
            enabled: false,
            requires,
        });
        initializePluginEnabledStates([provider, consumer]);
        const enabledCalls = mockEnabledCalls();

        const result = await applyProfileToPlugins(
            {
                builtin: false,
                enabledPlugins: { [consumerId]: true, [providerId]: false },
                id: "consumer-only",
                name: "Consumer only",
            },
            [provider, consumer],
        );

        expect(enabledCalls).toEqual([{ enabled: true, id: consumerId }]);
        expect(
            result.enabledChanges.map((change) => [change.plugin.id, change.enabled]),
        ).toEqual([[consumerId, true]]);

        const loaded = getLoadedPlugins().find(
            (plugin) => plugin.manifest.id === consumerId,
        );
        expect(loaded?.status).toBe("error");
        expect(loaded?.error).toContain("Enable " + providerId);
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

/** Records `PUT /api/plugins/{id}` enable toggles in request order. */
function mockEnabledCalls() {
    const calls: Array<{ enabled: boolean; id: string }> = [];

    mockFetch(async (input, init) => {
        const url = String(input);

        if (url === "/api/csrf") {
            return jsonResponse({ token: "csrf-token" });
        }

        const pluginId = /^\/api\/plugins\/([^/]+)$/.exec(url)?.[1];

        if (init?.method === "PUT" && pluginId) {
            const body = JSON.parse(String(init.body)) as { enabled: boolean };
            calls.push({ enabled: body.enabled, id: decodeURIComponent(pluginId) });
        }

        return jsonResponse({ ok: true });
    });

    return calls;
}

function pluginManifest(id: string, patch: Partial<PluginManifest> = {}): PluginManifest {
    return {
        id,
        main: "dist/index.js",
        name: id,
        version: "1.0.0",
        ...patch,
    };
}

function jsonResponse(body: unknown) {
    return new Response(JSON.stringify(body), {
        headers: {
            "Content-Type": "application/json",
        },
    });
}

function mockFetch(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
    globalThis.fetch = Object.assign(handler, {
        preconnect: originalFetch.preconnect.bind(originalFetch),
    }) as typeof fetch;
}
