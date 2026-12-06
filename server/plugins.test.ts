import AdmZip from "adm-zip";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CORE_PLUGIN_CATALOG } from "#frontend/lib/plugins/core-catalog";
import type { PluginCapabilityRequirement } from "#frontend/lib/plugins/capabilities";
import { MOVED_CORE_PLUGINS } from "#frontend/lib/plugins/moved-plugins";
import { APP_VERSION } from "#frontend/lib/app-version";
import { PLUGIN_API_VERSION } from "#frontend/lib/plugins/compatibility";

import { writePluginPermissionGrant } from "./plugin-grants";
import {
    installVerifiedPlugin,
    pluginInstallTestInternals,
    readUserPluginRecords,
    servePluginAsset,
    updateInstalledPlugin,
    updatePluginEnabled,
    type PluginRegistry,
} from "./plugins";

const tempRoots: string[] = [];
const originalManualFlag = Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS;

afterEach(async () => {
    if (originalManualFlag === undefined) {
        delete Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS;
    } else {
        Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS = originalManualFlag;
    }

    for (const root of tempRoots.splice(0)) {
        await rm(root, { recursive: true, force: true });
    }
});

test("registry accepts release artifact entries", () => {
    const registry = pluginInstallTestInternals.normalizePluginRegistry({
        version: 1,
        plugins: [
            {
                id: "example-plugin",
                name: "Example Plugin",
                version: "1.0.0",
                category: "tools",
                status: "verified",
                repository: "https://github.com/user/example-plugin",
                artifact: {
                    url: "https://example.com/releases/example-plugin-1.0.0.zip",
                },
            },
        ],
    });

    expect(registry.plugins[0].artifact.url).toBe(
        "https://example.com/releases/example-plugin-1.0.0.zip",
    );
    expect(registry.plugins[0].repository).toBe("https://github.com/user/example-plugin");
});

test("server knows bundled core extensions", () => {
    expect(pluginInstallTestInternals.corePluginIds.has("smiley-mcp")).toBe(true);
    expect(pluginInstallTestInternals.corePluginIds.has("smiley-lorebooks")).toBe(true);
});

test("extensions that moved to the Store are no longer reserved core ids", () => {
    for (const plugin of MOVED_CORE_PLUGINS) {
        expect(pluginInstallTestInternals.corePluginIds.has(plugin.id)).toBe(false);
    }
});

test("server core manifests come from the shared catalog", async () => {
    const manifests = await pluginInstallTestInternals.readCorePluginManifests();

    expect(manifests.map((manifest) => manifest.id).sort()).toEqual(
        CORE_PLUGIN_CATALOG.map((entry) => entry.id).sort(),
    );

    for (const entry of CORE_PLUGIN_CATALOG) {
        const manifest = manifests.find((candidate) => candidate.id === entry.id);

        expect(manifest?.name).toBe(entry.name);
        expect(manifest?.category).toBe(entry.category);
        expect(manifest?.defaultEnabled).toBe(entry.defaultEnabled);
    }
});

test("telemetry accepts bounded batches and retains single-entry compatibility", () => {
    expect(
        pluginInstallTestInternals.normalizePluginTelemetryEntries({
            entries: [
                { level: "debug", message: "first" },
                { level: "warn", message: "second", detail: { value: "kept" } },
            ],
        }),
    ).toEqual([
        { level: "debug", message: "first" },
        { level: "warn", message: "second", detail: { value: "kept" } },
    ]);
    expect(
        pluginInstallTestInternals.normalizePluginTelemetryEntries({
            level: "info",
            message: "legacy entry",
        }),
    ).toEqual([{ level: "info", message: "legacy entry" }]);
    expect(
        pluginInstallTestInternals.normalizePluginTelemetryEntries({
            entries: Array.from({ length: 33 }, () => ({
                level: "info",
                message: "too many",
            })),
        }),
    ).toBeUndefined();
});

test("registry rejects invalid category, status, id, and artifact URL", () => {
    expect(() =>
        pluginInstallTestInternals.normalizePluginRegistry({
            version: 1,
            plugins: [registryEntry({ category: "bad-category" })],
        }),
    ).toThrow("invalid category");

    expect(() =>
        pluginInstallTestInternals.normalizePluginRegistry({
            version: 1,
            plugins: [registryEntry({ status: "experimental" })],
        }),
    ).toThrow("invalid status");

    expect(() =>
        pluginInstallTestInternals.normalizePluginRegistry({
            version: 1,
            plugins: [registryEntry({ id: "../bad" })],
        }),
    ).toThrow("not a safe folder name");

    expect(() =>
        pluginInstallTestInternals.normalizePluginRegistry({
            version: 1,
            plugins: [
                registryEntry({
                    artifact: { url: "http://example.com/plugin.zip" },
                }),
            ],
        }),
    ).toThrow("HTTPS ZIP URL");
});

test("registry permissions are optional, deduped, and bounded", () => {
    const normalize = pluginInstallTestInternals.normalizePluginRegistry;

    expect(
        normalize({
            version: 1,
            plugins: [registryEntry({ permissions: [" state:read ", "state:read"] })],
        }).plugins[0].permissions,
    ).toEqual(["state:read"]);

    expect(
        normalize({ version: 1, plugins: [registryEntry()] }).plugins[0].permissions,
    ).toBeUndefined();

    expect(
        normalize({ version: 1, plugins: [registryEntry({ permissions: [] })] })
            .plugins[0].permissions,
    ).toEqual([]);

    expect(() =>
        normalize({
            version: 1,
            plugins: [registryEntry({ permissions: "state:read" })],
        }),
    ).toThrow("permissions must be an array");

    expect(() =>
        normalize({ version: 1, plugins: [registryEntry({ permissions: ["  "] })] }),
    ).toThrow("invalid permission entry");

    expect(() =>
        normalize({
            version: 1,
            plugins: [registryEntry({ permissions: ["x".repeat(65)] })],
        }),
    ).toThrow("longer than 64 characters");

    expect(() =>
        normalize({
            version: 1,
            plugins: [
                registryEntry({
                    permissions: Array.from({ length: 33 }, (_, index) => `p:${index}`),
                }),
            ],
        }),
    ).toThrow("more than 32 permissions");
});

test("registry install rejects artifacts asking for undeclared permissions", async () => {
    const pluginsRoot = await tempRoot();
    const zip = pluginZip({
        manifest: { permissions: ["state:read", "network:fetch"] },
    });

    await expect(
        installZip(pluginsRoot, zip, { permissions: ["state:read"] }),
    ).rejects.toThrow("does not list these permissions: network:fetch");

    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);

    await expect(installZip(pluginsRoot, zip, { permissions: [] })).rejects.toThrow(
        "does not list these permissions: network:fetch, state:read",
    );

    const response = await installZip(pluginsRoot, zip, {
        permissions: ["network:fetch", "state:read"],
    });
    const body = await response.json();

    expect(body.ok).toBe(true);
    expect(body.plugin.permissions).toEqual(["state:read", "network:fetch"]);
});

test("registry entries without permissions and manual artifacts stay permissive", async () => {
    const zip = pluginZip({
        manifest: { permissions: ["connections:secrets"] },
    });

    const registryRoot = await tempRoot();
    const registryResponse = await installZip(registryRoot, zip);

    expect((await registryResponse.json()).ok).toBe(true);

    const manualRoot = await tempRoot();
    const manualResponse = await pluginInstallTestInternals.installPluginArtifact(zip, {
        pluginsRoot: manualRoot,
        source: {
            source: "manual-artifact",
            artifactUrl: "https://example.com/example-plugin.zip",
            unverified: true,
        },
    });

    expect((await manualResponse.json()).ok).toBe(true);
});

test("installed metadata stays free of registry permission allowlists", async () => {
    const pluginsRoot = await tempRoot();

    await installZip(pluginsRoot, pluginZip(), { permissions: ["state:read"] });

    const metadata = await Bun.file(
        join(pluginsRoot, "example-plugin", "smileychat-install.json"),
    ).json();

    expect(metadata).not.toHaveProperty("permissions");
});

test("manifest icon resolves to a served plugin asset", async () => {
    const pluginsRoot = await tempRoot();
    const response = await installZip(
        pluginsRoot,
        pluginZip({
            manifest: { icon: "assets/icon.png" },
            files: {
                "plugin.json": JSON.stringify(baseManifest({ icon: "assets/icon.png" })),
                "dist/index.js": "export function activate() {}",
                "assets/icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            },
        }),
    );
    const body = await response.json();

    expect(body.plugin.icon).toBe("assets/icon.png");
    // A manifest-relative icon becomes a cache-busted URL the browser can load.
    expect(body.plugin.iconUrl).toContain("/plugins/example-plugin/assets/icon.png?v=");
});

test("registry icons must be https URLs", () => {
    const registry = (icon: unknown) =>
        pluginInstallTestInternals.normalizePluginRegistry({
            version: 1,
            plugins: [
                {
                    id: "example-plugin",
                    name: "Example Plugin",
                    version: "1.0.0",
                    category: "tools",
                    status: "verified",
                    icon,
                    artifact: { url: "https://example.com/example-plugin.zip" },
                },
            ],
        });

    expect(registry("https://example.com/icon.png").plugins[0].icon).toBe(
        "https://example.com/icon.png",
    );
    expect(registry(undefined).plugins[0].icon).toBeUndefined();
    expect(() => registry("http://example.com/icon.png")).toThrow("https URL");
    expect(() => registry("javascript:alert(1)")).toThrow("https URL");
    expect(() => registry("data:image/png;base64,AAAA")).toThrow("https URL");
});

test("manual artifact install request is gated by env flag", async () => {
    delete Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS;

    await expect(
        pluginInstallTestInternals.resolveInstallSource({
            artifactUrl: "https://example.com/plugin.zip",
        }),
    ).rejects.toThrow("Manual plugin install is disabled");

    Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS = "true";

    await expect(
        pluginInstallTestInternals.resolveInstallSource({
            artifactUrl: "https://example.com/plugin.zip",
        }),
    ).resolves.toMatchObject({
        source: "manual-artifact",
        artifactUrl: "https://example.com/plugin.zip",
        unverified: true,
    });
});

test("installs prebuilt artifact and writes install metadata", async () => {
    const pluginsRoot = await tempRoot();
    const response = await installZip(pluginsRoot, pluginZip());
    const body = await response.json();

    expect(body.ok).toBe(true);
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).exists(),
    ).toBe(true);
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "dist", "index.js")).exists(),
    ).toBe(true);

    const metadata = await pluginInstallTestInternals.readPluginInstallMetadata(
        join(pluginsRoot, "example-plugin"),
    );

    expect(metadata).toMatchObject({
        source: "registry",
        pluginId: "example-plugin",
        artifactUrl: "https://example.com/example-plugin.zip",
    });
    expect(body.plugin.entryUrl).toContain("?v=");
});

test("installing a moved extension adopts its bundled data", async () => {
    const root = await tempRoot();
    const legacyRoot = join(root, "core-extensions");
    const pluginDir = join(root, "smiley-chat-summarizer");
    // The bundled copy predates the `smiley-` prefix on data folders.
    const legacyDir = join(legacyRoot, "chat-summarizer");

    await mkdir(legacyDir, { recursive: true });
    await Bun.write(join(legacyDir, "settings.json"), '{"summaryWindow":12}');
    await Bun.write(join(legacyDir, "summary-chat-1.json"), '{"summary":"kept"}');
    await Bun.write(join(legacyDir, "enabled.json"), '{"enabled":true}');
    await mkdir(pluginDir, { recursive: true });
    await Bun.write(join(pluginDir, "settings.json"), '{"summaryWindow":3}');

    await pluginInstallTestInternals.adoptMovedCorePluginData(
        "smiley-chat-summarizer",
        pluginDir,
        legacyRoot,
    );

    // Missing keys come across, an existing one wins (a reinstall must not roll
    // settings back), and the app's enable state is not plugin data.
    expect(await Bun.file(join(pluginDir, "data", "summary-chat-1.json")).text()).toBe(
        '{"summary":"kept"}',
    );
    expect(await Bun.file(join(pluginDir, "data", "enabled.json")).exists()).toBe(false);
    expect(await Bun.file(join(pluginDir, "settings.json")).text()).toBe(
        '{"summaryWindow":3}',
    );
});

test("adopting data ignores plugins that never lived in the bundle", async () => {
    const root = await tempRoot();
    const pluginDir = join(root, "unrelated-plugin");
    await mkdir(pluginDir, { recursive: true });

    await pluginInstallTestInternals.adoptMovedCorePluginData(
        "unrelated-plugin",
        pluginDir,
        join(root, "core-extensions"),
    );

    expect(await Bun.file(join(pluginDir, "data")).exists()).toBe(false);
});

test("a fresh install announces no moved extensions", async () => {
    const root = await tempRoot();

    // userData/settings/core-extensions does not exist yet.
    expect(
        await pluginInstallTestInternals.readMovedCorePluginLegacyIds(
            join(root, "core-extensions"),
        ),
    ).toEqual([]);
});

test("a moved extension is announced only when it left data behind", async () => {
    const root = await tempRoot();
    const legacyRoot = join(root, "core-extensions");

    // A folder without JSON is not evidence of use either.
    await mkdir(join(legacyRoot, "smiley-image-generation"), { recursive: true });

    expect(
        await pluginInstallTestInternals.readMovedCorePluginLegacyIds(legacyRoot),
    ).toEqual([]);

    await Bun.write(
        join(legacyRoot, "smiley-image-generation", "settings.json"),
        '{"quality":"standard"}',
    );
    // The pre-prefix folder spelling must count too.
    await mkdir(join(legacyRoot, "chat-summarizer"), { recursive: true });
    await Bun.write(join(legacyRoot, "chat-summarizer", "enabled.json"), "{}");

    expect(
        (
            await pluginInstallTestInternals.readMovedCorePluginLegacyIds(legacyRoot)
        ).sort(),
    ).toEqual(["smiley-chat-summarizer", "smiley-image-generation"]);
});

test("artifact accepts standard leading dot slash manifest paths", async () => {
    const pluginsRoot = await tempRoot();
    const response = await installZip(
        pluginsRoot,
        pluginZip({
            manifest: {
                main: "./dist/index.js",
                styles: ["./dist/plugin.css"],
            },
            files: {
                "plugin.json": JSON.stringify(
                    baseManifest({
                        main: "./dist/index.js",
                        styles: ["./dist/plugin.css"],
                    }),
                ),
                "dist/index.js": "export function activate() {}",
                "dist/plugin.css": ".example-plugin-root { color: inherit; }",
            },
        }),
    );
    const body = await response.json();

    expect(body.plugin.entryUrl).toContain("/plugins/example-plugin/dist/index.js?v=");
    expect(body.plugin.styleUrls[0]).toContain(
        "/plugins/example-plugin/dist/plugin.css?v=",
    );
});

test("update preserves existing data directory", async () => {
    const pluginsRoot = await tempRoot();

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));
    await mkdir(join(pluginsRoot, "example-plugin", "data"), { recursive: true });
    await Bun.write(
        join(pluginsRoot, "example-plugin", "data", "settings.json"),
        JSON.stringify({ kept: true }),
    );

    await installZip(pluginsRoot, pluginZip({ version: "2.0.0" }));

    expect(
        await Bun.file(
            join(pluginsRoot, "example-plugin", "data", "settings.json"),
        ).json(),
    ).toEqual({ kept: true });
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "2.0.0" });
});

test("failed update rolls back to the previous plugin", async () => {
    const pluginsRoot = await tempRoot();

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                files: {
                    "plugin.json": JSON.stringify({
                        id: "example-plugin",
                        name: "Example Plugin",
                        version: "2.0.0",
                        main: "dist/missing.js",
                    }),
                },
            }),
        ),
    ).rejects.toThrow("main file does not exist");

    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "1.0.0" });
});

test("artifact without root plugin.json is rejected", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                files: {
                    "nested/plugin.json": "{}",
                    "nested/dist/index.js": "export function activate() {}",
                },
            }),
        ),
    ).rejects.toThrow("root plugin.json");
});

test("registry install rejects manifest ID mismatch and core collisions", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(pluginsRoot, pluginZip({ manifest: { id: "other-plugin" } })),
    ).rejects.toThrow("does not match expected ID");

    await expect(
        pluginInstallTestInternals.installPluginArtifact(
            pluginZip({ manifest: { id: "smiley-chat-formatter" } }),
            {
                expectedPluginId: "smiley-chat-formatter",
                pluginsRoot,
                source: registrySource("smiley-chat-formatter"),
            },
        ),
    ).rejects.toThrow("core extension");
});

test("manual artifact rejects missing or relative manifest IDs", async () => {
    const pluginsRoot = await tempRoot();

    for (const id of ["", ".", ".."]) {
        await expect(
            pluginInstallTestInternals.installPluginArtifact(
                pluginZip({
                    manifest: { id },
                }),
                {
                    pluginsRoot,
                    source: {
                        source: "manual-artifact",
                        artifactUrl: "https://example.com/manual-plugin.zip",
                        unverified: true,
                    },
                },
            ),
        ).rejects.toThrow("manifest ID is missing or is not a safe folder name");
    }

    expect(await Bun.file(join(pluginsRoot, "plugin.json")).exists()).toBe(false);
});

test("artifact extraction rejects traversal, absolute, and Windows drive paths", async () => {
    const pluginsRoot = await tempRoot();

    expect(() =>
        pluginInstallTestInternals.resolveArchiveEntryPath(pluginsRoot, "../evil.txt"),
    ).toThrow("not allowed");
    expect(() =>
        pluginInstallTestInternals.resolveArchiveEntryPath(pluginsRoot, "/evil.txt"),
    ).toThrow("not allowed");
    expect(() =>
        pluginInstallTestInternals.resolveArchiveEntryPath(pluginsRoot, "C:/evil.txt"),
    ).toThrow("not allowed");
});

test("artifact rejects missing declared main or style files", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                manifest: {
                    main: "dist/missing.js",
                },
            }),
        ),
    ).rejects.toThrow("main file does not exist");

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                manifest: {
                    main: "/etc/passwd",
                },
            }),
        ),
    ).rejects.toThrow("Downloaded plugin main file path is not a safe relative path");

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                manifest: {
                    styles: ["dist/missing.css"],
                },
            }),
        ),
    ).rejects.toThrow("style file 'dist/missing.css' does not exist");
});

test("failed install after backup restores the previous plugin", async () => {
    const pluginsRoot = await tempRoot();

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                files: {
                    "plugin.json": JSON.stringify(baseManifest({ version: "2.0.0" })),
                    "dist/index.js": "export function activate() {}",
                    "smileychat-install.json/blocked.txt": "blocks metadata write",
                },
            }),
        ),
    ).rejects.toThrow();

    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "1.0.0" });
});

test("oversized files are rejected before writing and staging is cleaned", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                files: {
                    "plugin.json": JSON.stringify(baseManifest()),
                    "dist/index.js": Buffer.alloc(10 * 1024 * 1024 + 1),
                },
            }),
        ),
    ).rejects.toThrow("exceeds 10 MB");

    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);
    await expect(readdir(join(pluginsRoot, ".installing"))).resolves.toEqual([]);
});

test("manifests normalize capability declarations in both accepted forms", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "embedding-provider", {
        id: "embedding-provider",
        name: "Embedding Provider",
        provides: ["embeddings@1", { id: "acme.sql", version: 2 }],
    });
    await writePluginFolder(root, "embedding-user", {
        id: "embedding-user",
        name: "Embedding User",
        requires: [
            "embeddings@1",
            { capability: "acme.gpu", version: 3, optional: true },
        ],
    });

    const records = await readUserPluginRecords(root);
    const provider = records.find(
        (record) => record.manifest.id === "embedding-provider",
    );
    const user = records.find((record) => record.manifest.id === "embedding-user");

    expect(provider?.manifest.provides).toEqual([
        { id: "embeddings", version: 1 },
        { id: "acme.sql", version: 2 },
    ]);
    expect(provider?.manifest.requires).toBeUndefined();
    expect(user?.manifest.requires).toEqual([
        { capability: "embeddings", version: 1, optional: false },
        { capability: "acme.gpu", version: 3, optional: true },
    ]);
    expect(user?.manifest.provides).toBeUndefined();
    expect(provider?.compatibilityError).toBeUndefined();
    expect(user?.compatibilityError).toBeUndefined();
});

test("a malformed capability declaration becomes a compatibility error", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "bad-capabilities", {
        id: "bad-capabilities",
        name: "Bad Capabilities",
        requires: "embeddings",
    });

    const [record] = await readUserPluginRecords(root);

    expect(record?.manifest.requires).toBeUndefined();
    expect(record?.compatibilityError).toContain(
        "Bad Capabilities declares invalid capabilities",
    );
    expect(record?.compatibilityError).toContain('"requires" must be a list');
});

test("registry entries expose capability declarations and reject malformed ones", () => {
    const normalize = pluginInstallTestInternals.normalizePluginRegistry;
    const entry = normalize({
        version: 1,
        plugins: [
            registryEntryWith("embedding-provider", {
                provides: ["embeddings@1"],
                requires: [{ capability: "acme.gpu", version: 2, optional: true }],
            }),
        ],
    }).plugins[0];

    expect(entry.provides).toEqual([{ id: "embeddings", version: 1 }]);
    expect(entry.requires).toEqual([
        { capability: "acme.gpu", version: 2, optional: true },
    ]);

    expect(() =>
        normalize({
            version: 1,
            plugins: [
                registryEntryWith("bad-version", {
                    requires: [{ capability: "acme.gpu", version: "1" }],
                }),
            ],
        }),
    ).toThrow("invalid capability declarations");
    expect(() =>
        normalize({
            version: 1,
            plugins: [registryEntryWith("bad-id", { provides: ["Not a capability"] })],
        }),
    ).toThrow("invalid capability declarations");
});

test("enabling a plugin with an unmet hard requirement is refused with 409", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "embedding-provider", {
        id: "embedding-provider",
        name: "Embedding Provider",
        enabled: false,
        provides: ["embeddings@1"],
    });
    await writePluginFolder(root, "embedding-user", {
        id: "embedding-user",
        name: "Embedding User",
        enabled: false,
        requires: ["embeddings@1"],
    });

    const refused = await updatePluginEnabled("embedding-user", true, {
        pluginsRoot: root,
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
        error: "Needs embeddings@1. Enable Embedding Provider.",
        code: "requirements-unmet",
        unmet: [
            {
                capability: "embeddings",
                version: 1,
                state: "provider-disabled",
                providers: [{ id: "embedding-provider", name: "Embedding Provider" }],
            },
        ],
    });
    expect((await manifestOf(root, "embedding-user")).enabled).toBe(false);

    expect(
        (await updatePluginEnabled("embedding-provider", true, { pluginsRoot: root }))
            .status,
    ).toBe(200);

    const enabled = await updatePluginEnabled("embedding-user", true, {
        pluginsRoot: root,
    });

    expect(enabled.status).toBe(200);
    expect((await enabled.json()).cascadeDisabled).toEqual([]);
    expect((await manifestOf(root, "embedding-user")).enabled).toBe(true);
});

test("a soft requirement never blocks enabling", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "soft-user", {
        id: "soft-user",
        name: "Soft User",
        requires: [{ capability: "embeddings", version: 1, optional: true }],
    });

    const response = await updatePluginEnabled("soft-user", true, { pluginsRoot: root });

    expect(response.status).toBe(200);
    expect((await manifestOf(root, "soft-user")).enabled).toBe(true);
});

test("disabling a provider also disables the plugins that need it", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "base", {
        id: "base",
        name: "Base",
        provides: ["embeddings@1"],
    });
    await writePluginFolder(root, "mid", {
        id: "mid",
        name: "Mid",
        requires: ["embeddings@1"],
        provides: ["acme.mid@1"],
    });
    await writePluginFolder(root, "leaf", {
        id: "leaf",
        name: "Leaf",
        requires: ["acme.mid@1"],
    });

    const response = await updatePluginEnabled("base", false, { pluginsRoot: root });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    // Dependents of the dependents go too, and each is really written.
    expect(body.cascadeDisabled).toEqual(["mid", "leaf"]);

    for (const folder of ["base", "mid", "leaf"]) {
        expect((await manifestOf(root, folder)).enabled).toBe(false);
    }
});

test("installing a registry plugin resolves its capability requirements first", async () => {
    const root = await tempRoot();
    const registry = testRegistry([
        registryEntryWith("embedding-provider", {
            name: "Embedding Provider",
            provides: ["embeddings@1"],
        }),
        registryEntryWith("embedding-user", {
            name: "Embedding User",
            requires: ["embeddings@1"],
        }),
    ]);
    const downloads: string[] = [];
    const download = async (artifactUrl: string) => {
        downloads.push(artifactUrl);
        return pluginZipFor(
            artifactUrl.includes("embedding-provider")
                ? "embedding-provider"
                : "embedding-user",
        );
    };
    const install = (withRequirements?: boolean) =>
        installVerifiedPlugin(
            {
                pluginId: "embedding-user",
                ...(withRequirements ? { withRequirements } : {}),
            },
            {},
            {
                downloadArtifact: download,
                loadRegistry: async () => registry,
                pluginsRoot: root,
            },
        );

    const refused = await install();

    expect(refused.status).toBe(409);
    // The requirements are checked before the target artifact is fetched.
    expect(downloads).toEqual([]);
    expect(await refused.json()).toEqual({
        error: "Embedding User needs embeddings@1. Install embedding-provider first.",
        code: "requirements-missing",
        install: ["embedding-provider"],
        enable: [],
        unresolved: [],
    });

    const response = await install(true);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.installedRequirements).toEqual(["embedding-provider"]);
    expect(body.enabledRequirements).toEqual([]);
    // Provider first, then the plugin that needs it.
    expect(downloads).toEqual([
        "https://example.com/embedding-provider.zip",
        "https://example.com/embedding-user.zip",
    ]);
    expect((await manifestOf(root, "embedding-provider")).id).toBe("embedding-provider");
    expect((await manifestOf(root, "embedding-user")).id).toBe("embedding-user");
});

test("an install that enables an installed provider reports it", async () => {
    const root = await tempRoot();

    await writePluginFolder(root, "embedding-provider", {
        id: "embedding-provider",
        name: "Embedding Provider",
        enabled: false,
        provides: ["embeddings@1"],
    });

    const registry = testRegistry([
        registryEntryWith("embedding-provider", { provides: ["embeddings@1"] }),
        registryEntryWith("embedding-user", { requires: ["embeddings@1"] }),
    ]);
    const downloads: string[] = [];
    const download = async (artifactUrl: string) => {
        downloads.push(artifactUrl);
        return pluginZipFor("embedding-user");
    };

    const response = await installVerifiedPlugin(
        { pluginId: "embedding-user", withRequirements: true },
        {},
        {
            downloadArtifact: download,
            loadRegistry: async () => registry,
            pluginsRoot: root,
        },
    );
    const body = await response.json();

    expect(body.ok).toBe(true);
    expect(body.installedRequirements).toEqual([]);
    expect(body.enabledRequirements).toEqual(["embedding-provider"]);
    expect((await manifestOf(root, "embedding-provider")).enabled).toBe(true);
    // Only the target was downloaded.
    expect(downloads).toEqual(["https://example.com/embedding-user.zip"]);
});

test("an unresolved requirement refuses the install even when asked to resolve", async () => {
    const root = await tempRoot();
    const registry = testRegistry([
        registryEntryWith("gpu-user", { requires: ["acme.gpu@1"] }),
    ]);
    const downloads: string[] = [];

    const response = await installVerifiedPlugin(
        { pluginId: "gpu-user", withRequirements: true },
        {},
        {
            downloadArtifact: async (artifactUrl: string) => {
                downloads.push(artifactUrl);
                return pluginZipFor("gpu-user");
            },
            loadRegistry: async () => registry,
            pluginsRoot: root,
        },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
        error: "gpu-user needs acme.gpu@1. No installed or listed plugin provides acme.gpu@1.",
        code: "requirements-missing",
        install: [],
        enable: [],
        unresolved: [{ capability: "acme.gpu", version: 1, optional: false }],
    });
    expect(downloads).toEqual([]);
    expect(await Bun.file(join(root, "gpu-user")).exists()).toBe(false);
});

test("updating a plugin resolves the new version's requirements", async () => {
    const root = await tempRoot();
    const grantsPath = join(await tempRoot(), "settings", "plugin-grants.json");
    const v1Registry = testRegistry([
        registryEntryWith("memory-plugin", {
            name: "Memory",
            artifact: { url: "https://example.com/memory-plugin-1.0.0.zip" },
        }),
    ]);
    const v2Registry = testRegistry([
        registryEntryWith("memory-plugin", {
            name: "Memory",
            version: "2.0.0",
            artifact: { url: "https://example.com/memory-plugin-2.0.0.zip" },
            requires: ["embeddings@1"],
        }),
        registryEntryWith("embedding-provider", {
            name: "Embedding Provider",
            provides: ["embeddings@1"],
        }),
    ]);
    const downloads: string[] = [];
    const download = async (artifactUrl: string) => {
        downloads.push(artifactUrl);

        if (artifactUrl.includes("embedding-provider")) {
            return pluginZipFor("embedding-provider");
        }

        return pluginZipFor("memory-plugin", {
            version: artifactUrl.includes("2.0.0") ? "2.0.0" : "1.0.0",
        });
    };

    await installVerifiedPlugin(
        { pluginId: "memory-plugin" },
        {},
        {
            downloadArtifact: download,
            grantsPath,
            loadRegistry: async () => v1Registry,
            pluginsRoot: root,
        },
    );
    downloads.length = 0;

    const refused = await updateInstalledPlugin(
        "memory-plugin",
        {},
        {
            downloadArtifact: download,
            grantsPath,
            loadRegistry: async () => v2Registry,
            pluginsRoot: root,
        },
    );

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
        code: "requirements-missing",
        install: ["embedding-provider"],
    });
    expect(downloads).toEqual([]);
    expect((await manifestOf(root, "memory-plugin")).version).toBe("1.0.0");

    const response = await updateInstalledPlugin(
        "memory-plugin",
        { withRequirements: true },
        {
            downloadArtifact: download,
            grantsPath,
            loadRegistry: async () => v2Registry,
            pluginsRoot: root,
        },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.installedRequirements).toEqual(["embedding-provider"]);
    expect(downloads).toEqual([
        "https://example.com/embedding-provider.zip",
        "https://example.com/memory-plugin-2.0.0.zip",
    ]);
    expect((await manifestOf(root, "memory-plugin")).version).toBe("2.0.0");
});

test("registry artifacts cannot require more capabilities than the entry lists", async () => {
    const pluginsRoot = await tempRoot();
    const install = (
        manifestRequires: unknown,
        entryRequires: PluginCapabilityRequirement[],
    ) =>
        pluginInstallTestInternals.installPluginArtifact(
            pluginZipFor("example-plugin", {
                manifest: { requires: manifestRequires },
            }),
            {
                expectedPluginId: "example-plugin",
                pluginsRoot,
                source: {
                    source: "registry",
                    pluginId: "example-plugin",
                    artifactUrl: "https://example.com/example-plugin.zip",
                    requires: entryRequires,
                },
            },
        );

    // A hard requirement where the entry listed a soft one is an escalation.
    await expect(
        install(
            ["embeddings@1"],
            [{ capability: "embeddings", version: 1, optional: true }],
        ),
    ).rejects.toThrow(
        "does not list these capability requirements: embeddings@1 (listed optional)",
    );

    await expect(
        install(
            ["acme.gpu@1"],
            [{ capability: "embeddings", version: 1, optional: true }],
        ),
    ).rejects.toThrow("acme.gpu@1 (not listed)");

    await expect(
        install(
            ["acme.gpu@2"],
            [{ capability: "acme.gpu", version: 1, optional: false }],
        ),
    ).rejects.toThrow("acme.gpu@2 (listed as @1)");

    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);

    // A soft requirement the entry listed is accepted and installs cleanly.
    const response = await install(
        [{ capability: "embeddings", version: 1, optional: true }],
        [{ capability: "embeddings", version: 1, optional: true }],
    );

    expect(response.status).toBe(200);
});

test("a manual artifact reports requirements after staging and replaces nothing", async () => {
    const pluginsRoot = await tempRoot();
    Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS = "true";

    const response = await pluginInstallTestInternals.installPluginArtifact(
        pluginZipFor("example-plugin", {
            manifest: { requires: ["embeddings@1"] },
        }),
        {
            pluginsRoot,
            source: {
                source: "manual-artifact",
                artifactUrl: "https://example.com/example-plugin.zip",
                unverified: true,
            },
        },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
        code: "requirements-missing",
        install: [],
        enable: [],
        unresolved: [{ capability: "embeddings", version: 1, optional: false }],
    });
    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);
    await expect(readdir(join(pluginsRoot, ".installing"))).resolves.toEqual([]);
});

test("a manual artifact can pull its requirements from the registry", async () => {
    const pluginsRoot = await tempRoot();
    Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS = "true";
    const registry = testRegistry([
        registryEntryWith("embedding-provider", { provides: ["embeddings@1"] }),
    ]);
    const downloads: string[] = [];

    const response = await installVerifiedPlugin(
        {
            artifactUrl: "https://example.com/manual-plugin.zip",
            withRequirements: true,
        },
        {},
        {
            downloadArtifact: async (artifactUrl: string) => {
                downloads.push(artifactUrl);
                return artifactUrl.includes("embedding-provider")
                    ? pluginZipFor("embedding-provider", {
                          manifest: { provides: ["embeddings@1"] },
                      })
                    : pluginZipFor("example-plugin", {
                          manifest: { requires: ["embeddings@1"] },
                      });
            },
            loadRegistry: async () => registry,
            pluginsRoot,
        },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.installedRequirements).toEqual(["embedding-provider"]);
    expect((await manifestOf(pluginsRoot, "example-plugin")).id).toBe("example-plugin");
});

function registryEntry(patch: Record<string, unknown> = {}) {
    return {
        id: "example-plugin",
        name: "Example Plugin",
        version: "1.0.0",
        category: "tools",
        status: "verified",
        artifact: { url: "https://example.com/example-plugin.zip" },
        ...patch,
    };
}

function registryEntryWith(
    pluginId: string,
    patch: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        id: pluginId,
        name: pluginId,
        version: "1.0.0",
        category: "tools",
        status: "verified",
        artifact: { url: `https://example.com/${pluginId}.zip` },
        ...patch,
    };
}

/** The registry loader hands out normalized entries, so the fixture does too. */
function testRegistry(plugins: Array<Record<string, unknown>>): PluginRegistry {
    return pluginInstallTestInternals.normalizePluginRegistry({
        version: 1,
        plugins,
    });
}

async function writePluginFolder(
    root: string,
    folderName: string,
    manifest: Record<string, unknown>,
) {
    await Bun.write(
        join(root, folderName, "plugin.json"),
        JSON.stringify({
            version: "1.0.0",
            main: "dist/index.js",
            category: "tools",
            ...manifest,
        }),
    );
}

async function manifestOf(root: string, folderName: string) {
    return (await Bun.file(join(root, folderName, "plugin.json")).json()) as Record<
        string,
        unknown
    >;
}

function pluginZipFor(
    pluginId: string,
    options: { version?: string; manifest?: Record<string, unknown> } = {},
) {
    const zip = new AdmZip();

    zip.addFile(
        "plugin.json",
        Buffer.from(
            JSON.stringify({
                id: pluginId,
                name: pluginId,
                version: options.version ?? "1.0.0",
                main: "dist/index.js",
                category: "tools",
                ...(options.manifest ?? {}),
            }),
        ),
    );
    zip.addFile("dist/index.js", Buffer.from("export function activate() {}"));

    return zip.toBuffer();
}

function baseManifest(patch: Record<string, unknown> = {}) {
    return {
        id: "example-plugin",
        name: "Example Plugin",
        version: "1.0.0",
        main: "dist/index.js",
        category: "tools",
        ...patch,
    };
}

function pluginZip(
    options: {
        files?: Record<string, string | Buffer>;
        manifest?: Record<string, unknown>;
        version?: string;
    } = {},
) {
    const zip = new AdmZip();
    const manifest = baseManifest({
        version: options.version ?? "1.0.0",
        ...(options.manifest ?? {}),
    });
    const files = options.files ?? {
        "plugin.json": JSON.stringify(manifest),
        "dist/index.js": "export function activate() {}",
    };

    for (const [path, content] of Object.entries(files)) {
        zip.addFile(path, Buffer.isBuffer(content) ? content : Buffer.from(content));
    }

    return zip.toBuffer();
}

async function installZip(
    pluginsRoot: string,
    zip: Uint8Array,
    sourcePatch: { permissions?: string[] } = {},
) {
    return pluginInstallTestInternals.installPluginArtifact(zip, {
        expectedPluginId: "example-plugin",
        pluginsRoot,
        source: { ...registrySource("example-plugin"), ...sourcePatch },
    });
}

function registrySource(pluginId: string) {
    return {
        source: "registry" as const,
        pluginId,
        artifactUrl: `https://example.com/${pluginId}.zip`,
    };
}

async function tempRoot() {
    const root = await mkdtemp(join(tmpdir(), "smileychat-plugin-test-"));
    tempRoots.push(root);
    return root;
}

test("servePluginAsset rejects path traversal attempts and malformed encoding", async () => {
    const resDotDot = await servePluginAsset(
        new URL("http://localhost:4173/plugins/%2e%2e/settings/connection-secrets.json"),
    );
    expect(resDotDot.status).toBe(404);

    const resSlash = await servePluginAsset(
        new URL("http://localhost:4173/plugins/..%2F../.env"),
    );
    expect(resSlash.status).toBe(404);

    const resAssetTraversal = await servePluginAsset(
        new URL("http://localhost:4173/plugins/some-plugin/..%2Fsecret.txt"),
    );
    expect(resAssetTraversal.status).toBe(404);

    const resMalformed = await servePluginAsset(
        new URL("http://localhost:4173/plugins/%zz/file.txt"),
    );
    expect(resMalformed.status).toBe(404);

    const resNul = await servePluginAsset(
        new URL("http://localhost:4173/plugins/some-plugin/%00x"),
    );
    expect(resNul.status).toBe(404);

    const resNulFolder = await servePluginAsset(
        new URL("http://localhost:4173/plugins/%00/file.txt"),
    );
    expect(resNulFolder.status).toBe(404);

    const resEmpty = await servePluginAsset(new URL("http://localhost:4173/plugins/"));
    expect(resEmpty.status).toBe(404);
});

test("registry entries may declare apiVersion and minAppVersion", () => {
    const registry = pluginInstallTestInternals.normalizePluginRegistry({
        version: 1,
        plugins: [
            {
                id: "example-plugin",
                name: "Example Plugin",
                version: "1.0.0",
                category: "tools",
                status: "verified",
                apiVersion: PLUGIN_API_VERSION,
                minAppVersion: "0.0.1",
                artifact: {
                    url: "https://example.com/releases/example-plugin-1.0.0.zip",
                },
            },
        ],
    });

    expect(registry.plugins[0].apiVersion).toBe(PLUGIN_API_VERSION);
    expect(registry.plugins[0].minAppVersion).toBe("0.0.1");
});

test("registry rejects malformed compatibility fields", () => {
    const entry = {
        id: "example-plugin",
        name: "Example Plugin",
        version: "1.0.0",
        category: "tools",
        status: "verified",
        artifact: { url: "https://example.com/releases/example-plugin-1.0.0.zip" },
    };

    for (const apiVersion of ["2", 0, 1.5]) {
        expect(() =>
            pluginInstallTestInternals.normalizePluginRegistry({
                version: 1,
                plugins: [{ ...entry, apiVersion }],
            }),
        ).toThrow("apiVersion must be a whole number of 1 or higher");
    }

    for (const minAppVersion of ["", "next", 1.2]) {
        expect(() =>
            pluginInstallTestInternals.normalizePluginRegistry({
                version: 1,
                plugins: [{ ...entry, minAppVersion }],
            }),
        ).toThrow("minAppVersion must be a version such as 1.2.0");
    }
});

test("registry compatibility is refused before the artifact download", () => {
    expect(() =>
        pluginInstallTestInternals.assertInstallSourceCompatibility({
            source: "registry",
            pluginId: "future-plugin",
            artifactUrl: "https://example.com/future-plugin.zip",
            apiVersion: PLUGIN_API_VERSION + 1,
        }),
    ).toThrow("targets plugin API");

    expect(() =>
        pluginInstallTestInternals.assertInstallSourceCompatibility({
            source: "registry",
            pluginId: "newer-app-plugin",
            artifactUrl: "https://example.com/newer-app-plugin.zip",
            minAppVersion: "999.0.0",
        }),
    ).toThrow(`needs SmileyChat 999.0.0 or newer. This is SmileyChat ${APP_VERSION}.`);

    expect(() =>
        pluginInstallTestInternals.assertInstallSourceCompatibility({
            source: "registry",
            pluginId: "compatible-plugin",
            artifactUrl: "https://example.com/compatible-plugin.zip",
            apiVersion: PLUGIN_API_VERSION,
            minAppVersion: APP_VERSION,
        }),
    ).not.toThrow();
});

test("installer refuses a plugin built for a newer plugin API", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({ manifest: { apiVersion: PLUGIN_API_VERSION + 1 } }),
        ),
    ).rejects.toThrow("targets plugin API");

    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).exists(),
    ).toBe(false);
});

test("installer refuses an artifact that needs a newer app version", async () => {
    const pluginsRoot = await tempRoot();

    await expect(
        installZip(pluginsRoot, pluginZip({ manifest: { minAppVersion: "999.0.0" } })),
    ).rejects.toThrow("needs SmileyChat 999.0.0 or newer");

    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).exists(),
    ).toBe(false);
});

test("a rejected incompatible update keeps the installed plugin folder", async () => {
    const pluginsRoot = await tempRoot();

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));

    await expect(
        installZip(
            pluginsRoot,
            pluginZip({
                version: "2.0.0",
                manifest: { apiVersion: PLUGIN_API_VERSION + 1 },
            }),
        ),
    ).rejects.toThrow("targets plugin API");

    const manifest = await Bun.file(
        join(pluginsRoot, "example-plugin", "plugin.json"),
    ).json();

    expect(manifest.version).toBe("1.0.0");
});

test("installer accepts a manifest that declares the supported contract", async () => {
    const pluginsRoot = await tempRoot();

    const response = await installZip(
        pluginsRoot,
        pluginZip({ manifest: { apiVersion: PLUGIN_API_VERSION } }),
    );
    const body = await response.json();

    expect(body.ok).toBe(true);
    expect(body.plugin.apiVersion).toBe(PLUGIN_API_VERSION);
    expect(body.plugin.compatibilityError).toBeUndefined();
});

test("a server module must be a safe, packaged file inside the plugin folder", async () => {
    const pluginsRoot = await tempRoot();
    const withServerModule = (serverMain: string) =>
        pluginZip({
            files: {
                "plugin.json": JSON.stringify(
                    baseManifest({ serverMain, permissions: ["server:process"] }),
                ),
                "dist/index.js": "export function activate() {}",
                "server.js": "export function activate() {}",
            },
        });

    await expect(
        installZip(pluginsRoot, withServerModule("../outside.js")),
    ).rejects.toThrow("not a safe relative path");
    await expect(
        installZip(pluginsRoot, withServerModule("/etc/outside.js")),
    ).rejects.toThrow("not a safe relative path");
    await expect(
        installZip(pluginsRoot, withServerModule("C:/outside.js")),
    ).rejects.toThrow("not a safe relative path");
    await expect(
        installZip(pluginsRoot, withServerModule("server/missing.js")),
    ).rejects.toThrow("does not exist");

    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);
});

test("an artifact with a server module must declare server:process", async () => {
    const pluginsRoot = await tempRoot();
    const files = {
        // No permissions at all: the module would run code the user never
        // consented to.
        "plugin.json": JSON.stringify(baseManifest({ serverMain: "server.js" })),
        "dist/index.js": "export function activate() {}",
        "server.js": "export function activate() {}",
    };

    await expect(installZip(pluginsRoot, pluginZip({ files }))).rejects.toThrow(
        "must declare the server:process permission",
    );
    expect(await Bun.file(join(pluginsRoot, "example-plugin")).exists()).toBe(false);

    const response = await installZip(
        pluginsRoot,
        pluginZip({
            files: {
                "plugin.json": JSON.stringify(
                    baseManifest({
                        serverMain: "./server/main.js",
                        permissions: ["server:process"],
                    }),
                ),
                "dist/index.js": "export function activate() {}",
                "server/main.js": "export function activate() {}",
            },
        }),
    );
    const body = await response.json();

    expect(body.ok).toBe(true);
    // `./` is normalized like `main` and `styles`.
    expect(body.plugin.serverMain).toBe("server/main.js");
});

test("replacing a plugin that holds server:process needs privileged access", async () => {
    const pluginsRoot = await tempRoot();
    const grantsRoot = await tempRoot();
    const grantsPath = join(grantsRoot, "settings", "plugin-grants.json");

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));
    await writePluginPermissionGrant(
        "example-plugin",
        { permissions: ["server:process"] },
        {
            readManifests: async () => [
                { id: "example-plugin", permissions: ["server:process"] },
            ],
            pathname: grantsPath,
        },
    );

    const update = (privileged?: boolean) =>
        pluginInstallTestInternals.installPluginArtifact(
            pluginZip({ version: "2.0.0" }),
            {
                expectedPluginId: "example-plugin",
                grantsPath,
                pluginsRoot,
                privileged,
                source: registrySource("example-plugin"),
            },
        );

    await expect(update(false)).rejects.toThrow("requires privileged access");
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "1.0.0" });

    const response = await update(true);

    expect((await response.json()).ok).toBe(true);
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "2.0.0" });
});

test("a non-privileged update is refused before anything is downloaded", async () => {
    const pluginsRoot = await tempRoot();
    const grantsRoot = await tempRoot();
    const grantsPath = join(grantsRoot, "settings", "plugin-grants.json");
    const downloads: string[] = [];

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));
    // A manual artifact keeps the registry lookup out of the way, so this test
    // observes only the download it is meant to observe.
    await Bun.write(
        join(pluginsRoot, "example-plugin", "smileychat-install.json"),
        JSON.stringify({
            source: "manual-artifact",
            pluginId: "example-plugin",
            artifactUrl: "https://example.com/example-plugin.zip",
            unverified: true,
            installedAt: new Date().toISOString(),
        }),
    );
    Bun.env.SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS = "true";
    await writePluginPermissionGrant(
        "example-plugin",
        { permissions: ["server:process"] },
        {
            readManifests: async () => [
                { id: "example-plugin", permissions: ["server:process"] },
            ],
            pathname: grantsPath,
        },
    );

    const download = async (artifactUrl: string) => {
        downloads.push(artifactUrl);
        return pluginZip({ version: "2.0.0" });
    };

    await expect(
        updateInstalledPlugin(
            "example-plugin",
            { privileged: false },
            { downloadArtifact: download, grantsPath, pluginsRoot },
        ),
    ).rejects.toThrow("requires privileged access");

    // The gate ran before the artifact download: a remote client cannot make
    // this server fetch code it is not allowed to install.
    expect(downloads).toEqual([]);
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "1.0.0" });

    // Cleared for this client, the same call downloads once and replaces.
    const response = await updateInstalledPlugin(
        "example-plugin",
        { privileged: true },
        { downloadArtifact: download, grantsPath, pluginsRoot },
    );

    expect(downloads).toHaveLength(1);
    expect((await response.json()).ok).toBe(true);
    expect(
        await Bun.file(join(pluginsRoot, "example-plugin", "plugin.json")).json(),
    ).toMatchObject({ version: "2.0.0" });
});

test("a plugin without the server grant updates without privileged access", async () => {
    const pluginsRoot = await tempRoot();
    const grantsRoot = await tempRoot();
    const grantsPath = join(grantsRoot, "settings", "plugin-grants.json");

    await installZip(pluginsRoot, pluginZip({ version: "1.0.0" }));
    await writePluginPermissionGrant(
        "example-plugin",
        { permissions: ["connections:secrets"] },
        {
            readManifests: async () => [
                { id: "example-plugin", permissions: ["connections:secrets"] },
            ],
            pathname: grantsPath,
        },
    );

    const response = await pluginInstallTestInternals.installPluginArtifact(
        pluginZip({ version: "2.0.0" }),
        {
            expectedPluginId: "example-plugin",
            grantsPath,
            pluginsRoot,
            source: registrySource("example-plugin"),
        },
    );

    expect((await response.json()).ok).toBe(true);
});
