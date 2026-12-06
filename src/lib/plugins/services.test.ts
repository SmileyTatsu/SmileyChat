import { afterEach, describe, expect, test } from "bun:test";

import {
    createServicesApi,
    getServiceStatus,
    releasePluginServices,
    resetServicesForTests,
} from "./services";
import type { ServiceHandleStatus } from "./service-types";
import type { PluginManifest } from "./types";

function manifest(id: string, extra: Partial<PluginManifest> = {}): PluginManifest {
    return { id, name: id, version: "1.0.0", main: "dist/index.js", ...extra };
}

const providerManifest = (id: string) =>
    manifest(id, { provides: [{ id: "embeddings", version: 1 }] });
const consumerManifest = (id: string, optional = false) =>
    manifest(id, { requires: [{ capability: "embeddings", version: 1, optional }] });

const service = (label = "svc") => ({
    info: () => ({ modelId: label, label }),
    embed: async () => [],
});

afterEach(() => resetServicesForTests());

describe("api.services", () => {
    test("a handle reports missing until a provider registers", () => {
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");

        expect(handle.status()).toEqual({ state: "missing" });
        expect(handle.get()).toBeUndefined();
        expect(() => handle.require()).toThrow(/No plugin has registered/);

        try {
            handle.require();
        } catch (error) {
            expect((error as Error).name).toBe("ServiceUnavailableError");
            expect((error as { capability: string }).capability).toBe("embeddings");
        }
    });

    test("resolves the implementation and status of the provider", () => {
        const implementation = service("engine");
        createServicesApi(providerManifest("engine")).provide(
            "embeddings",
            implementation,
            {
                status: { state: "starting", message: "Loading the model" },
            },
        );
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");

        expect(handle.get()).toBe(implementation);
        expect(handle.require()).toBe(implementation);
        expect(handle.status()).toEqual({
            state: "starting",
            message: "Loading the model",
            providerId: "engine",
        });
        expect(getServiceStatus("embeddings").providerId).toBe("engine");
    });

    test("providers and consumers must declare the capability", () => {
        expect(() =>
            createServicesApi(manifest("p")).provide("embeddings", service()),
        ).toThrow(/"provides"/);
        expect(() => createServicesApi(manifest("c")).use("embeddings")).toThrow(
            /"requires"/,
        );
        expect(() =>
            createServicesApi(providerManifest("p")).provide("embeddings", service(), {
                version: 2,
            }),
        ).toThrow(/declares embeddings@1/);
        expect(() =>
            createServicesApi(providerManifest("p")).provide(
                "embeddings",
                null as unknown as ReturnType<typeof service>,
            ),
        ).toThrow(/empty/);
    });

    test("a consumer only sees providers of the major version it requires", () => {
        createServicesApi(
            manifest("v2", { provides: [{ id: "embeddings", version: 2 }] }),
        ).provide("embeddings", service("v2"));
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");

        expect(handle.status()).toEqual({ state: "missing" });
    });

    test("prefers ready over starting over unavailable, then the lowest plugin id", () => {
        const b = createServicesApi(providerManifest("b")).provide(
            "embeddings",
            service("b"),
            {
                status: { state: "ready" },
            },
        );
        const a = createServicesApi(providerManifest("a")).provide(
            "embeddings",
            service("a"),
            {
                status: { state: "unavailable" },
            },
        );
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");

        expect(handle.status().providerId).toBe("b");

        b.setStatus({ state: "starting" });
        expect(handle.status().providerId).toBe("b");

        a.setStatus({ state: "ready" });
        expect(handle.status().providerId).toBe("a");

        b.setStatus({ state: "ready" });
        expect(handle.status().providerId).toBe("a");
    });

    test("onChange fires on register, status change, notifyChanged and removal", () => {
        const seen: ServiceHandleStatus[] = [];
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");
        handle.onChange((status) => seen.push(status));

        const provision = createServicesApi(providerManifest("engine")).provide(
            "embeddings",
            service(),
            { status: { state: "starting" } },
        );
        provision.setStatus({ state: "ready" });
        provision.setStatus({ state: "ready" });
        provision.notifyChanged();
        provision.dispose();

        expect(seen.map((status) => status.state)).toEqual([
            "starting",
            "ready",
            "ready",
            "missing",
        ]);
    });

    test("unsubscribing and deactivating stop notifications", () => {
        const calls: string[] = [];
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");
        const stop = handle.onChange(() => calls.push("a"));
        createServicesApi(consumerManifest("other"))
            .use("embeddings")
            .onChange(() => calls.push("other"));
        const providerApi = createServicesApi(providerManifest("engine"));

        stop();
        providerApi.provide("embeddings", service());
        expect(calls).toEqual(["other"]);

        releasePluginServices("other");
        providerApi.provide("embeddings", service(), { status: { state: "starting" } });
        expect(calls).toEqual(["other"]);
    });

    test("releasing a provider plugin removes its services and tells consumers", () => {
        const states: string[] = [];
        createServicesApi(consumerManifest("memory"))
            .use("embeddings")
            .onChange((status) => states.push(status.state));
        createServicesApi(providerManifest("engine")).provide("embeddings", service());

        releasePluginServices("engine");

        expect(states).toEqual(["ready", "missing"]);
        expect(getServiceStatus("embeddings")).toEqual({ state: "missing" });
    });

    test("registering twice replaces the earlier implementation", () => {
        const api = createServicesApi(providerManifest("engine"));
        const first = service("first");
        const second = service("second");
        api.provide("embeddings", first);
        api.provide("embeddings", second);

        expect(
            createServicesApi(consumerManifest("memory")).use("embeddings").get(),
        ).toBe(second);
    });

    test("a throwing listener does not stop the others", () => {
        const seen: string[] = [];
        const handle = createServicesApi(consumerManifest("memory")).use("embeddings");
        handle.onChange(() => {
            throw new Error("boom");
        });
        handle.onChange((status) => seen.push(status.state));

        createServicesApi(providerManifest("engine")).provide("embeddings", service());

        expect(seen).toEqual(["ready"]);
    });

    test("third-party capabilities use the generic overloads", () => {
        const provider = manifest("db", { provides: [{ id: "acme.sql", version: 1 }] });
        const consumer = manifest("app", {
            requires: [{ capability: "acme.sql", version: 1, optional: true }],
        });
        const sql = { query: (text: string) => text.length };
        createServicesApi(provider).provide("acme.sql", sql);

        expect(
            createServicesApi(consumer).use<typeof sql>("acme.sql").require().query("ab"),
        ).toBe(2);
    });
});
