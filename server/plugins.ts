import AdmZip from "adm-zip";
import { Glob } from "bun";
import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import {
    basename,
    dirname,
    extname,
    isAbsolute,
    join,
    normalize,
    relative,
    resolve,
} from "node:path";

import {
    CORE_PLUGIN_IDS,
    getCorePluginCatalogEntry,
} from "#frontend/lib/plugins/core-catalog";
import { APP_VERSION } from "#frontend/lib/app-version";
import {
    PLUGIN_CATEGORIES,
    type PluginCategory,
    type PluginManifest,
} from "#frontend/lib/plugins/types";
import { pluginCompatibilityError } from "#frontend/lib/plugins/compatibility";
import {
    cascadeDisableSet,
    describeUnmetRequirement,
    parseCapabilityDeclarations,
    resolveRequirements,
    unmetHardRequirements,
    type CapabilityNode,
    type PluginCapabilityProvision,
    type PluginCapabilityRequirement,
    type RegistryCapabilityEntry,
    type RequirementResolution,
    type RequirementStatus,
} from "#frontend/lib/plugins/capabilities";
import {
    getMovedCorePlugin,
    legacyDataFolderCandidates,
    MOVED_CORE_PLUGINS,
} from "#frontend/lib/plugins/moved-plugins";
import { isValidVersion } from "#frontend/lib/plugins/version";

import {
    getPluginArtifactAllowedHostnames,
    getPluginRegistryAllowedHostnames,
    getPluginRegistryUrl,
    isUnverifiedPluginsAllowed,
    isPluginsOutboundFetchAllowed,
} from "./config/runtime-config";
import { BadRequestError, HttpError, json, writeJsonAtomic } from "./http";
import { coreExtensionsDataDir, pluginsDir } from "./paths";
import { pluginHasGrant } from "./plugin-grants";
import { getPluginServerStatus, stopPluginServer } from "./plugin-server-runtime";
import { safeFetch } from "./security/safe-fetch";
import { logger, type LogLevel } from "./logger";

const PLUGIN_INSTALL_MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const PLUGIN_REGISTRY_MAX_PERMISSIONS = 32;
const PLUGIN_REGISTRY_MAX_PERMISSION_LENGTH = 64;
const PLUGIN_INSTALL_MAX_EXTRACTED_FILE_BYTES = 10 * 1024 * 1024;
const PLUGIN_INSTALL_MAX_EXTRACTED_TOTAL_BYTES = 50 * 1024 * 1024;
const PLUGIN_INSTALL_MAX_ARCHIVE_ENTRIES = 1000;
const PLUGIN_REGISTRY_MAX_BYTES = 2 * 1024 * 1024;
const PLUGIN_FETCH_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const PLUGIN_FETCH_MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const PLUGIN_FETCH_ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BLOCKED_PLUGIN_FETCH_REQUEST_HEADERS = new Set([
    "connection",
    "content-length",
    "cookie",
    "host",
    "origin",
    "proxy-authenticate",
    "proxy-authorization",
    "referer",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-user",
    "set-cookie",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-smileychat-csrf",
    "x-smileychat-csrf-magic",
]);
const BLOCKED_PLUGIN_FETCH_RESPONSE_HEADERS = new Set([
    "connection",
    "content-encoding",
    "content-length",
    "set-cookie",
    "transfer-encoding",
]);

type RegistryPluginStatus = "official" | "verified";

export type RegistryPlugin = {
    id: string;
    name: string;
    description?: string;
    version: string;
    author?: string;
    category: PluginCategory;
    status: RegistryPluginStatus;
    repository?: string;
    /**
     * Optional https icon shown in the Store before the artifact is installed.
     * The manifest inside the ZIP cannot be read pre-install, so the registry
     * carries its own URL.
     */
    icon?: string;
    permissions?: string[];
    /** Plugin API contract the listed artifact was built against. */
    apiVersion?: number;
    /** Oldest SmileyChat release that can run the listed artifact. */
    minAppVersion?: string;
    /** Capabilities the listed artifact registers; the Store can show them pre-install. */
    provides?: PluginCapabilityProvision[];
    /** Capabilities the listed artifact needs; install can resolve them in advance. */
    requires?: PluginCapabilityRequirement[];
    artifact: { url: string };
};

export type PluginRegistry = {
    version: 1;
    plugins: RegistryPlugin[];
};

type PluginInstallSource =
    | {
          source: "registry";
          pluginId: string;
          artifactUrl: string;
          repository?: string;
          /** Registry-declared permission allowlist for the artifact. */
          permissions?: string[];
          /** Registry-declared plugin API contract for the listed artifact. */
          apiVersion?: number;
          /** Registry-declared minimum app version for the listed artifact. */
          minAppVersion?: string;
          /** Registry-declared capability requirements for the listed artifact. */
          requires?: PluginCapabilityRequirement[];
      }
    | {
          source: "manual-artifact";
          artifactUrl: string;
          unverified: true;
      };

type PluginInstallMetadata = PluginInstallSource & {
    installedAt: string;
};

type InstallArtifactOptions = {
    expectedPluginId?: string;
    pluginsRoot?: string;
    source: PluginInstallSource;
    /**
     * Whether the request passed the privileged-access gate. Replacing code
     * that already holds `server:process` requires it.
     */
    privileged?: boolean;
    /** Override the grants file for tests. */
    grantsPath?: string;
    /** Let the installer fetch and enable missing capability providers. */
    withRequirements?: boolean;
    /** Test seam: the registry lookup the requirement resolver needs. */
    loadRegistry?: typeof loadPluginRegistry;
    /** Test seam: artifact downloads while installing providers. */
    downloadArtifact?: typeof downloadArtifact;
};

export type UserPluginRecord = {
    folderName: string;
    pluginRoot: string;
    manifest: PluginManifest;
    /** Manifest as read from disk, kept for compatibility diagnostics. */
    rawManifest: unknown;
    /**
     * Why this plugin cannot run in the current app build. A local folder can
     * predate the app build that loads it, so the reason travels with the
     * record instead of disappearing into a silent skip.
     */
    compatibilityError?: string;
};

/**
 * Normalized manifests of every plugin folder in `pluginsRoot`, together with
 * the folder each one lives in.
 *
 * Shared by `readPluginManifests` and the server-module sync: the sync needs
 * the folder to start `serverMain`, and both need the same normalization.
 */
export async function readUserPluginRecords(
    pluginsRoot: string = pluginsDir,
): Promise<UserPluginRecord[]> {
    await mkdir(pluginsRoot, { recursive: true });

    const records: UserPluginRecord[] = [];
    const glob = new Glob("*/plugin.json");

    for await (const manifestFile of glob.scan(pluginsRoot)) {
        const folderName = dirname(manifestFile);
        const manifestPath = join(pluginsRoot, manifestFile);
        const file = Bun.file(manifestPath);

        if (!(await file.exists())) {
            continue;
        }

        try {
            const rawManifest = await file.json();
            const manifest = normalizePluginManifest(rawManifest, folderName);

            if (!manifest) {
                continue;
            }

            records.push({
                folderName,
                pluginRoot: join(pluginsRoot, folderName),
                manifest,
                rawManifest,
                compatibilityError: pluginCompatibilityError(
                    compatibilityInput(manifest, rawManifest),
                    APP_VERSION,
                ),
            });
        } catch (error) {
            logger.warn("plugins", "Could not load plugin manifest", {
                path: manifestPath,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return records;
}

export async function readPluginManifests(
    pluginsRoot: string = pluginsDir,
): Promise<PluginManifest[]> {
    const startedAt = Date.now();
    const coreManifests = await readCorePluginManifests();
    const records = await readUserPluginRecords(pluginsRoot);

    const manifests: PluginManifest[] = [...coreManifests];

    for (const { folderName, pluginRoot, manifest, compatibilityError } of records) {
        const cacheKey = await pluginCacheKey(pluginRoot, manifest);
        const record = {
            ...manifest,
            source: "user",
            entryUrl: pluginAssetUrl(folderName, manifest.main, cacheKey),
            iconUrl: manifest.icon
                ? pluginAssetUrl(folderName, manifest.icon, cacheKey)
                : undefined,
            styleUrls: (manifest.styles ?? []).map((style) =>
                pluginAssetUrl(folderName, style, cacheKey),
            ),
            install: await readPluginInstallMetadata(pluginRoot),
            compatibilityError,
        } as PluginManifest;

        await applyPluginServerStatus(record, pluginRoot);
        manifests.push(record);
    }

    logger.debug("plugins", "Discovered plugin manifests", {
        core: coreManifests.length,
        user: manifests.length - coreManifests.length,
        durationMs: Date.now() - startedAt,
        plugins: manifests.map((manifest) => manifest.id).join(","),
    });

    return manifests;
}

/** `CapabilityNode` for one discovered manifest, compatibility included. */
function capabilityNodeOf(
    manifest: PluginManifest,
    compatibilityError?: string,
): CapabilityNode {
    return {
        id: manifest.id,
        name: manifest.name,
        enabled: manifest.enabled !== false,
        compatibilityError,
        provides: manifest.provides,
        requires: manifest.requires,
    };
}

/**
 * Every discovered plugin — bundled core extensions and user folders — as a
 * capability node, so enable gating, cascade disabling and the server-module
 * sync all answer the same question about the same set.
 */
export async function readPluginCapabilityNodes(
    pluginsRoot: string = pluginsDir,
): Promise<CapabilityNode[]> {
    const coreManifests = await readCorePluginManifests();
    const records = await readUserPluginRecords(pluginsRoot);

    return [
        ...coreManifests.map((manifest) => capabilityNodeOf(manifest)),
        ...records.map(({ manifest, compatibilityError }) =>
            capabilityNodeOf(manifest, compatibilityError),
        ),
    ];
}

/**
 * Adds `serverStatus` to a discovered manifest.
 *
 * A plugin whose `serverMain` cannot be trusted (unsafe path, missing file, or
 * no `server:process` in the manifest) stays listed so its browser half still
 * loads, but the module is dropped and the status says why: a plugin the user
 * can see but that silently never runs would be worse than an error.
 */
async function applyPluginServerStatus(manifest: PluginManifest, pluginRoot: string) {
    if (!manifest.serverMain) {
        return;
    }

    const entry = await resolvePluginServerEntry(pluginRoot, manifest.serverMain);
    const permissionError = manifest.permissions?.includes("server:process")
        ? undefined
        : SERVER_PROCESS_PERMISSION_ERROR;

    if (entry.ok && !permissionError) {
        const status = getPluginServerStatus(manifest.id);

        manifest.serverStatus = {
            state: status.state,
            ...(status.error ? { error: status.error } : {}),
            ...(status.lastRequestError
                ? { lastRequestError: status.lastRequestError }
                : {}),
        };
        return;
    }

    delete manifest.serverMain;
    manifest.serverStatus = {
        state: "error",
        error: entry.ok ? (permissionError as string) : entry.error,
    };
}

const SERVER_PROCESS_PERMISSION_ERROR =
    "Plugins with a server module must declare the server:process permission in plugin.json.";

export type PluginServerEntry =
    | {
          ok: true;
          serverMain: string;
          path: string;
          mtimeMs: number;
          size: number;
      }
    | { ok: false; error: string };

/**
 * Validates a `serverMain` path against the plugin folder it belongs to.
 *
 * The rules are the ones `main` and `styles` use: relative only, no drive, no
 * backslashes, no `.`/`..`/empty segments, and the result must stay inside the
 * folder. The signature inputs (mtime and size of the entry file) travel along
 * so the sync can decide whether a running server still matches the files.
 */
export async function resolvePluginServerEntry(
    pluginRoot: string,
    serverMain: string,
): Promise<PluginServerEntry> {
    const normalized = normalizeManifestRelativePath(serverMain.trim());

    try {
        validateManifestRelativePath(normalized, "Plugin server module path");
    } catch {
        return {
            ok: false,
            error: `Plugin server module "${serverMain}" is not a safe relative path inside the plugin folder.`,
        };
    }

    const entryPath = resolve(pluginRoot, ...normalized.split("/"));

    if (!isSafeChild(pluginRoot, entryPath)) {
        return {
            ok: false,
            error: `Plugin server module "${normalized}" is outside the plugin folder.`,
        };
    }

    const stats = await stat(entryPath).catch(() => null);

    if (!stats?.isFile()) {
        return {
            ok: false,
            error: `Plugin server module "${normalized}" does not exist in the plugin folder.`,
        };
    }

    return {
        ok: true,
        serverMain: normalized,
        path: entryPath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
    };
}

export async function logPluginTelemetry(pluginId: string, body: unknown) {
    if (pluginId !== "runtime" && !CORE_PLUGIN_IDS.has(pluginId)) {
        const manifests = await readPluginManifests();
        if (!manifests.some((manifest) => manifest.id === pluginId)) {
            return json({ error: "Plugin not found." }, 404);
        }
    }
    const entries = normalizePluginTelemetryEntries(body);
    if (!entries) {
        return json({ error: "Invalid plugin log payload." }, 400);
    }

    for (const entry of entries) {
        logger[entry.level](
            "plugins",
            `[${pluginId}] ${entry.message}`,
            entry.detail
                ? { ...entry.detail, clientTelemetry: true }
                : { clientTelemetry: true },
        );
    }

    return json({ ok: true, accepted: entries.length });
}

type PluginTelemetryEntry = {
    level: Exclude<LogLevel, "trace">;
    message: string;
    detail?: Record<string, unknown>;
};

function normalizePluginTelemetryEntries(
    body: unknown,
): PluginTelemetryEntry[] | undefined {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return undefined;
    }

    const value = body as Record<string, unknown>;
    const rawEntries = Array.isArray(value.entries) ? value.entries : [value];

    if (rawEntries.length === 0 || rawEntries.length > 32) {
        return undefined;
    }

    const entries = rawEntries.map(normalizePluginTelemetryEntry);
    return entries.every((entry): entry is PluginTelemetryEntry => Boolean(entry))
        ? entries
        : undefined;
}

function normalizePluginTelemetryEntry(value: unknown): PluginTelemetryEntry | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }

    const entry = value as Record<string, unknown>;
    const level = entry.level;
    const message =
        typeof entry.message === "string" ? entry.message.trim().slice(0, 2048) : "";

    if (!message || !["debug", "info", "warn", "error"].includes(String(level))) {
        return undefined;
    }

    const detail =
        entry.detail && typeof entry.detail === "object" && !Array.isArray(entry.detail)
            ? Object.fromEntries(
                  Object.entries(entry.detail as Record<string, unknown>)
                      .slice(0, 30)
                      .map(([key, item]) => [
                          key.slice(0, 80),
                          typeof item === "string" ? item.slice(0, 512) : item,
                      ]),
              )
            : undefined;

    return {
        level: level as PluginTelemetryEntry["level"],
        message,
        ...(detail ? { detail } : {}),
    };
}

export async function readPluginRegistry() {
    const registry = await loadPluginRegistry();
    return json({
        ...registry,
        allowManualArtifactInstall: isUnverifiedPluginsAllowed(),
    });
}

async function loadPluginRegistry() {
    const registryUrl = getPluginRegistryUrl();
    const registryAllowedHostnames = getPluginRegistryAllowedHostnames();
    const response = await safeFetch(registryUrl, {
        maxResponseBytes: PLUGIN_REGISTRY_MAX_BYTES,
        policy: {
            allowedHostnames: registryAllowedHostnames,
            allowedProtocols: ["https:"],
        },
    });

    if (!response.ok) {
        throw new HttpError(
            502,
            `Plugin registry fetch failed: ${response.status} ${response.statusText}`,
        );
    }

    const bytes = await readResponseBytes(
        response,
        PLUGIN_REGISTRY_MAX_BYTES,
        registryUrl,
    );

    try {
        return normalizePluginRegistry(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (error) {
        if (error instanceof HttpError) {
            throw error;
        }
        throw new HttpError(502, "Plugin registry returned invalid JSON.");
    }
}

export type PluginInstallOptions = {
    /** True only when the request cleared the privileged-access gate. */
    privileged?: boolean;
    /** Install/enable the hard requirements the plugin declares. */
    withRequirements?: boolean;
};

/**
 * Seams the routes never use: tests need the registry and the artifact
 * download to be observable, and the plugins root to stay in a temp folder.
 */
export type PluginInstallDependencies = {
    downloadArtifact?: typeof downloadArtifact;
    loadRegistry?: typeof loadPluginRegistry;
    pluginsRoot?: string;
    grantsPath?: string;
};

/** Registry entries as capability nodes, compatibility included. */
function registryCapabilityNodes(registry: PluginRegistry): RegistryCapabilityEntry[] {
    return registry.plugins.map((entry) => ({
        id: entry.id,
        name: entry.name,
        provides: entry.provides,
        requires: entry.requires,
        status: entry.status,
        compatibilityError: pluginCompatibilityError(
            {
                id: entry.id,
                name: entry.name,
                apiVersion: entry.apiVersion,
                minAppVersion: entry.minAppVersion,
                provides: entry.provides,
                requires: entry.requires,
            },
            APP_VERSION,
        ),
    }));
}

function registryCapabilityNode(entry: RegistryPlugin): RegistryCapabilityEntry {
    return registryCapabilityNodes({ version: 1, plugins: [entry] })[0];
}

function readWithRequirements(body: unknown) {
    return Boolean(
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).withRequirements === true,
    );
}

/** One line explaining why an install cannot go ahead as asked. */
function requirementsSentence(
    label: string,
    requirements: readonly PluginCapabilityRequirement[],
    resolution: RequirementResolution,
) {
    const needed = [
        ...new Set(
            requirements.map(
                (requirement) => `${requirement.capability}@${requirement.version}`,
            ),
        ),
    ].join(", ");

    if (resolution.unresolved.length > 0) {
        const missing = resolution.unresolved
            .map((requirement) => `${requirement.capability}@${requirement.version}`)
            .join(", ");

        return `${label} needs ${needed}. No installed or listed plugin provides ${missing}.`;
    }

    const steps: string[] = [];

    if (resolution.install.length > 0) {
        steps.push(`install ${resolution.install.join(", ")}`);
    }

    if (resolution.enable.length > 0) {
        steps.push(`enable ${resolution.enable.join(", ")}`);
    }

    return `${label} needs ${needed}. ${steps.join(" and ").replace(/^./, (first) => first.toUpperCase())} first.`;
}

/** The 409 the Store turns into an "install these too" offer. */
function requirementsMissingResponse(
    label: string,
    requirements: readonly PluginCapabilityRequirement[],
    resolution: RequirementResolution,
) {
    return json(
        {
            error: requirementsSentence(label, requirements, resolution),
            code: "requirements-missing",
            install: resolution.install,
            enable: resolution.enable,
            unresolved: resolution.unresolved.map(
                ({ capability, version, optional }) => ({
                    capability,
                    version,
                    optional,
                }),
            ),
        },
        409,
    );
}

function registryInstallSource(entry: RegistryPlugin): PluginInstallSource {
    return {
        source: "registry",
        pluginId: entry.id,
        artifactUrl: entry.artifact.url,
        repository: entry.repository,
        permissions: entry.permissions,
        apiVersion: entry.apiVersion,
        minAppVersion: entry.minAppVersion,
        requires: entry.requires,
    };
}

/**
 * Resolves what `target` needs against what is installed and what the registry
 * lists. `registry` is only read when the caller may act on it (a
 * `withRequirements` request or a pre-download check); a plain install still
 * reports exactly which providers it would need.
 */
async function planRequirements(
    target: CapabilityNode,
    pluginsRoot: string,
    registry: RegistryCapabilityEntry[],
): Promise<{
    unmet: RequirementStatus[];
    resolution: RequirementResolution;
}> {
    const installed = await readPluginCapabilityNodes(pluginsRoot);
    const unmet = unmetHardRequirements(target, installed);
    const resolution =
        unmet.length === 0
            ? { install: [], enable: [], unresolved: [] }
            : resolveRequirements(target, installed, registry);

    return { unmet, resolution };
}

/**
 * Installs registry plugins one after another, each through the normal
 * verified-install path (stop, staging, metadata, rename) and with the same
 * privileged flag the user's request carried.
 */
async function installRegistryPlugins(
    pluginIds: readonly string[],
    options: {
        privileged?: boolean;
        pluginsRoot: string;
        registry: PluginRegistry;
        loadRegistry?: typeof loadPluginRegistry;
        downloadArtifact?: typeof downloadArtifact;
    },
): Promise<string[]> {
    const download = options.downloadArtifact ?? downloadArtifact;
    const installed: string[] = [];

    for (const pluginId of pluginIds) {
        const entry = options.registry.plugins.find((plugin) => plugin.id === pluginId);

        if (!entry) {
            throw new BadRequestError(
                `Registry entry for required plugin "${pluginId}" disappeared.`,
            );
        }

        const source = registryInstallSource(entry);
        assertInstallSourceCompatibility(source);

        const bytes = await download(source.artifactUrl, {
            allowedHostnames: getPluginArtifactAllowedHostnames(),
            label: "Plugin artifact",
        });
        const response = await installPluginArtifact(bytes, {
            expectedPluginId: pluginId,
            pluginsRoot: options.pluginsRoot,
            privileged: options.privileged === true,
            source,
            ...(options.loadRegistry ? { loadRegistry: options.loadRegistry } : {}),
            ...(options.downloadArtifact
                ? { downloadArtifact: options.downloadArtifact }
                : {}),
        });

        if (response.status !== 200) {
            const body = (await response
                .clone()
                .json()
                .catch(() => ({}))) as { error?: unknown };
            const message =
                typeof body.error === "string"
                    ? body.error
                    : `Could not install required plugin "${pluginId}".`;

            throw new HttpError(response.status === 409 ? 409 : 502, message);
        }

        installed.push(pluginId);
    }

    return installed;
}

async function enablePlugins(
    pluginIds: readonly string[],
    pluginsRoot: string,
): Promise<string[]> {
    const enabled: string[] = [];

    for (const pluginId of pluginIds) {
        if (await setPluginEnabledState(pluginId, true, pluginsRoot)) {
            enabled.push(pluginId);
        }
    }

    return enabled;
}

/**
 * Switches dependents off when the plugin they need goes away. Disabling is
 * never refused and nothing is re-enabled automatically later: the user turns
 * a plugin back on, and the enable gate explains what is still missing.
 */
export async function disablePluginsForCascade(
    pluginIds: readonly string[],
    options: { pluginsRoot?: string } = {},
): Promise<string[]> {
    const pluginsRoot = options.pluginsRoot ?? pluginsDir;
    const disabled: string[] = [];

    for (const pluginId of pluginIds) {
        if (await setPluginEnabledState(pluginId, false, pluginsRoot)) {
            disabled.push(pluginId);
        }
    }

    return disabled;
}

/** Ids that stop being able to run if `pluginId` is disabled or removed. */
export async function pluginDependents(
    pluginId: string,
    pluginsRoot: string = pluginsDir,
): Promise<string[]> {
    return cascadeDisableSet(pluginId, await readPluginCapabilityNodes(pluginsRoot));
}

/** Writes one plugin's enable state the way a normal enable/disable does. */
async function setPluginEnabledState(
    pluginId: string,
    enabled: boolean,
    pluginsRoot: string,
): Promise<boolean> {
    if (CORE_PLUGIN_IDS.has(pluginId)) {
        const state = await readCorePluginState(pluginId);

        if (state.enabled === enabled) {
            return false;
        }

        await writeCorePluginEnabled(pluginId, enabled);
        return true;
    }

    const record = await findPluginById(pluginId, pluginsRoot);

    if (!record || record.source !== "user") {
        return false;
    }

    const manifest = (await Bun.file(record.manifestPath).json()) as Record<
        string,
        unknown
    >;

    if ((manifest.enabled !== false) === enabled) {
        return false;
    }

    await writeJsonAtomic(record.manifestPath, {
        ...manifest,
        // Preserve the original manifest state so the Default profile can restore it.
        defaultEnabled:
            typeof manifest.defaultEnabled === "boolean"
                ? manifest.defaultEnabled
                : manifest.enabled !== false,
        enabled,
    });

    return true;
}

/** Adds what an install pulled in, keeping any summary the installer made. */
async function addRequirementSummary(
    response: Response,
    installedRequirements: string[],
    enabledRequirements: string[],
) {
    if (response.status !== 200) {
        return response;
    }

    const body = (await response
        .clone()
        .json()
        .catch(() => null)) as Record<string, unknown> | null;

    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return response;
    }

    const merge = (key: string) =>
        Array.isArray(body[key])
            ? (body[key] as string[]).filter((id) => typeof id === "string")
            : [];

    return json({
        ...body,
        installedRequirements: [
            ...merge("installedRequirements"),
            ...installedRequirements,
        ],
        enabledRequirements: [...merge("enabledRequirements"), ...enabledRequirements],
    });
}

export async function installVerifiedPlugin(
    body: unknown,
    options: PluginInstallOptions = {},
    dependencies: PluginInstallDependencies = {},
) {
    const withRequirements =
        options.withRequirements === true || readWithRequirements(body);
    const pluginsRoot = dependencies.pluginsRoot ?? pluginsDir;
    const loadRegistry = dependencies.loadRegistry ?? loadPluginRegistry;
    const download = dependencies.downloadArtifact ?? downloadArtifact;
    const source = await resolveInstallSource(body, loadRegistry);
    assertInstallSourceCompatibility(source);

    let installedRequirements: string[] = [];
    let enabledRequirements: string[] = [];

    if (source.source === "registry") {
        const registry = await loadRegistry();
        const entry = registry.plugins.find((plugin) => plugin.id === source.pluginId);

        if (!entry) {
            throw new BadRequestError("Plugin is not listed in the verified registry.");
        }

        // The entry describes the artifact before download, so a plugin whose
        // requirements cannot be met is refused without spending bandwidth.
        const target = registryCapabilityNode(entry);
        const { unmet, resolution } = await planRequirements(
            target,
            pluginsRoot,
            registryCapabilityNodes(registry),
        );

        if (unmet.length > 0) {
            const requirements = unmet.map((status) => status.requirement);

            if (!withRequirements || resolution.unresolved.length > 0) {
                return requirementsMissingResponse(entry.name, requirements, resolution);
            }

            installedRequirements = await installRegistryPlugins(resolution.install, {
                privileged: options.privileged,
                pluginsRoot,
                registry,
                ...(dependencies.loadRegistry
                    ? { loadRegistry: dependencies.loadRegistry }
                    : {}),
                ...(dependencies.downloadArtifact
                    ? { downloadArtifact: dependencies.downloadArtifact }
                    : {}),
            });
            enabledRequirements = await enablePlugins(resolution.enable, pluginsRoot);
        }
    }

    const bytes = await download(source.artifactUrl, {
        allowedHostnames:
            source.source === "registry"
                ? getPluginArtifactAllowedHostnames()
                : undefined,
        label: "Plugin artifact",
    });
    const response = await installPluginArtifact(bytes, {
        expectedPluginId: source.source === "registry" ? source.pluginId : undefined,
        privileged: options.privileged === true,
        withRequirements,
        source,
        ...(dependencies.pluginsRoot ? { pluginsRoot: dependencies.pluginsRoot } : {}),
        ...(dependencies.grantsPath ? { grantsPath: dependencies.grantsPath } : {}),
        ...(dependencies.loadRegistry ? { loadRegistry: dependencies.loadRegistry } : {}),
        ...(dependencies.downloadArtifact
            ? { downloadArtifact: dependencies.downloadArtifact }
            : {}),
    });

    return withRequirements
        ? addRequirementSummary(response, installedRequirements, enabledRequirements)
        : response;
}

export async function updateInstalledPlugin(
    pluginId: string,
    options: PluginInstallOptions = {},
    dependencies: PluginInstallDependencies = {},
) {
    const safePluginId = safeSegment(pluginId);

    if (safePluginId !== pluginId || CORE_PLUGIN_IDS.has(pluginId)) {
        throw new BadRequestError("Plugin cannot be updated.");
    }

    const pluginsRoot = dependencies.pluginsRoot ?? pluginsDir;
    const installRoot = join(pluginsRoot, pluginId);
    const metadata = await readPluginInstallMetadata(installRoot);

    if (!metadata) {
        throw new BadRequestError("Plugin was not installed by SmileyChat.");
    }

    // This runs before the source is resolved and before the artifact is
    // downloaded: resolving a registry entry is already a request the client
    // caused, and an unauthorised client should not be able to make this server
    // fetch anything on its behalf. `installPluginArtifact` keeps its own copy
    // of the gate for installs over an existing id from other callers.
    await assertPluginReplacementAllowed(pluginId, {
        grantsPath: dependencies.grantsPath,
        privileged: options.privileged === true,
    });

    const loadRegistry = dependencies.loadRegistry ?? loadPluginRegistry;
    const withRequirements = options.withRequirements === true;
    let registry: PluginRegistry | undefined;
    let source: PluginInstallSource;

    if (metadata.source === "registry") {
        registry = await loadRegistry();
        const entry = registry.plugins.find((plugin) => plugin.id === pluginId);

        if (!entry) {
            throw new BadRequestError("Plugin is not listed in the verified registry.");
        }

        source = registryInstallSource(entry);
    } else {
        source = {
            source: "manual-artifact",
            artifactUrl: metadata.artifactUrl,
            unverified: true,
        };
    }

    if (source.source === "manual-artifact" && !isUnverifiedPluginsAllowed()) {
        throw new BadRequestError(
            "Manual plugin updates are disabled. Set SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS=true to update this plugin.",
        );
    }

    assertInstallSourceCompatibility(source);

    let installedRequirements: string[] = [];
    let enabledRequirements: string[] = [];

    // A new version can start needing a provider the old one did not; the
    // update gets the same check and resolution as a fresh install.
    if (source.source === "registry" && registry) {
        const entry = registry.plugins.find((plugin) => plugin.id === source.pluginId);

        if (!entry) {
            throw new BadRequestError("Plugin is not listed in the verified registry.");
        }

        const { unmet, resolution } = await planRequirements(
            registryCapabilityNode(entry),
            pluginsRoot,
            registryCapabilityNodes(registry),
        );

        if (unmet.length > 0) {
            const requirements = unmet.map((status) => status.requirement);

            if (!withRequirements || resolution.unresolved.length > 0) {
                return requirementsMissingResponse(entry.name, requirements, resolution);
            }

            installedRequirements = await installRegistryPlugins(resolution.install, {
                privileged: options.privileged,
                pluginsRoot,
                registry,
                ...(dependencies.loadRegistry
                    ? { loadRegistry: dependencies.loadRegistry }
                    : {}),
                ...(dependencies.downloadArtifact
                    ? { downloadArtifact: dependencies.downloadArtifact }
                    : {}),
            });
            enabledRequirements = await enablePlugins(resolution.enable, pluginsRoot);
        }
    }

    const download = dependencies.downloadArtifact ?? downloadArtifact;
    const bytes = await download(source.artifactUrl, {
        allowedHostnames:
            source.source === "registry"
                ? getPluginArtifactAllowedHostnames()
                : undefined,
        label: "Plugin artifact",
    });
    const response = await installPluginArtifact(bytes, {
        expectedPluginId: pluginId,
        privileged: options.privileged === true,
        withRequirements,
        source,
        ...(dependencies.grantsPath ? { grantsPath: dependencies.grantsPath } : {}),
        ...(dependencies.pluginsRoot ? { pluginsRoot: dependencies.pluginsRoot } : {}),
        ...(dependencies.loadRegistry ? { loadRegistry: dependencies.loadRegistry } : {}),
        ...(dependencies.downloadArtifact
            ? { downloadArtifact: dependencies.downloadArtifact }
            : {}),
    });

    return withRequirements
        ? addRequirementSummary(response, installedRequirements, enabledRequirements)
        : response;
}

async function resolveInstallSource(
    body: unknown,
    loadRegistry: typeof loadPluginRegistry = loadPluginRegistry,
): Promise<PluginInstallSource> {
    if (!body || typeof body !== "object") {
        throw new BadRequestError("Invalid plugin install request.");
    }

    const request = body as Record<string, unknown>;

    if (typeof request.pluginId === "string" && request.pluginId.trim()) {
        return latestRegistryInstallSource(request.pluginId.trim(), loadRegistry);
    }

    if (typeof request.artifactUrl === "string" && request.artifactUrl.trim()) {
        if (!isUnverifiedPluginsAllowed()) {
            throw new BadRequestError(
                "Manual plugin install is disabled. Set SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS=true to enable unverified artifact installs.",
            );
        }

        const artifactUrl = normalizeHttpsArtifactUrl(request.artifactUrl.trim());
        return { source: "manual-artifact", artifactUrl, unverified: true };
    }

    throw new BadRequestError("Plugin ID or artifact URL is required.");
}

async function latestRegistryInstallSource(
    pluginId: string,
    loadRegistry: typeof loadPluginRegistry = loadPluginRegistry,
): Promise<PluginInstallSource> {
    const registry = await loadRegistry();
    const registryPlugin = registry.plugins.find((plugin) => plugin.id === pluginId);

    if (!registryPlugin) {
        throw new BadRequestError("Plugin is not listed in the verified registry.");
    }

    if (CORE_PLUGIN_IDS.has(registryPlugin.id)) {
        throw new BadRequestError("Registry plugin ID collides with a core extension.");
    }

    return registryInstallSource(registryPlugin);
}

/**
 * The registry entry describes the artifact before it is downloaded, so an
 * incompatible plugin is refused without spending the user's bandwidth. The
 * manifest inside the ZIP is re-checked by `installPluginArtifact` because the
 * registry entry is only a claim.
 */
function assertInstallSourceCompatibility(source: PluginInstallSource) {
    if (source.source !== "registry") {
        return;
    }

    const reason = pluginCompatibilityError(
        {
            id: source.pluginId,
            apiVersion: source.apiVersion,
            minAppVersion: source.minAppVersion,
        },
        APP_VERSION,
    );

    if (reason) {
        throw new BadRequestError(reason);
    }
}

async function installPluginArtifact(bytes: Uint8Array, options: InstallArtifactOptions) {
    const pluginsRoot = options.pluginsRoot ?? pluginsDir;
    const installRoot = join(pluginsRoot, ".installing");
    const candidateId =
        options.expectedPluginId ?? pluginIdFromArtifactSource(options.source);
    const tempRoot = join(installRoot, `${safeSegment(candidateId)}-${Date.now()}`);
    const backupRoot = join(
        installRoot,
        `${safeSegment(candidateId)}-${Date.now()}-previous`,
    );
    let finalRoot = "";
    let backupCreated = false;
    let finalSwapped = false;

    await mkdir(tempRoot, { recursive: true });

    try {
        await extractPluginArchive(bytes, tempRoot);

        const manifestFile = Bun.file(join(tempRoot, "plugin.json"));

        if (!(await manifestFile.exists())) {
            throw new BadRequestError(
                "Plugin install payload is missing root plugin.json.",
            );
        }

        const rawManifest = await manifestFile.json();
        const manifest = normalizePluginManifest(rawManifest, "");

        if (!manifest) {
            throw new BadRequestError("Downloaded plugin manifest is invalid.");
        }

        if (
            !manifest.id ||
            manifest.id === "." ||
            manifest.id === ".." ||
            manifest.id !== safeSegment(manifest.id)
        ) {
            throw new BadRequestError(
                "Downloaded plugin manifest ID is missing or is not a safe folder name.",
            );
        }

        if (options.expectedPluginId && manifest.id !== options.expectedPluginId) {
            throw new BadRequestError(
                "Downloaded plugin manifest ID does not match expected ID.",
            );
        }

        if (CORE_PLUGIN_IDS.has(manifest.id)) {
            throw new BadRequestError(
                "Plugin manifest ID collides with a core extension.",
            );
        }

        assertRegistryPluginPermissions(manifest, options.source);
        assertRegistryPluginRequirements(manifest, options.source);

        // A plugin built for a newer contract would activate against an API it
        // does not know. Refuse before the existing folder is touched.
        const compatibilityError = pluginCompatibilityError(
            compatibilityInput(manifest, rawManifest),
            APP_VERSION,
        );

        if (compatibilityError) {
            throw new BadRequestError(compatibilityError);
        }

        // Replacing a plugin that already holds `server:process` swaps out code
        // the user approved to run on this machine, so it needs the same
        // privileged access as granting that permission in the first place.
        await assertPluginReplacementAllowed(manifest.id, {
            grantsPath: options.grantsPath,
            privileged: options.privileged === true,
        });

        await assertInstalledManifestFilesExist(tempRoot, manifest);

        // A manual artifact only reveals what it needs once unpacked. Nothing
        // on disk has been replaced yet, so answering 409 here is safe; with
        // `withRequirements` the providers are installed before the target.
        const requirementInstall = await prepareArtifactRequirements(
            manifest,
            pluginsRoot,
            options,
        );

        if (requirementInstall && "response" in requirementInstall) {
            await rm(tempRoot, { recursive: true, force: true });
            return requirementInstall.response;
        }

        finalRoot = join(pluginsRoot, manifest.id);

        // A running server module (or a child it spawned) keeps handles inside
        // the plugin folder; on Windows the rename below would then fail with
        // EPERM. Stop it and release its module copy before swapping folders.
        await stopPluginServer(manifest.id);

        if (await pathExists(finalRoot)) {
            await replacePluginFolder(finalRoot, backupRoot);
            backupCreated = true;
            await preserveExistingPluginData(backupRoot, tempRoot);
        }

        await writePluginInstallMetadata(tempRoot, options.source);
        await rename(tempRoot, finalRoot);
        finalSwapped = true;
        await adoptMovedCorePluginData(manifest.id, finalRoot);

        const cacheKey = await pluginCacheKey(finalRoot, manifest);
        const plugin = {
            ...manifest,
            source: "user",
            entryUrl: pluginAssetUrl(manifest.id, manifest.main, cacheKey),
            iconUrl: manifest.icon
                ? pluginAssetUrl(manifest.id, manifest.icon, cacheKey)
                : undefined,
            styleUrls: (manifest.styles ?? []).map((style) =>
                pluginAssetUrl(manifest.id, style, cacheKey),
            ),
            install: await readPluginInstallMetadata(finalRoot),
        };
        const plugins =
            pluginsRoot === pluginsDir
                ? await readPluginManifests()
                : [plugin as PluginManifest];

        if (!plugins.find((item) => item.id === manifest.id)) {
            throw new HttpError(500, "Plugin installed but could not be discovered.");
        }

        if (backupCreated) {
            await rm(backupRoot, { recursive: true, force: true }).catch((error) => {
                logger.warn(
                    "plugins",
                    `Could not remove plugin install backup ${backupRoot}`,
                    { error: error instanceof Error ? error.message : String(error) },
                );
            });
        }

        return json({
            ok: true,
            plugin,
            plugins,
            ...(requirementInstall
                ? {
                      installedRequirements: requirementInstall.installed,
                      enabledRequirements: requirementInstall.enabled,
                  }
                : {}),
        });
    } catch (error) {
        await rm(tempRoot, { recursive: true, force: true });
        if (backupCreated && finalRoot) {
            if (finalSwapped) {
                await rm(finalRoot, { recursive: true, force: true }).catch(
                    () => undefined,
                );
            }

            if (!(await pathExists(finalRoot))) {
                await rename(backupRoot, finalRoot).catch(() => undefined);
            }
        }
        throw error;
    }
}

/**
 * Installing over a plugin that already holds `server:process` replaces code
 * the user approved to run programs on this computer. A remote Basic-Auth
 * client must not be able to do that by uploading a new artifact, so the
 * install route passes whether it cleared the privileged gate.
 */
async function assertPluginReplacementAllowed(
    pluginId: string,
    options: { privileged: boolean; grantsPath?: string },
) {
    if (options.privileged) {
        return;
    }

    if (!(await pluginHasGrant(pluginId, "server:process", options.grantsPath))) {
        return;
    }

    throw new HttpError(
        403,
        `Updating "${pluginId}" replaces a plugin that can run programs on this computer. ` +
            "That requires privileged access from the computer running SmileyChat, or the admin secret.",
    );
}

/**
 * Registry entries may declare the permissions their artifact is reviewed for.
 * An artifact that asks for anything else is a bait-and-switch: refuse to install
 * before any existing plugin folder is touched. Entries without the field keep the
 * old permissive behavior and rely on the Store UI to warn the user.
 */
function assertRegistryPluginPermissions(
    manifest: PluginManifest,
    source: PluginInstallSource,
) {
    if (source.source !== "registry" || !source.permissions) {
        return;
    }

    const allowed = new Set(source.permissions);
    const undeclared = (manifest.permissions ?? []).filter(
        (permission) => !allowed.has(permission),
    );

    if (undeclared.length === 0) {
        return;
    }

    throw new BadRequestError(
        `Registry entry '${manifest.id}' does not list these permissions: ${[
            ...new Set(undeclared),
        ]
            .sort()
            .join(
                ", ",
            )}. Update the registry entry or publish an artifact that asks for fewer permissions.`,
    );
}

/**
 * The registry entry describes what its artifact needs before it is downloaded.
 * An artifact may not ask for a capability the entry did not list, for another
 * version, or turn a listed soft requirement into a hard one: that would be the
 * same bait-and-switch the permission check refuses. `provides` need not match.
 * An entry without `requires` lists none, so an artifact with a requirement is
 * refused until the registry entry names it.
 */
function assertRegistryPluginRequirements(
    manifest: PluginManifest,
    source: PluginInstallSource,
) {
    if (source.source !== "registry") {
        return;
    }

    // An entry that lists nothing promises nothing: unlike `permissions`, this
    // field has no legacy entries to stay compatible with.
    const listed = new Map(
        (source.requires ?? []).map((requirement) => [
            requirement.capability,
            requirement,
        ]),
    );
    const violations: string[] = [];

    for (const requirement of manifest.requires ?? []) {
        const entry = listed.get(requirement.capability);

        if (!entry) {
            violations.push(
                `${requirement.capability}@${requirement.version} (not listed)`,
            );
            continue;
        }

        if (entry.version !== requirement.version) {
            violations.push(
                `${requirement.capability}@${requirement.version} (listed as @${entry.version})`,
            );
            continue;
        }

        if (entry.optional === true && requirement.optional === false) {
            violations.push(
                `${requirement.capability}@${requirement.version} (listed optional)`,
            );
        }
    }

    if (violations.length === 0) {
        return;
    }

    throw new BadRequestError(
        `Registry entry '${manifest.id}' does not list these capability requirements: ${violations.join(
            ", ",
        )}. Update the registry entry or publish an artifact that asks for less.`,
    );
}

type ArtifactRequirementResult =
    | { response: Response }
    | { installed: string[]; enabled: string[] };

/**
 * Checks the unpacked manifest's hard requirements against what is installed.
 * Without `withRequirements` the install is refused with the ids it would need;
 * with it, the registry plugins are installed (in dependency order) and
 * installed-but-disabled providers are enabled before the target replaces
 * anything on disk.
 */
async function prepareArtifactRequirements(
    manifest: PluginManifest,
    pluginsRoot: string,
    options: InstallArtifactOptions,
): Promise<ArtifactRequirementResult | undefined> {
    if (!manifest.requires || manifest.requires.length === 0) {
        return undefined;
    }

    const target: CapabilityNode = {
        id: manifest.id,
        name: manifest.name,
        provides: manifest.provides,
        requires: manifest.requires,
    };
    const installed = await readPluginCapabilityNodes(pluginsRoot);
    const unmet = unmetHardRequirements(target, installed);

    if (unmet.length === 0) {
        return undefined;
    }

    let registry: PluginRegistry | undefined;

    if (options.withRequirements) {
        try {
            registry = await (options.loadRegistry ?? loadPluginRegistry)();
        } catch (error) {
            // A registry that cannot be read is not a reason to skip the check:
            // the install simply resolves nothing and reports what is missing.
            logger.warn(
                "plugins",
                "Could not load the plugin registry to resolve requirements",
                {
                    error: error instanceof Error ? error.message : String(error),
                },
            );
        }
    }

    const resolution = resolveRequirements(
        target,
        installed,
        registry ? registryCapabilityNodes(registry) : [],
    );
    const requirements = unmet.map((status) => status.requirement);

    if (!options.withRequirements || !registry || resolution.unresolved.length > 0) {
        return {
            response: requirementsMissingResponse(
                manifest.name,
                requirements,
                resolution,
            ),
        };
    }

    const installedRequirements = await installRegistryPlugins(resolution.install, {
        privileged: options.privileged,
        pluginsRoot,
        registry,
        ...(options.loadRegistry ? { loadRegistry: options.loadRegistry } : {}),
        ...(options.downloadArtifact
            ? { downloadArtifact: options.downloadArtifact }
            : {}),
    });
    const enabledRequirements = await enablePlugins(resolution.enable, pluginsRoot);

    // Providers may themselves have needed something the registry cannot give;
    // report it before the target is swapped in.
    const stillUnmet = unmetHardRequirements(
        target,
        await readPluginCapabilityNodes(pluginsRoot),
    );

    if (stillUnmet.length > 0) {
        return {
            response: requirementsMissingResponse(
                manifest.name,
                stillUnmet.map((status) => status.requirement),
                {
                    install: [],
                    enable: [],
                    unresolved: stillUnmet.map((status) => status.requirement),
                },
            ),
        };
    }

    return { installed: installedRequirements, enabled: enabledRequirements };
}

function normalizePluginRegistry(value: unknown): PluginRegistry {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(502, "Plugin registry must be an object.");
    }

    const registry = value as Record<string, unknown>;

    if (registry.version !== 1) {
        throw new HttpError(502, "Unsupported plugin registry version.");
    }

    if (!Array.isArray(registry.plugins)) {
        throw new HttpError(502, "Plugin registry plugins must be an array.");
    }

    return {
        version: 1,
        plugins: registry.plugins.map(normalizeRegistryPlugin),
    };
}

function normalizeRegistryPlugin(value: unknown): RegistryPlugin {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(502, "Plugin registry entry must be an object.");
    }

    const plugin = value as Record<string, unknown>;
    const id = registryString(plugin.id, "Registry plugin ID is required.");

    if (id !== safeSegment(id)) {
        throw new HttpError(502, `Registry plugin ID '${id}' is not a safe folder name.`);
    }

    const artifact = normalizeRegistryArtifact(plugin.artifact, id);

    const status = plugin.status;

    if (status !== "official" && status !== "verified") {
        throw new HttpError(502, `Registry plugin '${id}' has an invalid status.`);
    }

    return {
        id,
        name: registryString(plugin.name, `Registry plugin '${id}' needs a name.`),
        description:
            typeof plugin.description === "string" ? plugin.description : undefined,
        version: registryString(
            plugin.version,
            `Registry plugin '${id}' needs a version.`,
        ),
        author: typeof plugin.author === "string" ? plugin.author : undefined,
        category: normalizeRegistryCategory(plugin.category, id),
        status,
        repository:
            typeof plugin.repository === "string" && plugin.repository.trim()
                ? plugin.repository.trim()
                : undefined,
        icon: normalizeRegistryIcon(plugin.icon, id),
        permissions: normalizeRegistryPermissions(plugin.permissions, id),
        apiVersion: normalizeRegistryApiVersion(plugin.apiVersion, id),
        minAppVersion: normalizeRegistryMinAppVersion(plugin.minAppVersion, id),
        ...registryCapabilityDeclarations(
            { provides: plugin.provides, requires: plugin.requires },
            id,
        ),
        artifact,
    };
}

/**
 * Registry capability declarations use the same two forms as `plugin.json`.
 * Malformed values invalidate the entry, like any other bad registry field.
 */
function registryCapabilityDeclarations(
    raw: { provides?: unknown; requires?: unknown },
    pluginId: string,
) {
    const result = parseCapabilityDeclarations(raw);

    if (!result.ok) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' has invalid capability declarations: ${result.error}`,
        );
    }

    return {
        ...(result.provides.length > 0 ? { provides: result.provides } : {}),
        ...(result.requires.length > 0 ? { requires: result.requires } : {}),
    };
}

function normalizeRegistryApiVersion(value: unknown, pluginId: string) {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' apiVersion must be a whole number of 1 or higher.`,
        );
    }

    return value;
}

function normalizeRegistryMinAppVersion(value: unknown, pluginId: string) {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || !isValidVersion(value)) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' minAppVersion must be a version such as 1.2.0.`,
        );
    }

    return value;
}

/**
 * Registry icons are rendered by the browser, so only an https URL is allowed.
 * A data/relative/file URL would either be unreadable or a way to smuggle a
 * non-network scheme into an `<img>`.
 */
function normalizeRegistryIcon(value: unknown, pluginId: string) {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || !value.trim()) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' icon must be an https URL.`,
        );
    }

    let url: URL;

    try {
        url = new URL(value.trim());
    } catch {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' icon must be a valid https URL.`,
        );
    }

    if (url.protocol !== "https:" || url.username || url.password) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' icon must be a valid https URL.`,
        );
    }

    return url.toString();
}

function normalizeRegistryPermissions(value: unknown, pluginId: string) {
    if (value === undefined) {
        return undefined;
    }

    if (!Array.isArray(value)) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' permissions must be an array of strings.`,
        );
    }

    if (value.length > PLUGIN_REGISTRY_MAX_PERMISSIONS) {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' lists more than ${PLUGIN_REGISTRY_MAX_PERMISSIONS} permissions.`,
        );
    }

    const permissions = value.map((permission) => {
        if (typeof permission !== "string" || !permission.trim()) {
            throw new HttpError(
                502,
                `Registry plugin '${pluginId}' has an invalid permission entry.`,
            );
        }

        const trimmed = permission.trim();

        if (trimmed.length > PLUGIN_REGISTRY_MAX_PERMISSION_LENGTH) {
            throw new HttpError(
                502,
                `Registry plugin '${pluginId}' has a permission longer than ${PLUGIN_REGISTRY_MAX_PERMISSION_LENGTH} characters.`,
            );
        }

        return trimmed;
    });

    return [...new Set(permissions)];
}

function normalizeRegistryArtifact(value: unknown, pluginId: string) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new HttpError(502, `Registry plugin '${pluginId}' needs an artifact.`);
    }

    const artifact = value as Record<string, unknown>;
    const url = registryString(
        artifact.url,
        `Registry plugin '${pluginId}' artifact needs a URL.`,
    );

    try {
        const parsedUrl = new URL(url);

        if (
            parsedUrl.protocol !== "https:" ||
            !parsedUrl.pathname.toLowerCase().endsWith(".zip")
        ) {
            throw new Error("invalid artifact URL");
        }

        return { url: parsedUrl.toString() };
    } catch {
        throw new HttpError(
            502,
            `Registry plugin '${pluginId}' artifact URL must be an HTTPS ZIP URL.`,
        );
    }
}

function registryString(value: unknown, message: string) {
    if (typeof value !== "string" || !value.trim()) {
        throw new HttpError(502, message);
    }

    return value.trim();
}

async function downloadArtifact(
    artifactUrl: string,
    options: { allowedHostnames?: string[]; label: string },
) {
    const parsedUrl = new URL(artifactUrl);
    const response = await safeFetch(parsedUrl, {
        maxResponseBytes: PLUGIN_INSTALL_MAX_ARCHIVE_BYTES,
        policy: {
            allowedHostnames: options.allowedHostnames,
            allowedProtocols: ["https:"],
        },
    });

    if (!response.ok) {
        throw new HttpError(
            502,
            `${options.label} download failed: ${response.status} ${response.statusText}`,
        );
    }

    const bytes = await readResponseBytes(
        response,
        PLUGIN_INSTALL_MAX_ARCHIVE_BYTES,
        artifactUrl,
    );

    return bytes;
}

async function extractPluginArchive(bytes: Uint8Array, tempRoot: string) {
    let zip: AdmZip;

    try {
        zip = new AdmZip(Buffer.from(bytes));
    } catch {
        throw new HttpError(502, "Plugin archive is not a readable ZIP file.");
    }

    const entries = zip.getEntries();

    if (entries.length === 0) {
        throw new BadRequestError("Plugin archive is empty.");
    }

    if (entries.length > PLUGIN_INSTALL_MAX_ARCHIVE_ENTRIES) {
        throw new BadRequestError("Plugin archive contains too many files.");
    }

    let totalExtractedBytes = 0;

    for (const entry of entries) {
        const archivePath = normalizeArchiveEntryName(entry.entryName);

        if (!archivePath || shouldSkipArchiveEntry(archivePath)) {
            continue;
        }

        const targetPath = resolveArchiveEntryPath(tempRoot, archivePath);

        if (entry.isDirectory) {
            await mkdir(targetPath, { recursive: true });
            continue;
        }

        const entrySize = entry.header.size;

        if (entrySize > PLUGIN_INSTALL_MAX_EXTRACTED_FILE_BYTES) {
            throw new BadRequestError(
                `Plugin archive entry '${archivePath}' exceeds 10 MB.`,
            );
        }

        totalExtractedBytes += entrySize;

        if (totalExtractedBytes > PLUGIN_INSTALL_MAX_EXTRACTED_TOTAL_BYTES) {
            throw new BadRequestError("Plugin archive extracted payload exceeds 50 MB.");
        }

        const data = entry.getData();

        if (data.byteLength !== entrySize) {
            throw new BadRequestError(
                `Plugin archive entry '${archivePath}' has an invalid size.`,
            );
        }

        await mkdir(dirname(targetPath), { recursive: true });
        await Bun.write(targetPath, data);
    }
}

function normalizeArchiveEntryName(entryName: string) {
    if (entryName.startsWith("/") || entryName.includes("\\")) {
        throw new HttpError(502, `Plugin archive path '${entryName}' is not allowed.`);
    }

    const normalized = entryName;
    return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function shouldSkipArchiveEntry(archivePath: string) {
    return (
        archivePath === "__MACOSX" ||
        archivePath.startsWith("__MACOSX/") ||
        archivePath.endsWith("/.DS_Store") ||
        archivePath === ".DS_Store"
    );
}

function resolveArchiveEntryPath(root: string, archivePath: string) {
    validateArchiveEntryPath(archivePath);

    const targetPath = resolve(root, ...archivePath.split("/"));

    if (!isSafeChild(root, targetPath)) {
        throw new HttpError(
            502,
            `Plugin archive path '${archivePath}' escapes install root.`,
        );
    }

    return targetPath;
}

function validateArchiveEntryPath(archivePath: string) {
    if (
        !archivePath ||
        isAbsolute(archivePath) ||
        archivePath.includes("\\") ||
        /^[a-zA-Z]:/.test(archivePath)
    ) {
        throw new HttpError(502, `Plugin archive path '${archivePath}' is not allowed.`);
    }

    const segments = archivePath.split("/");

    if (
        segments.some(
            (segment) =>
                !segment ||
                segment === "." ||
                segment === ".." ||
                /^[a-zA-Z]:/.test(segment),
        )
    ) {
        throw new HttpError(502, `Plugin archive path '${archivePath}' is not allowed.`);
    }
}

async function assertInstalledManifestFilesExist(
    tempRoot: string,
    manifest: PluginManifest,
) {
    const mainPath = resolveManifestPath(
        tempRoot,
        manifest.main,
        "Downloaded plugin main file path",
    );

    if (!(await pathExists(mainPath))) {
        throw new BadRequestError("Downloaded plugin main file does not exist.");
    }

    for (const style of manifest.styles ?? []) {
        const stylePath = resolveManifestPath(
            tempRoot,
            style,
            `Downloaded plugin style file '${style}'`,
        );

        if (!(await pathExists(stylePath))) {
            throw new BadRequestError(
                `Downloaded plugin style file '${style}' does not exist.`,
            );
        }
    }

    if (manifest.serverMain) {
        const entry = await resolvePluginServerEntry(tempRoot, manifest.serverMain);

        if (!entry.ok) {
            throw new BadRequestError(entry.error);
        }

        // The module runs inside the Bun server, so install consent alone is not
        // enough: the artifact has to declare that power and the user grants it
        // separately before anything starts.
        if (!manifest.permissions?.includes("server:process")) {
            throw new BadRequestError(SERVER_PROCESS_PERMISSION_ERROR);
        }
    }
}

function resolveManifestPath(root: string, relativePath: string, label: string) {
    const manifestPath = normalizeManifestRelativePath(relativePath);
    validateManifestRelativePath(manifestPath, label);

    const resolvedPath = resolve(root, ...manifestPath.split("/"));

    if (!isSafeChild(root, resolvedPath)) {
        throw new BadRequestError(`${label} escapes install root.`);
    }

    return resolvedPath;
}

function normalizeManifestRelativePath(relativePath: string) {
    let normalized = relativePath.replace(/\\/g, "/");

    while (normalized.startsWith("./")) {
        normalized = normalized.slice(2);
    }

    return normalized;
}

function validateManifestRelativePath(manifestPath: string, label: string) {
    if (
        !manifestPath ||
        isAbsolute(manifestPath) ||
        manifestPath.includes("\\") ||
        /^[a-zA-Z]:/.test(manifestPath)
    ) {
        throw new BadRequestError(`${label} is not a safe relative path.`);
    }

    const segments = manifestPath.split("/");

    if (
        segments.some(
            (segment) =>
                !segment ||
                segment === "." ||
                segment === ".." ||
                /^[a-zA-Z]:/.test(segment),
        )
    ) {
        throw new BadRequestError(`${label} is not a safe relative path.`);
    }
}

function pluginAssetUrl(folderName: string, relativePath: string, cacheKey: string) {
    const path = normalizeManifestRelativePath(relativePath);
    const query = cacheKey ? `?v=${encodeURIComponent(cacheKey)}` : "";

    return `/plugins/${encodeURIComponent(folderName)}/${encodePath(path)}${query}`;
}

async function pluginCacheKey(root: string, manifest: PluginManifest) {
    const installMetadata = await readPluginInstallMetadata(root);

    if (installMetadata?.installedAt) {
        return installMetadata.installedAt;
    }

    const paths = ["plugin.json", manifest.main, ...(manifest.styles ?? [])];
    let newestMtime = 0;

    for (const relativePath of paths) {
        const normalizedPath = normalizeManifestRelativePath(relativePath);
        const candidate = resolve(root, ...normalizedPath.split("/"));

        if (!isSafeChild(root, candidate)) {
            continue;
        }

        try {
            const info = await stat(candidate);
            newestMtime = Math.max(newestMtime, info.mtimeMs);
        } catch {
            // Local dev plugins can be mid-edit. Install validation handles
            // missing packaged assets, so cache busting stays best effort here.
        }
    }

    return newestMtime > 0 ? String(Math.trunc(newestMtime)) : "";
}

/**
 * Ids of moved extensions that actually left something behind on this install.
 *
 * A fresh install never had these extensions bundled, so announcing them would
 * describe a loss that never happened. The data folder is the only evidence
 * that matters: it exists only after the user used the bundled extension.
 */
export async function readMovedCorePluginLegacyIds(
    legacyRoot = coreExtensionsDataDir,
): Promise<string[]> {
    const ids: string[] = [];

    for (const plugin of MOVED_CORE_PLUGINS) {
        for (const folder of legacyDataFolderCandidates(plugin.id)) {
            const dir = join(legacyRoot, folder);
            const entries = await readdir(dir, { withFileTypes: true }).catch(
                () => undefined,
            );

            if (
                entries?.some((entry) => entry.isFile() && entry.name.endsWith(".json"))
            ) {
                ids.push(plugin.id);
                break;
            }
        }
    }

    return ids;
}

/**
 * Copies the data a former bundled extension left behind into the installed
 * plugin's own `data/` folder.
 *
 * This is what makes the move invisible for someone who was already using the
 * extension: same plugin id, same storage keys, so summaries, pipelines and image
 * settings keep working after installing from the Store. `enabled.json` is
 * skipped because it is the app's enable state, not plugin data, and an existing
 * file always wins so a reinstall cannot roll settings back.
 */
async function adoptMovedCorePluginData(
    pluginId: string,
    finalRoot: string,
    legacyRoot = coreExtensionsDataDir,
) {
    if (!getMovedCorePlugin(pluginId)) {
        return;
    }

    const dataDir = join(finalRoot, "data");
    let copied = 0;

    for (const folder of legacyDataFolderCandidates(pluginId)) {
        const legacyDir = join(legacyRoot, folder);

        if (!(await pathExists(legacyDir))) {
            continue;
        }

        for (const file of await readdir(legacyDir, { withFileTypes: true })) {
            if (
                !file.isFile() ||
                !file.name.endsWith(".json") ||
                file.name === "enabled.json"
            ) {
                continue;
            }

            await mkdir(dataDir, { recursive: true });

            const target = join(dataDir, file.name);

            if (await pathExists(target)) {
                continue;
            }

            await cp(join(legacyDir, file.name), target);
            copied += 1;
        }
    }

    if (copied > 0) {
        logger.info(
            "plugins",
            `Adopted ${copied} data file(s) left by the bundled ${pluginId}`,
        );
    }
}

async function preserveExistingPluginData(finalRoot: string, tempRoot: string) {
    const dataPath = join(finalRoot, "data");

    if (!(await pathExists(dataPath))) {
        return;
    }

    const targetDataPath = join(tempRoot, "data");
    await rm(targetDataPath, { recursive: true, force: true });
    await cp(dataPath, targetDataPath, { recursive: true });
}

export async function readPluginInstallMetadata(
    pluginRoot: string,
): Promise<PluginInstallMetadata | undefined> {
    const file = Bun.file(join(pluginRoot, "smileychat-install.json"));

    if (!(await file.exists())) {
        return undefined;
    }

    try {
        return normalizePluginInstallMetadata(await file.json());
    } catch {
        return undefined;
    }
}

async function writePluginInstallMetadata(
    pluginRoot: string,
    source: PluginInstallSource,
) {
    const installSource =
        source.source === "registry"
            ? {
                  source: source.source,
                  pluginId: source.pluginId,
                  artifactUrl: source.artifactUrl,
                  ...(source.repository ? { repository: source.repository } : {}),
              }
            : source;

    await writeJsonAtomic(join(pluginRoot, "smileychat-install.json"), {
        ...installSource,
        installedAt: new Date().toISOString(),
    });
}

function normalizePluginInstallMetadata(
    value: unknown,
): PluginInstallMetadata | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }

    const metadata = value as Record<string, unknown>;
    const installedAt =
        typeof metadata.installedAt === "string"
            ? metadata.installedAt
            : new Date(0).toISOString();

    if (metadata.source === "registry") {
        const pluginId =
            typeof metadata.pluginId === "string" ? metadata.pluginId.trim() : "";
        const artifactUrl =
            typeof metadata.artifactUrl === "string" ? metadata.artifactUrl.trim() : "";

        if (!pluginId || !artifactUrl) {
            return undefined;
        }

        return {
            source: "registry",
            pluginId,
            artifactUrl,
            repository:
                typeof metadata.repository === "string" ? metadata.repository : undefined,
            installedAt,
        };
    }

    if (metadata.source === "manual-artifact") {
        const artifactUrl =
            typeof metadata.artifactUrl === "string" ? metadata.artifactUrl.trim() : "";

        if (!artifactUrl) {
            return undefined;
        }

        return {
            source: "manual-artifact",
            artifactUrl,
            installedAt,
            unverified: true,
        };
    }

    return undefined;
}

function pluginIdFromArtifactSource(source: PluginInstallSource) {
    if (source.source === "registry") {
        return source.pluginId;
    }

    const pathname = new URL(source.artifactUrl).pathname;
    return basename(pathname, ".zip") || "manual-plugin";
}

function normalizeHttpsArtifactUrl(
    value: string,
    message = "Artifact URL must be an HTTPS ZIP URL.",
) {
    let url: URL;

    try {
        url = new URL(value);
    } catch {
        throw new BadRequestError(message);
    }

    if (url.protocol !== "https:" || !url.pathname.toLowerCase().endsWith(".zip")) {
        throw new BadRequestError(message);
    }

    return url.toString();
}

export async function updatePluginEnabled(
    pluginId: string,
    enabled: unknown,
    dependencies: { pluginsRoot?: string } = {},
) {
    if (typeof enabled !== "boolean") {
        return json({ error: "Plugin enabled must be a boolean." }, 400);
    }

    const pluginsRoot = dependencies.pluginsRoot ?? pluginsDir;
    const pluginRecord = await findPluginById(pluginId, pluginsRoot);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    // A hard requirement has to hold before a plugin may run. Disabling is
    // always allowed — refusing to switch a plugin off is never the safe answer.
    if (enabled) {
        const nodes = await readPluginCapabilityNodes(pluginsRoot);
        const plugin = nodes.find((node) => node.id === pluginId);

        if (plugin) {
            const unmet = unmetHardRequirements(plugin, nodes);

            if (unmet.length > 0) {
                return json(
                    {
                        error: describeUnmetRequirement(unmet[0]),
                        code: "requirements-unmet",
                        unmet: unmet.map(({ requirement, state, providers }) => ({
                            capability: requirement.capability,
                            version: requirement.version,
                            state,
                            providers,
                        })),
                    },
                    409,
                );
            }
        }
    }

    // Turning a provider off strands the plugins that need it. They are
    // disabled with it (and stay that way until the user enables them again).
    const cascadeDisabled = enabled
        ? []
        : await disablePluginsForCascade(
              cascadeDisableSet(pluginId, await readPluginCapabilityNodes(pluginsRoot)),
              { pluginsRoot },
          );

    if (pluginRecord.source === "core") {
        const plugin = await writeCorePluginEnabled(pluginId, enabled);

        // Core plugins can own server-side resources in addition to their UI.
        // Stop MCP child processes immediately rather than leaving them alive
        // until the next server restart.
        if (pluginId === "smiley-mcp" && !enabled) {
            const { closeAll } = await import("./mcp");
            await closeAll();
        }

        return json({
            ok: true,
            plugin,
            plugins: await readPluginManifests(pluginsRoot),
            cascadeDisabled,
        });
    }

    const file = Bun.file(pluginRecord.manifestPath);
    const manifest = (await file.json()) as Record<string, unknown>;
    const nextManifest = {
        ...manifest,
        // Preserve the original manifest state so the Default profile can restore it.
        defaultEnabled:
            typeof manifest.defaultEnabled === "boolean"
                ? manifest.defaultEnabled
                : manifest.enabled !== false,
        enabled,
    };

    await writeJsonAtomic(pluginRecord.manifestPath, nextManifest);

    return json({
        ok: true,
        plugin: normalizePluginManifest(nextManifest, pluginRecord.folderName),
        plugins: await readPluginManifests(pluginsRoot),
        cascadeDisabled,
    });
}

export async function servePluginAsset(url: URL) {
    const parts = decodePathParts(url.pathname);

    if (!parts || parts.length < 2) {
        return new Response("Not found", { status: 404 });
    }

    const [pluginFolder, ...assetParts] = parts;

    // Validate pluginFolder is a valid single folder name (no dots/traversal)
    if (
        !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(pluginFolder) ||
        pluginFolder === "." ||
        pluginFolder === ".." ||
        pluginFolder.includes("/") ||
        pluginFolder.includes("\\")
    ) {
        return new Response("Not found", { status: 404 });
    }

    // Validate asset segments do not contain traversal or control/NUL characters
    if (
        assetParts.some(
            (part) =>
                part === "." ||
                part === ".." ||
                part.includes("/") ||
                part.includes("\\") ||
                part.includes("\0") ||
                /[\x00-\x1f\x7f]/.test(part),
        )
    ) {
        return new Response("Not found", { status: 404 });
    }

    const pluginRoot = normalize(join(pluginsDir, pluginFolder));

    if (!isSafeChild(pluginsDir, pluginRoot)) {
        return new Response("Not found", { status: 404 });
    }

    const requestedPath = normalize(join(pluginRoot, ...assetParts));

    if (!isSafeChild(pluginRoot, requestedPath)) {
        return new Response("Not found", { status: 404 });
    }

    const file = Bun.file(requestedPath);

    if (!(await file.exists())) {
        return new Response("Not found", { status: 404 });
    }

    return new Response(file);
}

/**
 * The plugin-relative path of a `/api/plugins/{id}/host/...` request.
 *
 * Percent-encoding is left untouched: the plugin's own handler decides how to
 * decode its path. Only what could climb out of the host prefix is refused, on
 * the raw segment and on its decoded form (`.`/`..`, backslashes, malformed
 * encoding).
 */
export function pluginHostRequestSubpath(
    pathname: string,
): { ok: true; subpath: string } | { ok: false; error: string } {
    // ["", "api", "plugins", "<id>", "host", ...rest]
    const segments = pathname.split("/").slice(5);

    if (!segments.length || (segments.length === 1 && segments[0] === "")) {
        return { ok: true, subpath: "/" };
    }

    for (const segment of segments) {
        if (segment.includes("\\")) {
            return {
                ok: false,
                error: 'Plugin host path cannot contain backslashes; use "/".',
            };
        }

        let decoded: string;

        try {
            decoded = decodeURIComponent(segment);
        } catch {
            return {
                ok: false,
                error: "Plugin host path contains malformed percent-encoding.",
            };
        }

        if (decoded.includes("\\")) {
            return {
                ok: false,
                error: 'Plugin host path cannot contain backslashes; use "/".',
            };
        }

        if (decoded === "." || decoded === "..") {
            return {
                ok: false,
                error: 'Plugin host path cannot contain "." or ".." segments.',
            };
        }
    }

    return { ok: true, subpath: `/${segments.join("/")}` };
}

/**
 * Whether a `/host` request comes from another site.
 *
 * `api()` only CSRF-checks unsafe methods, so without this a page open in the
 * user's browser could fire a cross-site `GET`/`HEAD` at a plugin's server
 * module and trigger whatever its handler does on a read. Browsers always send
 * `Sec-Fetch-Site` (`same-origin` for the app, including through the Vite dev
 * proxy, `none` for a direct navigation, `same-site` for a sibling origin,
 * `cross-site` for another site); scripts and non-browser clients send nothing,
 * which is why an absent header stays allowed.
 */
export function hostRequestIsCrossSite(headers: Headers): boolean {
    const site = headers.get("sec-fetch-site")?.trim().toLowerCase();

    if (!site) {
        return false;
    }

    return site !== "same-origin" && site !== "none";
}

export async function readPluginStorage(pluginId: string, key: string) {
    const pluginRecord = await findPluginById(pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    const path = pluginStoragePath(pluginRecord.folderName, key, pluginRecord.source);
    const file = Bun.file(path);

    if (await file.exists()) {
        return new Response(file);
    }

    if (pluginRecord.source === "core") {
        for (const legacyPath of legacyCorePluginStoragePaths(pluginId, key)) {
            const legacyFile = Bun.file(legacyPath);

            if (await legacyFile.exists()) {
                return new Response(legacyFile);
            }
        }
    }

    return json({ error: "Plugin storage key not found." }, 404);
}

export async function writePluginStorage(pluginId: string, key: string, value: unknown) {
    const pluginRecord = await findPluginById(pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    const folder = pluginDataDir(pluginRecord.folderName, pluginRecord.source);
    await mkdir(folder, { recursive: true });
    await writeJsonAtomic(
        pluginStoragePath(pluginRecord.folderName, key, pluginRecord.source),
        value,
    );
    return json({ ok: true });
}

export async function readPluginStorageSnapshot(pluginId: string) {
    const pluginRecord = await findPluginById(pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    const folder = pluginDataDir(pluginRecord.folderName, pluginRecord.source);
    const storage: Record<string, unknown> = {};

    try {
        const entries = await readdir(folder);

        for (const entry of entries) {
            if (extname(entry) !== ".json") {
                continue;
            }

            const key = basename(entry, ".json");
            const file = Bun.file(join(folder, entry));

            if (!(await file.exists())) {
                continue;
            }

            try {
                storage[key] = await file.json();
            } catch {
                // skip unreadable entries
            }
        }
    } catch {
        // directory doesn't exist yet — empty snapshot is fine
    }

    return json({ pluginId, storage });
}

export async function writePluginStorageSnapshot(pluginId: string, body: unknown) {
    const pluginRecord = await findPluginById(pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Body must be an object." }, 400);
    }

    const payload = body as Record<string, unknown>;
    const storage =
        payload.storage && typeof payload.storage === "object"
            ? (payload.storage as Record<string, unknown>)
            : payload;

    const folder = pluginDataDir(pluginRecord.folderName, pluginRecord.source);

    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });

    for (const [key, value] of Object.entries(storage)) {
        try {
            await writeJsonAtomic(
                pluginStoragePath(pluginRecord.folderName, key, pluginRecord.source),
                value,
            );
        } catch (error) {
            logger.warn(
                "plugins",
                `Could not restore plugin storage ${pluginId}/${key}`,
                { error: error instanceof Error ? error.message : String(error) },
            );
        }
    }

    return json({ ok: true });
}

export async function deletePluginStorage(pluginId: string, key: string) {
    const pluginRecord = await findPluginById(pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    await rm(pluginStoragePath(pluginRecord.folderName, key, pluginRecord.source), {
        force: true,
    });
    return json({ ok: true });
}

export async function proxyPluginFetch(body: unknown) {
    if (!isPluginsOutboundFetchAllowed()) {
        return json(
            {
                error: "Plugin outbound fetch is disabled. Set SMILEYCHAT_PLUGINS_ALLOW_OUTBOUND_FETCH=true in .env to enable it.",
            },
            403,
        );
    }

    const request = normalizePluginFetchRequest(body);
    const pluginRecord = await findPluginById(request.pluginId);

    if (!pluginRecord) {
        return json({ error: "Plugin not found." }, 404);
    }

    if (pluginRecord.manifest.enabled === false) {
        return json({ error: "Plugin is disabled." }, 403);
    }

    if (!pluginRecord.manifest.permissions?.includes("network:fetch")) {
        return json(
            { error: `${pluginRecord.manifest.name} needs "network:fetch" permission.` },
            403,
        );
    }

    const upstreamResponse = await safeFetch(request.url, {
        body: request.body,
        headers: request.headers,
        maxResponseBytes: request.maxResponseBytes,
        method: request.method,
        policy: {
            allowedProtocols: ["https:"],
            flagName: "SMILEYCHAT_PLUGINS_ALLOW_OUTBOUND_FETCH",
        },
    });
    const bytes = await readResponseBytes(
        upstreamResponse,
        request.maxResponseBytes,
        request.url,
    );

    return new Response(bytes, {
        headers: filterResponseHeaders(upstreamResponse.headers),
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
    });
}

async function findPluginById(pluginId: string, pluginsRoot: string = pluginsDir) {
    if (CORE_PLUGIN_IDS.has(pluginId)) {
        const manifest = await readCorePluginManifest(pluginId);
        return {
            folderName: safeSegment(pluginId),
            manifest,
            manifestPath: "",
            source: "core" as const,
        };
    }

    await mkdir(pluginsRoot, { recursive: true });

    const glob = new Glob("*/plugin.json");

    for await (const manifestFile of glob.scan(pluginsRoot)) {
        const folderName = dirname(manifestFile);
        const manifestPath = join(pluginsRoot, manifestFile);
        const file = Bun.file(manifestPath);

        if (!(await file.exists())) {
            continue;
        }

        try {
            const manifest = normalizePluginManifest(await file.json(), folderName);

            if (manifest?.id === pluginId) {
                return {
                    folderName,
                    manifest,
                    manifestPath,
                    source: "user" as const,
                };
            }
        } catch {
            // Invalid manifests are ignored by discovery and cannot be updated by id.
        }
    }

    return undefined;
}

function normalizePluginManifest(
    value: unknown,
    folderName: string,
): PluginManifest | undefined {
    if (!value || typeof value !== "object") {
        return undefined;
    }

    const manifest = value as Record<string, unknown>;
    const id = stringOrFallback(manifest.id, folderName);
    const name = stringOrFallback(manifest.name, id);
    const version = stringOrFallback(manifest.version, "0.0.0");
    const main = stringOrFallback(manifest.main, "dist/index.js");
    const styles = Array.isArray(manifest.styles)
        ? manifest.styles.filter((style): style is string => typeof style === "string")
        : [];
    const permissions = Array.isArray(manifest.permissions)
        ? manifest.permissions.filter(
              (permission): permission is string => typeof permission === "string",
          )
        : [];
    const icon =
        typeof manifest.icon === "string" && manifest.icon.trim()
            ? normalizeManifestRelativePath(manifest.icon.trim())
            : undefined;
    const apiVersion =
        typeof manifest.apiVersion === "number" &&
        Number.isSafeInteger(manifest.apiVersion) &&
        manifest.apiVersion >= 1
            ? manifest.apiVersion
            : undefined;
    const minAppVersion =
        typeof manifest.minAppVersion === "string" && manifest.minAppVersion.trim()
            ? manifest.minAppVersion.trim()
            : undefined;
    const serverMain =
        typeof manifest.serverMain === "string" && manifest.serverMain.trim()
            ? normalizeManifestRelativePath(manifest.serverMain.trim())
            : undefined;
    // Malformed declarations are not dropped here: `compatibilityInput` passes
    // the raw values through so the plugin reports why it cannot run instead of
    // silently losing a requirement.
    const capabilityDeclarations = parseCapabilityDeclarations({
        provides: manifest.provides,
        requires: manifest.requires,
    });

    return {
        id,
        name,
        version,
        description:
            typeof manifest.description === "string" ? manifest.description : undefined,
        main,
        styles,
        icon,
        ...(serverMain ? { serverMain } : {}),
        permissions,
        ...(capabilityDeclarations.ok && capabilityDeclarations.provides.length > 0
            ? { provides: capabilityDeclarations.provides }
            : {}),
        ...(capabilityDeclarations.ok && capabilityDeclarations.requires.length > 0
            ? { requires: capabilityDeclarations.requires }
            : {}),
        apiVersion,
        minAppVersion,
        defaultEnabled:
            typeof manifest.defaultEnabled === "boolean"
                ? manifest.defaultEnabled
                : manifest.enabled !== false,
        enabled: manifest.enabled !== false,
        category: normalizeCategory(manifest.category),
    };
}

/**
 * Compatibility is decided from the raw manifest so a malformed `apiVersion`,
 * `minAppVersion`, `provides` or `requires` is reported instead of being
 * dropped by normalization.
 */
function compatibilityInput(manifest: PluginManifest, rawManifest: unknown) {
    const raw =
        rawManifest && typeof rawManifest === "object"
            ? (rawManifest as Record<string, unknown>)
            : {};

    return {
        id: manifest.id,
        name: manifest.name,
        source: manifest.source,
        apiVersion: raw.apiVersion ?? manifest.apiVersion,
        minAppVersion: raw.minAppVersion ?? manifest.minAppVersion,
        provides: raw.provides,
        requires: raw.requires,
    };
}

function normalizeCategory(value: unknown): PluginCategory {
    return typeof value === "string" &&
        (PLUGIN_CATEGORIES as readonly string[]).includes(value)
        ? (value as PluginCategory)
        : "other";
}

function normalizeRegistryCategory(value: unknown, pluginId: string): PluginCategory {
    if (
        typeof value === "string" &&
        (PLUGIN_CATEGORIES as readonly string[]).includes(value)
    ) {
        return value as PluginCategory;
    }

    throw new HttpError(502, `Registry plugin '${pluginId}' has an invalid category.`);
}

async function readCorePluginManifests() {
    const manifests: PluginManifest[] = [];

    for (const pluginId of CORE_PLUGIN_IDS) {
        manifests.push(await readCorePluginManifest(pluginId));
    }

    return manifests;
}

async function readCorePluginManifest(pluginId: string): Promise<PluginManifest> {
    const state = await readCorePluginState(pluginId);
    const catalogEntry = getCorePluginCatalogEntry(pluginId);
    const defaultEnabled = catalogEntry?.defaultEnabled ?? true;

    return {
        id: pluginId,
        name: catalogEntry?.name ?? pluginId,
        version: "0.0.0",
        main: "",
        defaultEnabled,
        enabled: state.enabled,
        source: "core",
        category: catalogEntry?.category ?? "other",
    };
}

async function readCorePluginState(pluginId: string) {
    const file = Bun.file(corePluginEnabledPath(pluginId));
    const defaultEnabled = getCorePluginCatalogEntry(pluginId)?.defaultEnabled ?? true;

    if (!(await file.exists())) {
        return { enabled: defaultEnabled };
    }

    try {
        const value = (await file.json()) as Record<string, unknown>;
        return {
            enabled: value.enabled !== false,
        };
    } catch {
        return { enabled: defaultEnabled };
    }
}

/**
 * Plugin profiles apply their selected state through `updatePluginEnabled`, so
 * server-side extensions can use this persisted state after a restart too.
 */
export async function isCorePluginEnabled(pluginId: string): Promise<boolean> {
    if (!CORE_PLUGIN_IDS.has(pluginId)) {
        return false;
    }

    return (await readCorePluginState(pluginId)).enabled;
}

async function writeCorePluginEnabled(pluginId: string, enabled: boolean) {
    const folder = pluginDataDir(pluginId, "core");
    await mkdir(folder, { recursive: true });
    await writeJsonAtomic(corePluginEnabledPath(pluginId), {
        version: 1,
        enabled,
    });

    return readCorePluginManifest(pluginId);
}

function pluginDataDir(folderName: string, source: "core" | "user" = "user") {
    if (source === "core") {
        return join(coreExtensionsDataDir, safeSegment(folderName));
    }

    return join(pluginsDir, safeSegment(folderName), "data");
}

function corePluginEnabledPath(pluginId: string) {
    return pluginStoragePath(pluginId, "enabled", "core");
}

function pluginStoragePath(
    folderName: string,
    key: string,
    source: "core" | "user" = "user",
) {
    const dataDir = pluginDataDir(folderName, source);
    const requestedPath = normalize(join(dataDir, `${safeSegment(key)}.json`));

    if (!isSafeChild(dataDir, requestedPath)) {
        throw new BadRequestError("Invalid plugin storage key.");
    }

    return requestedPath;
}

function legacyCorePluginStoragePaths(pluginId: string, key: string) {
    return (getCorePluginCatalogEntry(pluginId)?.legacyFolders ?? []).map((folderName) =>
        pluginStoragePath(folderName, key, "user"),
    );
}

function decodePathParts(pathname: string) {
    const prefix = "/plugins/";

    if (!pathname.startsWith(prefix)) {
        return undefined;
    }

    try {
        const parts = pathname
            .slice(prefix.length)
            .split("/")
            .filter(Boolean)
            .map((part) => decodeURIComponent(part));

        if (parts.some((part) => part.includes("\0") || /[\x00-\x1f\x7f]/.test(part))) {
            return undefined;
        }

        return parts;
    } catch {
        return undefined;
    }
}

export function isSafeChild(parent: string, child: string) {
    const relativePath = relative(normalize(parent), normalize(child));
    return (
        Boolean(relativePath) &&
        !relativePath.startsWith("..") &&
        !isAbsolute(relativePath)
    );
}

function encodePath(path: string) {
    return path.split("/").map(encodeURIComponent).join("/");
}

export function safeSegment(value: string) {
    return basename(value).replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function pathExists(pathname: string) {
    try {
        await stat(pathname);
        return true;
    } catch {
        return false;
    }
}

/**
 * Moves the currently installed plugin folder out of the way.
 *
 * The rename is retried because Windows refuses it while any process still has
 * a file inside the folder open (an editor, the antivirus scanner, or a dev
 * server watching userData). Those handles are usually gone in well under a
 * second, so a short retry turns a spurious failure into a successful update.
 * When the handle is real, the user gets an actionable message instead of the
 * bare `EPERM: operation not permitted, rename ...` string.
 */
export async function replacePluginFolder(from: string, to: string) {
    const lockCodes = new Set(["EPERM", "EBUSY", "EACCES"]);

    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await rename(from, to);
            return;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? "";

            if (!lockCodes.has(code) || attempt === 4) {
                if (!lockCodes.has(code)) throw error;

                throw new HttpError(
                    409,
                    `Could not replace the installed plugin folder (${code}). Another program still has its files open. Close anything using that folder, or restart SmileyChat, then try again.`,
                );
            }

            await Bun.sleep(60 * (attempt + 1));
        }
    }
}

function stringOrFallback(value: unknown, fallback: string) {
    return typeof value === "string" && value.trim() ? value : fallback;
}

function normalizePluginFetchRequest(value: unknown) {
    if (!value || typeof value !== "object") {
        throw new BadRequestError("Invalid plugin fetch request.");
    }

    const request = value as Record<string, unknown>;
    const pluginId = stringField(request.pluginId, "Plugin ID is required.");
    const url = stringField(request.url, "URL is required.");
    const method = (
        typeof request.method === "string" && request.method.trim()
            ? request.method
            : "GET"
    ).toUpperCase();

    if (!PLUGIN_FETCH_ALLOWED_METHODS.has(method)) {
        throw new BadRequestError(`Method ${method} is not allowed for plugin fetch.`);
    }

    const body = typeof request.body === "string" ? request.body : undefined;

    if (body && method === "GET") {
        throw new BadRequestError("GET plugin fetch requests cannot include a body.");
    }

    if (
        body &&
        new TextEncoder().encode(body).byteLength > PLUGIN_FETCH_MAX_REQUEST_BODY_BYTES
    ) {
        throw new BadRequestError("Plugin fetch request body is too large.");
    }

    const maxResponseBytes = normalizeMaxResponseBytes(request.maxResponseBytes);

    return {
        body,
        headers: normalizePluginFetchHeaders(request.headers),
        maxResponseBytes,
        method,
        pluginId,
        url,
    };
}

function stringField(value: unknown, message: string) {
    if (typeof value !== "string" || !value.trim()) {
        throw new BadRequestError(message);
    }

    return value.trim();
}

function normalizeMaxResponseBytes(value: unknown) {
    if (value === undefined) {
        return PLUGIN_FETCH_MAX_RESPONSE_BYTES;
    }

    const bytes = Number(value);

    if (
        !Number.isInteger(bytes) ||
        bytes < 1 ||
        bytes > PLUGIN_FETCH_MAX_RESPONSE_BYTES
    ) {
        throw new BadRequestError(
            `maxResponseBytes must be between 1 and ${PLUGIN_FETCH_MAX_RESPONSE_BYTES}.`,
        );
    }

    return bytes;
}

function normalizePluginFetchHeaders(value: unknown) {
    const headers = new Headers();

    if (value === undefined) {
        return headers;
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new BadRequestError("Plugin fetch headers must be an object.");
    }

    for (const [name, headerValue] of Object.entries(value)) {
        const normalizedName = name.toLowerCase();

        if (BLOCKED_PLUGIN_FETCH_REQUEST_HEADERS.has(normalizedName)) {
            continue;
        }

        if (typeof headerValue !== "string") {
            throw new BadRequestError("Plugin fetch header values must be strings.");
        }

        headers.set(name, headerValue);
    }

    return headers;
}

function filterResponseHeaders(sourceHeaders: Headers) {
    const headers = new Headers();

    for (const [name, value] of sourceHeaders) {
        if (!BLOCKED_PLUGIN_FETCH_RESPONSE_HEADERS.has(name.toLowerCase())) {
            headers.set(name, value);
        }
    }

    return headers;
}

async function readResponseBytes(
    response: Response,
    maxResponseBytes: number,
    url: string,
) {
    const reader = response.body?.getReader();

    if (!reader) {
        return new Uint8Array();
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            totalBytes += value.byteLength;

            if (totalBytes > maxResponseBytes) {
                await reader.cancel().catch(() => undefined);
                throw new HttpError(
                    502,
                    `Outbound response from ${url} exceeded ${maxResponseBytes} bytes.`,
                );
            }

            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const bytes = new Uint8Array(totalBytes);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return bytes;
}

export const pluginInstallTestInternals = {
    corePluginIds: CORE_PLUGIN_IDS,
    assertInstallSourceCompatibility,
    extractPluginArchive,
    installPluginArtifact,
    normalizePluginRegistry,
    normalizePluginTelemetryEntries,
    normalizeHttpsArtifactUrl,
    resolveArchiveEntryPath,
    resolveInstallSource,
    readCorePluginManifests,
    readMovedCorePluginLegacyIds,
    readPluginInstallMetadata,
    adoptMovedCorePluginData,
};
