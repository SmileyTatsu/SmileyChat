import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { characterToSummary } from "#frontend/lib/characters/normalize";

import {
    createCharacter,
    deleteCharacterById,
    exportCharacterCard,
    importDroppedCharacterFiles,
    importUploadedCharacterFiles,
    readCharacterById,
    readCharacterSummaryCollection,
    patchCharacterById,
    serveCharacterAvatar,
    updateCharacterIndex,
    writeCharacterAvatar,
    writeCharacterById,
} from "./characters";
import {
    deleteChatAsset,
    readUploadedChatAssets,
    serveChatAsset,
    writeChatAssets,
} from "./chat-assets";
import { exportGroupChatDefinition, importGroupChatDefinition } from "./chat-groups";
import { importUploadedChatFile } from "./chat-imports";
import { chatSaveResponse } from "./chat-save-response";
import {
    createChat,
    deleteChatById,
    deleteChatsByCharacterId,
    emptyChatTrash,
    purgeChatTrash,
    readChatTrash,
    restoreChatFromTrash,
    deleteGroupWorkspaceById,
    forkChatAtMessage,
    readChatById,
    readChatSummaryCollection,
    updateChatIndex,
    patchChatMetadataById,
    writeChatById,
} from "./chat-store";
import { ensureEnvFileExists, loadRuntimeEnv } from "./config/env-loader";
import { startEnvWatcher } from "./config/env-watcher";
import { getHost, getPort, shouldOpenBrowser } from "./config/runtime-config";
import { createCsrfToken, verifyCsrfRequest } from "./csrf";
import { HttpError, json, readJsonBody } from "./http";
import { generateWithSavedConnection, listSavedConnectionModels } from "./generation";
import {
    createLorebook,
    deleteLorebookById,
    exportLorebook,
    importUploadedLorebooks,
    lorebookNotFoundResponse,
    readLorebookById,
    readLorebookCollection,
    addLorebookEntry,
    patchLorebookById,
    patchLorebookEntry,
    removeLorebookEntry,
    updateLorebookIndex,
    writeLorebookById,
} from "./lorebook-store";
import { logsDir, userDataDir } from "./paths";
import { clearLogFiles, flushLogLines, getLogStats } from "./log-file-manager";
import {
    getRecentLogs,
    log,
    logger,
    subscribeLogs,
    updateLoggerConnectionSecrets,
    updateLoggerPreferences,
} from "./logger";
import { requirePrivilegedAccess } from "./security/privileged-gate";
import { writePersonaAvatar } from "./persona-avatar";
import { servePersonaAsset } from "./persona-images";
import {
    createPersona,
    deletePersonaById,
    readPersonaById,
    readPersonaSummaryCollection,
    patchPersonaById,
    updatePersonaIndex,
    writePersonaById,
} from "./persona-store";
import {
    deletePluginStorage,
    hostRequestIsCrossSite,
    installVerifiedPlugin,
    logPluginTelemetry,
    pluginHostRequestSubpath,
    proxyPluginFetch,
    readMovedCorePluginLegacyIds,
    readPluginManifests,
    readPluginRegistry,
    readPluginStorage,
    readPluginStorageSnapshot,
    servePluginAsset,
    updatePluginEnabled,
    updateInstalledPlugin,
    writePluginStorage,
    writePluginStorageSnapshot,
} from "./plugins";
import { uninstallPlugin } from "./plugin-uninstall";
import {
    grantChangeNeedsPrivilege,
    readPluginGrants,
    readPluginGrantPermissions,
    writePluginPermissionGrant,
} from "./plugin-grants";
import { syncPluginServers } from "./plugin-server-sync";
import { handlePluginServerRequest, stopAllPluginServers } from "./plugin-server-runtime";
import {
    deleteUserPluginProfile,
    readPluginProfiles,
    writePluginProfiles,
} from "./plugin-profiles";
import { finalize, runSecurityPipeline } from "./security/pipeline";
import {
    deleteInstructTemplate,
    readInstructTemplates,
    saveInstructTemplate,
    writeInstructTemplates,
} from "./instruct-store";
import {
    readAppPreferences,
    readConnectionSecrets,
    readConnectionSettings,
    readPresetCollection,
    writeAppPreferences,
    writeConnectionSecrets,
    writeConnectionSettings,
    writePresetCollection,
} from "./settings";
import { serveStatic } from "./static";
import { ensureUserData } from "./user-data";
import { scanSillyTavern, syncSillyTavern } from "./sillytavern-migration";
import {
    callMcpTool,
    closeAll,
    connectMcpServer,
    disconnectMcpServer,
    autoConnectMcpServers,
    readMcpServers,
    refreshMcpServer,
    writeMcpServers,
} from "./mcp";

import type { SecurityContext } from "./security/pipeline";

type ApiHandler<Path extends string, WebSocketData = undefined> = (
    request: Bun.BunRequest<Path>,
    server: Bun.Server<WebSocketData>,
    context: SecurityContext,
) => Response | Promise<Response>;

ensureEnvFileExists();
loadRuntimeEnv();

const port = getPort();
const hostname = getHost();

ensureUserData();
await purgeTrashByPreferences();
await importDroppedCharacterFiles();

/** Sweeps the trash using the retention the user set in Settings. */
async function purgeTrashByPreferences() {
    const { chat } = await readAppPreferences();

    await purgeChatTrash({
        keepCount: chat.trashRetention.keepCount,
        maxAgeMs: chat.trashRetention.keepDays * 24 * 60 * 60 * 1000,
    });
}

const envWatcher = startEnvWatcher();

let shuttingDown = false;
let server: Bun.Server<undefined> | undefined;

const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info("server", `Received ${signal}; shutting down SmileyChat.`);
    envWatcher.stop();
    server?.stop(true);
    try {
        await Promise.race([
            // Plugin server modules (and the processes they spawned) must go
            // down with the app, not outlive it.
            Promise.all([closeAll(), stopAllPluginServers()]),
            new Promise((resolve) => setTimeout(resolve, 4_500)),
        ]);
    } catch (error) {
        logger.error("server", "Error during shutdown", {
            error: error instanceof Error ? error.message : String(error),
        });
    }
    await flushLogLines();
    process.exit(0);
};

// Windows sends SIGHUP when its console closes and SIGBREAK for Ctrl+Break.
// SIGINT/SIGTERM still cover Ctrl+C and normal process termination.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.once(signal, () => void shutdown(signal));
}

const createServer = () =>
    Bun.serve({
        hostname,
        port,
        routes: {
            "/api/health": {
                GET: api(async () => {
                    return json({ ok: true });
                }),
            },

            "/api/csrf": {
                GET: api(async () => {
                    return json({ token: await createCsrfToken() });
                }),
            },

            "/api/plugins": {
                GET: api(async () => {
                    const [plugins, movedCorePluginLegacyIds] = await Promise.all([
                        readPluginManifests(),
                        readMovedCorePluginLegacyIds(),
                    ]);

                    return json({ plugins, movedCorePluginLegacyIds });
                }),
            },

            "/api/mcp": {
                GET: api(async () => readMcpServers()),
                PUT: api(async (request) => writeMcpServers(await readJsonBody(request))),
            },
            "/api/mcp/:serverId/connect": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 120);
                    return connectMcpServer(request.params.serverId);
                }),
            },
            "/api/mcp/:serverId/disconnect": {
                POST: api(async (request) =>
                    disconnectMcpServer(request.params.serverId),
                ),
            },
            "/api/mcp/:serverId/refresh": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 120);
                    return refreshMcpServer(request.params.serverId);
                }),
            },
            "/api/mcp/:serverId/tools/:toolName": {
                POST: api(async (request) =>
                    callMcpTool(
                        request.params.serverId,
                        request.params.toolName,
                        await readJsonBody(request),
                    ),
                ),
            },

            "/api/plugins/registry": {
                GET: api(async () => {
                    return readPluginRegistry();
                }),
            },

            "/api/plugins/install": {
                POST: api(async (request, _server, context) => {
                    const body = await readJsonBody(request);
                    // A first install does not need the privileged gate, but
                    // installing over a plugin that already holds
                    // `server:process` does; `installPluginArtifact` decides.
                    const privileged =
                        requirePrivilegedAccess(request, context.ip, {
                            feature: "Running programs from plugins",
                        }) === null;

                    return withPluginServerSync(() =>
                        installVerifiedPlugin(body, { privileged }),
                    );
                }),
            },

            "/api/plugins/fetch": {
                POST: api(async (request) => {
                    return proxyPluginFetch(await readJsonBody(request));
                }),
            },

            "/api/plugins/profiles": {
                GET: api(async () => {
                    return readPluginProfiles();
                }),

                PUT: api(async (request) => {
                    return writePluginProfiles(await readJsonBody(request));
                }),
            },

            "/api/plugins/profiles/:profileId": {
                DELETE: api(async (request) => {
                    return deleteUserPluginProfile(request.params.profileId);
                }),
            },

            "/api/plugins/grants": {
                GET: api(async () => {
                    return readPluginGrants();
                }),
            },

            "/api/plugins/grants/:pluginId": {
                PUT: api(async (request, _server, context) => {
                    const body = await readJsonBody(request);
                    // Granting `server:process` hands the plugin arbitrary code
                    // execution on this computer, so adding it needs the same
                    // privileged gate as the connection secrets. Revoking it, or
                    // leaving it unchanged, stays a normal request.
                    const requested = Array.isArray(
                        (body as { permissions?: unknown } | null)?.permissions,
                    )
                        ? ((body as { permissions: unknown[] }).permissions.filter(
                              (value): value is string => typeof value === "string",
                          ) as string[])
                        : [];
                    const current = await readPluginGrantPermissions(
                        request.params.pluginId,
                    );

                    if (grantChangeNeedsPrivilege(current, requested)) {
                        const rejection = requirePrivilegedAccess(request, context.ip, {
                            feature: "Running programs from plugins",
                        });
                        if (rejection) return rejection;
                    }

                    return withPluginServerSync(() =>
                        writePluginPermissionGrant(request.params.pluginId, body),
                    );
                }),
            },

            "/api/plugins/:pluginId/update": {
                POST: api(async (request, _server, context) => {
                    const privileged =
                        requirePrivilegedAccess(request, context.ip, {
                            feature: "Running programs from plugins",
                        }) === null;
                    const body = await readOptionalJsonBody(request);

                    return withPluginServerSync(() =>
                        updateInstalledPlugin(request.params.pluginId, {
                            privileged,
                            withRequirements: readWithRequirementsFlag(body),
                        }),
                    );
                }),
            },

            "/api/plugins/:pluginId/logs": {
                POST: api(async (request) =>
                    logPluginTelemetry(
                        request.params.pluginId,
                        await readJsonBody(request),
                    ),
                ),
            },

            "/api/logs/stream": {
                GET: api(async (request, routeServer) => {
                    routeServer.timeout(request, 255);
                    const encoder = new TextEncoder();
                    let unsubscribe: (() => void) | undefined;
                    let heartbeat: ReturnType<typeof setInterval> | undefined;
                    const body = new ReadableStream<Uint8Array>({
                        start(controller) {
                            // Immediately flush an initial comment so Bun sends 200 headers over TCP,
                            // allowing the browser's EventSource to transition to OPEN (readyState = 1).
                            try {
                                controller.enqueue(encoder.encode(": open\n\n"));
                            } catch {
                                // Ignore enqueue errors
                            }

                            heartbeat = setInterval(() => {
                                try {
                                    controller.enqueue(encoder.encode(": ping\n\n"));
                                } catch {
                                    if (heartbeat) clearInterval(heartbeat);
                                }
                            }, 5_000);

                            unsubscribe = subscribeLogs((entry) => {
                                try {
                                    controller.enqueue(
                                        encoder.encode(
                                            `data: ${JSON.stringify(entry)}\n\n`,
                                        ),
                                    );
                                } catch {
                                    unsubscribe?.();
                                }
                            });
                        },
                        cancel() {
                            if (heartbeat) clearInterval(heartbeat);
                            unsubscribe?.();
                        },
                    });
                    return new Response(body, {
                        headers: {
                            "Cache-Control": "no-cache, no-transform",
                            Connection: "keep-alive",
                            "Content-Type": "text/event-stream; charset=utf-8",
                            "X-Accel-Buffering": "no",
                        },
                    });
                }),
            },

            "/api/logs/recent": {
                GET: api(async () => {
                    const [logs, stats] = await Promise.all([
                        getRecentLogs(),
                        getLogStats(),
                    ]);
                    return json({ logs, stats });
                }),
            },

            "/api/logs": {
                GET: api(async () => json({ stats: await getLogStats() })),
                DELETE: api(async () => {
                    await clearLogFiles();
                    log("server", "info", "Cleared log files", undefined, {
                        skipFile: true,
                    });
                    const stats = await getLogStats();
                    return json({ ok: true, stats });
                }),
            },

            "/api/plugins/:pluginId": {
                PUT: api(async (request) => {
                    const body = await readJsonBody(request);
                    const enabled =
                        body && typeof body === "object" && "enabled" in body
                            ? (body as { enabled?: unknown }).enabled
                            : undefined;

                    return withPluginServerSync(() =>
                        updatePluginEnabled(request.params.pluginId, enabled),
                    );
                }),

                DELETE: api(async (request) => {
                    const deleteData =
                        new URL(request.url).searchParams.get("deleteData") === "true";
                    return withPluginServerSync(() =>
                        uninstallPlugin(request.params.pluginId, { deleteData }),
                    );
                }),
            },

            // A plugin's own server module answers everything below `/host`.
            // Deliberately not gated by `requirePrivilegedAccess`: the plugin
            // decides what this surface exposes, and the browser side already
            // needs a `server:process` grant to reach it. The normal API
            // pipeline still applies (auth, remote policy, CSRF on writes).
            "/api/plugins/:pluginId/host": pluginHostRoutes(),
            "/api/plugins/:pluginId/host/*": pluginHostRoutes(),

            "/api/plugins/:pluginId/storage": {
                GET: api(async (request) => {
                    return readPluginStorageSnapshot(request.params.pluginId);
                }),

                PUT: api(async (request) => {
                    return writePluginStorageSnapshot(
                        request.params.pluginId,
                        await readJsonBody(request),
                    );
                }),
            },

            "/api/plugins/:pluginId/storage/:key": {
                GET: api(async (request) => {
                    return readPluginStorage(request.params.pluginId, request.params.key);
                }),

                PUT: api(async (request) => {
                    const value = await readJsonBody(request);

                    return writePluginStorage(
                        request.params.pluginId,
                        request.params.key,
                        value,
                    );
                }),

                DELETE: api(async (request) => {
                    return deletePluginStorage(
                        request.params.pluginId,
                        request.params.key,
                    );
                }),
            },

            "/api/connections": {
                GET: api(async () => {
                    return json(await readConnectionSettings());
                }),

                PUT: api(async (request) => {
                    const settings = await writeConnectionSettings(
                        await readJsonBody(request),
                    );
                    return json({ ok: true, settings });
                }),
            },

            "/api/connections/secrets": {
                GET: api(async (request, _server, context) => {
                    const rejection = requirePrivilegedAccess(request, context.ip, {
                        feature: "Connection secrets",
                    });
                    if (rejection) return rejection;

                    return json(await readConnectionSecrets());
                }),

                PUT: api(async (request, _server, context) => {
                    const rejection = requirePrivilegedAccess(request, context.ip, {
                        feature: "Connection secrets",
                    });
                    if (rejection) return rejection;

                    const secrets = await writeConnectionSecrets(
                        await readJsonBody(request),
                    );
                    updateLoggerConnectionSecrets(secrets);
                    return json({ ok: true, secrets });
                }),
            },

            "/api/connections/:profileId/models": {
                GET: api(async (request) => {
                    return json({
                        models: await listSavedConnectionModels(request.params.profileId),
                    });
                }),
            },

            "/api/generate": {
                POST: api(async (request, routeServer) => {
                    // Generation can take far longer than Bun's 10s default
                    // idle timeout, especially during time-to-first-token for
                    // large prompts or reasoning models. Without this, Bun
                    // closes the socket before the first SSE byte and the
                    // client sees a 200 with an empty body. 255s is Bun's max;
                    // the SSE heartbeat in generation.ts keeps the timer reset
                    // during longer streams.
                    routeServer.timeout(request, 255);
                    return generateWithSavedConnection(
                        await readJsonBody(request),
                        request.signal,
                    );
                }),
            },

            "/api/presets": {
                GET: api(async () => {
                    return json(await readPresetCollection());
                }),

                PUT: api(async (request) => {
                    const presets = await writePresetCollection(
                        await readJsonBody(request),
                    );
                    return json({ ok: true, presets });
                }),
            },

            "/api/instruct-templates": {
                GET: api(async () => {
                    const templates = await readInstructTemplates();
                    return json({ ok: true, templates });
                }),

                POST: api(async (request) => {
                    const result = await saveInstructTemplate(
                        await readJsonBody(request),
                    );
                    return json({ ok: true, ...result });
                }),

                PUT: api(async (request) => {
                    const templates = await writeInstructTemplates(
                        await readJsonBody(request),
                    );
                    return json({ ok: true, templates });
                }),
            },

            "/api/instruct-templates/:templateId": {
                DELETE: api(async (request) => {
                    const templates = await deleteInstructTemplate(
                        request.params.templateId,
                    );
                    return json({ ok: true, templates });
                }),
            },

            "/api/lorebooks": {
                GET: api(async () => {
                    return json(await readLorebookCollection());
                }),

                POST: api(async (request) => {
                    const result = await createLorebook(await readJsonBody(request));
                    return json({ ok: true, ...result });
                }),
            },

            "/api/lorebooks/index": {
                PUT: api(async (request) => {
                    const index = await updateLorebookIndex(await readJsonBody(request));
                    const lorebooks = await readLorebookCollection();

                    return json({ ok: true, index, lorebooks });
                }),
            },

            "/api/lorebooks/import": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await importUploadedLorebooks(request);

                    return json({ ok: true, ...result });
                }),
            },

            "/api/lorebooks/:lorebookId/export.smiley.json": {
                GET: api(async (request) => {
                    return exportLorebook(request.params.lorebookId, "smiley");
                }),
            },

            "/api/lorebooks/:lorebookId/export.json": {
                GET: api(async (request) => {
                    return exportLorebook(request.params.lorebookId, "st");
                }),
            },

            "/api/lorebooks/:lorebookId": {
                GET: api(async (request) => {
                    const lorebook = await readLorebookById(request.params.lorebookId);
                    return lorebook ? json(lorebook) : lorebookNotFoundResponse();
                }),

                PUT: api(async (request) => {
                    const lorebook = await writeLorebookById(
                        request.params.lorebookId,
                        await readJsonBody(request),
                    );
                    const lorebooks = await readLorebookCollection();

                    return json({ ok: true, lorebook, lorebooks });
                }),
                PATCH: api(async (request) => {
                    const lorebook = await patchLorebookById(
                        request.params.lorebookId,
                        await readJsonBody(request),
                    );
                    return json({
                        ok: true,
                        lorebook,
                        lorebooks: await readLorebookCollection(),
                    });
                }),

                DELETE: api(async (request) => {
                    const result = await deleteLorebookById(request.params.lorebookId);
                    return result
                        ? json({ ok: true, ...result })
                        : lorebookNotFoundResponse();
                }),
            },
            "/api/lorebooks/:lorebookId/entries": {
                POST: api(async (request) =>
                    json({
                        ok: true,
                        lorebook: await addLorebookEntry(
                            request.params.lorebookId,
                            await readJsonBody(request),
                        ),
                    }),
                ),
            },
            "/api/lorebooks/:lorebookId/entries/:entryId": {
                PUT: api(async (request) =>
                    json({
                        ok: true,
                        lorebook: await patchLorebookEntry(
                            request.params.lorebookId,
                            request.params.entryId,
                            await readJsonBody(request),
                        ),
                    }),
                ),
                DELETE: api(async (request) =>
                    json({
                        ok: true,
                        lorebook: await removeLorebookEntry(
                            request.params.lorebookId,
                            request.params.entryId,
                        ),
                    }),
                ),
            },

            "/api/preferences": {
                GET: api(async () => {
                    return json(await readAppPreferences());
                }),

                PUT: api(async (request) => {
                    const preferences = await writeAppPreferences(
                        await readJsonBody(request),
                    );
                    updateLoggerPreferences(preferences);
                    return json({ ok: true, preferences });
                }),
            },

            "/api/sillytavern/scan": {
                POST: api(async (request) =>
                    json(await scanSillyTavern(await readJsonBody(request))),
                ),
            },
            "/api/sillytavern/sync": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 120);
                    return json(await syncSillyTavern(await readJsonBody(request)));
                }),
            },

            "/api/chats": {
                GET: api(async () => {
                    return json(await readChatSummaryCollection());
                }),

                POST: api(async (request) => {
                    const result = await createChat(await readJsonBody(request));
                    return json({ ok: true, ...result });
                }),
            },

            "/api/chats/trash": {
                GET: api(async () => {
                    return json({ chats: await readChatTrash() });
                }),

                DELETE: api(async () => {
                    const result = await emptyChatTrash();
                    return json({ ok: true, ...result });
                }),
            },

            "/api/chats/index": {
                PUT: api(async (request) => {
                    const index = await updateChatIndex(await readJsonBody(request));
                    const chats = await readChatSummaryCollection();

                    return json({ ok: true, index, chats });
                }),
            },

            "/api/chats/import": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await importUploadedChatFile(request);

                    return json({ ok: true, ...result });
                }),
            },

            "/api/chats/import-group": {
                POST: api(async (request) => {
                    const result = await importGroupChatDefinition(
                        await readJsonBody(request),
                    );

                    return json({ ok: true, ...result });
                }),
            },

            "/api/chats/workspaces/:workspaceId": {
                DELETE: api(async (request) => {
                    const result = await deleteGroupWorkspaceById(
                        request.params.workspaceId,
                    );
                    return result
                        ? json({ ok: true, ...result })
                        : json({ error: "Group workspace not found." }, 404);
                }),
            },

            "/api/chats/:chatId/attachments": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const files = await readUploadedChatAssets(request);
                    const attachments = await writeChatAssets(
                        request.params.chatId,
                        files,
                    );

                    return json({
                        ok: true,
                        attachments,
                        url: attachments[0]?.url,
                    });
                }),
            },

            "/api/chats/:chatId/attachments/:file": {
                GET: api(async (request) => {
                    return serveChatAsset(request.params.chatId, request.params.file);
                }),

                DELETE: api(async (request) => {
                    await deleteChatAsset(request.params.chatId, request.params.file);

                    return json({ ok: true });
                }),
            },

            "/api/chats/:chatId/export-group.json": {
                GET: api(async (request) => {
                    return exportGroupChatDefinition(request.params.chatId);
                }),
            },

            "/api/chats/:chatId/fork": {
                POST: api(async (request) => {
                    const result = await forkChatAtMessage(
                        request.params.chatId,
                        await readJsonBody(request),
                    );

                    return json({ ok: true, ...result });
                }),
            },

            "/api/chats/:chatId": {
                GET: api(async (request) => {
                    const chat = await readChatById(request.params.chatId);
                    return chat ? json(chat) : json({ error: "Chat not found." }, 404);
                }),

                PUT: api(async (request) => {
                    const chat = await writeChatById(
                        request.params.chatId,
                        await readJsonBody(request),
                    );
                    return json(chatSaveResponse(chat));
                }),

                DELETE: api(async (request) => {
                    const permanent =
                        new URL(request.url).searchParams.get("permanent") === "true";
                    const result = await deleteChatById(request.params.chatId, {
                        permanent,
                    });

                    if (result && !permanent) {
                        await purgeTrashByPreferences();
                    }

                    return result
                        ? json({ ok: true, ...result })
                        : json({ error: "Chat not found." }, 404);
                }),
            },
            "/api/chats/:chatId/restore": {
                POST: api(async (request) =>
                    json({
                        ok: true,
                        ...(await restoreChatFromTrash(request.params.chatId)),
                    }),
                ),
            },
            "/api/chats/:chatId/metadata": {
                PATCH: api(async (request) =>
                    json(
                        chatSaveResponse(
                            await patchChatMetadataById(
                                request.params.chatId,
                                await readJsonBody(request),
                            ),
                        ),
                    ),
                ),
            },

            "/api/personas": {
                GET: api(async () => {
                    return json(await readPersonaSummaryCollection());
                }),

                POST: api(async (request) => {
                    const result = await createPersona(await readJsonBody(request));
                    return json({ ok: true, ...result });
                }),
            },

            "/api/personas/index": {
                PUT: api(async (request) => {
                    const index = await updatePersonaIndex(await readJsonBody(request));
                    const personas = await readPersonaSummaryCollection();

                    return json({ ok: true, index, personas });
                }),
            },

            "/api/personas/assets/:file": {
                GET: api(async (request) => {
                    return servePersonaAsset(new URL(request.url));
                }),
            },

            "/api/personas/:personaId/avatar": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await writePersonaAvatar(
                        request.params.personaId,
                        request,
                    );

                    return json({ ok: true, ...result });
                }),
            },

            "/api/personas/:personaId": {
                GET: api(async (request) => {
                    const persona = await readPersonaById(request.params.personaId);
                    return persona
                        ? json(persona)
                        : json({ error: "Persona not found." }, 404);
                }),

                PUT: api(async (request) => {
                    const persona = await writePersonaById(
                        request.params.personaId,
                        await readJsonBody(request),
                    );
                    const personas = await readPersonaSummaryCollection();

                    return json({ ok: true, persona, personas });
                }),

                PATCH: api(async (request) => {
                    const persona = await patchPersonaById(
                        request.params.personaId,
                        await readJsonBody(request),
                    );
                    const personas = await readPersonaSummaryCollection();

                    return json({ ok: true, persona, personas });
                }),

                DELETE: api(async (request) => {
                    const result = await deletePersonaById(request.params.personaId);
                    return result
                        ? json({ ok: true, ...result })
                        : json({ error: "Persona not found." }, 404);
                }),
            },

            "/api/characters": {
                GET: api(async () => {
                    return json(await readCharacterSummaryCollection());
                }),

                POST: api(async (request) => {
                    const result = await createCharacter(await readJsonBody(request));
                    return json({ ok: true, ...result });
                }),
            },

            "/api/characters/index": {
                PUT: api(async (request) => {
                    const index = await updateCharacterIndex(await readJsonBody(request));
                    const characters = await readCharacterSummaryCollection();

                    return json({ ok: true, index, characters });
                }),
            },

            "/api/characters/import-dropped": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await importDroppedCharacterFiles();

                    return json(result);
                }),
            },

            "/api/characters/import": {
                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await importUploadedCharacterFiles(request);

                    return json(result);
                }),
            },

            "/api/characters/:characterId/avatar": {
                GET: api(async (request) => {
                    const character = await readCharacterById(request.params.characterId);
                    return character
                        ? serveCharacterAvatar(character)
                        : json({ error: "Character not found." }, 404);
                }),

                POST: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    const result = await writeCharacterAvatar(
                        request.params.characterId,
                        request,
                    );

                    return json({ ok: true, ...result });
                }),
            },

            "/api/characters/:characterId/export.json": {
                GET: api(async (request) => {
                    return exportCharacterCard(request.params.characterId, "json");
                }),
            },

            "/api/characters/:characterId/export.png": {
                GET: api(async (request, routeServer) => {
                    routeServer.timeout(request, 60);
                    return exportCharacterCard(request.params.characterId, "png");
                }),
            },

            "/api/characters/:characterId": {
                GET: api(async (request) => {
                    const character = await readCharacterById(request.params.characterId);
                    return character
                        ? json(character)
                        : json({ error: "Character not found." }, 404);
                }),

                PUT: api(async (request) => {
                    const character = await writeCharacterById(
                        request.params.characterId,
                        await readJsonBody(request),
                    );
                    const characters = await readCharacterSummaryCollection();
                    const summary = characterToSummary(character);

                    return json({ ok: true, character, summary, characters });
                }),
                PATCH: api(async (request) => {
                    const character = await patchCharacterById(
                        request.params.characterId,
                        await readJsonBody(request),
                    );
                    return json({
                        ok: true,
                        character,
                        summary: characterToSummary(character),
                        characters: await readCharacterSummaryCollection(),
                    });
                }),

                DELETE: api(async (request) => {
                    const url = new URL(request.url);
                    const deleteChats = url.searchParams.get("deleteChats") === "true";
                    const result = await deleteCharacterById(request.params.characterId);

                    const chatDeleteResult =
                        result && deleteChats
                            ? await deleteChatsByCharacterId(request.params.characterId)
                            : undefined;

                    if (result && deleteChats) {
                        const chats =
                            chatDeleteResult?.chats ??
                            (await readChatSummaryCollection());

                        return json({ ok: true, ...result, chats });
                    }

                    return result
                        ? json({ ok: true, ...result })
                        : json({ error: "Character not found." }, 404);
                }),
            },

            "/api/*": json({ error: "Not found." }, 404),
        },

        async fetch(request, server) {
            const pipeline = runSecurityPipeline(request, server);
            if (pipeline instanceof Response) return pipeline;

            if (pipeline.url.pathname.startsWith("/plugins/")) {
                return finalize(
                    await servePluginAsset(pipeline.url),
                    pipeline.url,
                    pipeline.rateLimit,
                );
            }

            return finalize(
                await serveStatic(pipeline.url),
                pipeline.url,
                pipeline.rateLimit,
            );
        },
    });

// Connect MCP servers BEFORE the listening socket exists. On Windows, child
// processes spawned by stdio MCP servers (e.g. `npx …`) would otherwise inherit
// a duplicate handle to the port socket and keep the port bound after this
// process dies, causing EADDRINUSE on the next launch.
await autoConnectMcpServers();

// If a previous run leaked an orphaned process still holding the port (e.g. a
// runtime MCP connection, or a hard console close), ask before reclaiming it.
await reclaimPort(port);

server = await startServerWithRetry(createServer);

const listeningPort = server.port ?? port;

console.log(`Open ${getBrowserUrl(hostname, listeningPort)} in your browser.`);
console.log(`SmileyChat listening on ${formatListeningTarget(hostname, listeningPort)}.`);
logger.info(
    "server",
    `SmileyChat listening on ${formatListeningTarget(hostname, listeningPort)} (browser URL: ${getBrowserUrl(hostname, listeningPort)})`,
);
if (shouldOpenBrowser()) {
    openBrowser(getBrowserUrl(hostname, listeningPort));
} else {
    logger.info(
        "server",
        "[server] Browser launch is disabled by SMILEYCHAT_OPEN_BROWSER.",
    );
}
if (hostname === "0.0.0.0" || hostname === "::") {
    logger.info(
        "server",
        `[server] Reachable from LAN, Tailscale, and Docker. Loopback (127.0.0.1) is always allowed; ` +
            `remote requests see the access-setup page until you set SMILEYCHAT_BASIC_AUTH_USER/PASS or ` +
            `SMILEYCHAT_IP_ALLOWLIST in .env (changes hot-reload, no restart).`,
    );
}

// Plugin server modules come up once the app is reachable: they are optional,
// and a plugin must never delay or break the listening socket. The promise is
// observed here because it resolves on its own and never rejects.
void syncPluginServers();

/**
 * Offer to kill processes currently holding `targetPort` so startup can bind
 * cleanly. Windows-only; a no-op elsewhere. This targets orphaned children
 * (typically a leaked stdio MCP `node` process) that inherited the previous
 * listening socket handle and keep the port bound after the parent server exits.
 */
async function reclaimPort(targetPort: number) {
    if (process.platform !== "win32") return;

    try {
        const output = execFileSync("netstat", ["-ano", "-p", "tcp"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });

        const pids = new Set<string>();
        const suffix = `:${targetPort}`;
        for (const line of output.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/);
            // Columns: Proto  Local Address  Foreign Address  State  PID
            if (parts.length < 5 || parts[3] !== "LISTENING") continue;
            const localAddress = parts[1] ?? "";
            const pid = parts[4];
            if (!pid || pid === "0") continue;
            if (localAddress.endsWith(suffix)) pids.add(pid);
        }

        if (pids.has(String(process.pid))) pids.delete(String(process.pid));
        if (pids.size === 0) return;

        const processLabel = pids.size === 1 ? "process" : "processes";
        const pidList = [...pids].join(", ");
        const confirmed = await confirmPortReclaim(targetPort, pidList, processLabel);
        if (!confirmed) {
            throw new Error(
                `Startup cancelled: port ${targetPort} is still in use by ${processLabel} ${pidList}.`,
            );
        }

        for (const pid of pids) {
            logger.info(
                "server",
                `Reclaiming port ${targetPort}: stopping process ${pid}.`,
            );
            try {
                execFileSync("taskkill", ["/F", "/T", "/PID", pid], { stdio: "ignore" });
            } catch {
                // Process may already be gone; ignore.
            }
        }
    } catch (error) {
        if (
            error instanceof Error &&
            error.message.startsWith("Startup cancelled: port ")
        ) {
            throw error;
        }
        // netstat unavailable or failed; fall back to startServerWithRetry.
    }
}

async function confirmPortReclaim(
    targetPort: number,
    pidList: string,
    processLabel: string,
) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        logger.error(
            "server",
            `Port ${targetPort} is in use by ${processLabel} ${pidList}. ` +
                "No interactive terminal is available, so it will not be stopped.",
        );
        return false;
    }

    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await prompt.question(
            `Port ${targetPort} is in use by ${processLabel} ${pidList}. Stop ${processLabel}? (y/N) `,
        );
        return /^(y|yes)$/i.test(answer.trim());
    } finally {
        prompt.close();
    }
}

async function startServerWithRetry<T>(create: () => T): Promise<T> {
    const retryDeadline = Date.now() + 8_000;
    let notified = false;

    while (true) {
        try {
            return create();
        } catch (error) {
            const code =
                error && typeof error === "object" && "code" in error
                    ? (error as { code?: unknown }).code
                    : undefined;

            if (code !== "EADDRINUSE" || Date.now() >= retryDeadline) throw error;

            if (!notified) {
                logger.info(
                    "server",
                    `Port ${port} is still being released; waiting briefly to retry…`,
                );
                notified = true;
            }

            await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }
}

/**
 * Runs a plugin-state change and reconciles the server modules afterwards.
 *
 * The sync runs even when the change threw and rolled back: a failed update or
 * uninstall can still have stopped a server, and a rolled-back install can leave
 * one that should not run.
 *
 * The Response is built inside the operation, so the plugin list it carries was
 * read before this sync. `refreshPluginServerStatus` swaps in the post-sync
 * list so the caller sees the `serverStatus` that actually applies now.
 */
async function withPluginServerSync<T>(operation: () => Promise<T>): Promise<T> {
    let result: T | undefined;
    let failure: unknown;
    let failed = false;

    try {
        result = await operation();
    } catch (error) {
        failed = true;
        failure = error;
    }

    await syncPluginServers();

    if (failed) {
        throw failure;
    }

    return (await refreshPluginServerStatus(result)) as T;
}

/**
 * Re-reads the plugin list for a JSON response that carries one.
 *
 * `/api/plugins/*` changes answer with the full list, but they build it before
 * `withPluginServerSync` starts or stops a module, so `serverStatus` can lag by
 * one tick (a freshly granted plugin still reads "stopped"). Rewriting just the
 * plugin entries keeps every route honest without restructuring each handler.
 *
 * Only a successful answer is rewritten, and it keeps its status: an error
 * response must stay the error it is.
 */
async function refreshPluginServerStatus<T>(result: T) {
    if (!(result instanceof Response) || result.status !== 200) {
        return result;
    }

    if (!result.headers.get("content-type")?.includes("application/json")) {
        return result;
    }

    const payload = (await result
        .clone()
        .json()
        .catch(() => null)) as { plugin?: { id?: unknown }; plugins?: unknown } | null;

    if (!payload || !Array.isArray(payload.plugins)) {
        return result;
    }

    const plugins = await readPluginManifests();
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    const single = payload.plugin;
    const singleId =
        single && typeof single === "object" && typeof single.id === "string"
            ? single.id
            : null;

    return json(
        {
            ...payload,
            ...(singleId && byId.has(singleId) ? { plugin: byId.get(singleId) } : {}),
            plugins,
        },
        result.status,
    );
}

/**
 * Routes for a plugin's own server module.
 *
 * Every method goes through `api()`, so the same auth, remote-access policy and
 * CSRF checks as the rest of `/api` apply. The plugin's handler decides what it
 * exposes; there is no privileged gate here on purpose.
 *
 * `api()` only verifies CSRF on unsafe methods, so a cross-site `GET`/`HEAD`
 * would otherwise reach the handler. `hostRequestIsCrossSite` closes that: a
 * browser that reports another origin as the initiator is refused, while
 * scripts (no `Sec-Fetch-Site` header) keep working.
 */
function pluginHostRoutes() {
    const handler = api<string>(async (request) => {
        if (hostRequestIsCrossSite(request.headers)) {
            return json(
                {
                    error: "Cross-site requests to a plugin's server module are not allowed.",
                    code: "plugin_host_cross_site",
                },
                403,
            );
        }

        const parsed = pluginHostRequestSubpath(new URL(request.url).pathname);

        if (!parsed.ok) {
            return json({ error: parsed.error }, 400);
        }

        return handlePluginServerRequest(
            request.params.pluginId,
            request,
            parsed.subpath,
        );
    });

    return {
        GET: handler,
        HEAD: handler,
        POST: handler,
        PUT: handler,
        PATCH: handler,
        DELETE: handler,
    };
}

function api<Path extends string, WebSocketData = undefined>(
    handler: ApiHandler<Path, WebSocketData>,
) {
    return async (request: Bun.BunRequest<Path>, server: Bun.Server<WebSocketData>) => {
        const startedAt = Date.now();
        const pipeline = runSecurityPipeline(request, server);
        if (pipeline instanceof Response) {
            logger.warn(
                "http",
                `${request.method} ${new URL(request.url).pathname} -> ${pipeline.status}`,
                { durationMs: Date.now() - startedAt },
            );
            return pipeline;
        }

        try {
            await verifyCsrfRequest(request, pipeline.trustedProxy);
            const response = await handler(routeRequest(request), server, pipeline);
            const finalized = finalize(response, pipeline.url, pipeline.rateLimit);
            const pathname = pipeline.url.pathname;
            const isAssetRoute =
                pathname.endsWith("/avatar") ||
                pathname.includes("/assets/") ||
                pathname.includes("/attachments/");
            // A plugin storage key that was never written answers 404, which
            // is the normal "nothing saved yet" case (a chat without a
            // summary, for example) and not a failure worth a warning.
            const isExpectedMiss =
                request.method === "GET" &&
                pathname.includes("/plugins/") &&
                pathname.includes("/storage/") &&
                finalized.status === 404;

            if (finalized.status >= 500) {
                logger.error(
                    "http",
                    `${request.method} ${pathname} -> ${finalized.status}`,
                    {
                        durationMs: Date.now() - startedAt,
                        ip: pipeline.ip,
                    },
                );
            } else if (finalized.status >= 400) {
                const details = {
                    durationMs: Date.now() - startedAt,
                    ip: pipeline.ip,
                };
                const line = `${request.method} ${pathname} -> ${finalized.status}`;

                if (isExpectedMiss) {
                    logger.debug("http", line, details);
                } else {
                    logger.warn("http", line, details);
                }
            } else {
                logger.debug(
                    "http",
                    `${request.method} ${pathname} -> ${finalized.status}`,
                    {
                        durationMs: Date.now() - startedAt,
                        ip: pipeline.ip,
                        ...(isAssetRoute ? { asset: true } : {}),
                    },
                );
            }
            return finalized;
        } catch (error) {
            const finalized = finalize(
                apiErrorResponse(error),
                pipeline.url,
                pipeline.rateLimit,
            );
            const status = finalized.status;
            const errorDetails = {
                durationMs: Date.now() - startedAt,
                ip: pipeline.ip,
                error: error instanceof Error ? error.message : String(error),
                ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
            };
            if (status >= 500) {
                logger.error(
                    "http",
                    `${request.method} ${pipeline.url.pathname} -> ${status}`,
                    errorDetails,
                );
            } else {
                logger.warn(
                    "http",
                    `${request.method} ${pipeline.url.pathname} -> ${status}`,
                    errorDetails,
                );
            }
            return finalized;
        }
    };
}

function routeRequest<Path extends string>(request: Bun.BunRequest<Path>) {
    Object.defineProperty(request, "params", {
        value: decodeRouteParams(request.params),
        configurable: true,
    });

    return request;
}

function decodeRouteParams<Path extends string>(params: Bun.BunRequest<Path>["params"]) {
    return Object.fromEntries(
        Object.entries(params).map(([key, value]) => [key, decodeRouteParam(value)]),
    );
}

function decodeRouteParam(value: unknown) {
    try {
        return decodeURIComponent(String(value));
    } catch {
        return value;
    }
}

/**
 * Reads a body the route treats as optional. An absent, empty or malformed body
 * is not an error here: the only field is a hint that defaults to `false`.
 */
async function readOptionalJsonBody(request: Request): Promise<unknown> {
    const text = await request.text().catch(() => "");

    if (!text.trim()) {
        return undefined;
    }

    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function readWithRequirementsFlag(body: unknown) {
    return Boolean(
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        (body as { withRequirements?: unknown }).withRequirements === true,
    );
}

function apiErrorResponse(error: unknown) {
    const message = error instanceof Error ? error.message : "Unexpected server error.";
    const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
            ? error.code
            : undefined;

    return json(
        code ? { error: message, code } : { error: message },
        statusForApiError(error),
    );
}

function statusForApiError(error: unknown) {
    if (error instanceof HttpError) {
        return error.status;
    }

    return 500;
}

function getBrowserUrl(host: string, port: number) {
    if (host === "0.0.0.0") {
        return `http://127.0.0.1:${port}`;
    }
    if (host === "::") {
        return `http://[::1]:${port}`;
    }

    return `http://${formatUrlHost(host)}:${port}`;
}

function openBrowser(url: string) {
    const [command, args] = getBrowserLaunchCommand(url);

    try {
        const browser = spawn(command, args, {
            detached: true,
            stdio: "ignore",
        });
        browser.unref();
        browser.once("error", (error) => {
            logger.warn(
                "server",
                `[server] Could not open the browser automatically: ${error.message}`,
            );
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
            "server",
            `[server] Could not open the browser automatically: ${message}`,
        );
    }
}

function getBrowserLaunchCommand(url: string): [string, string[]] {
    if (process.platform === "win32") {
        // explorer.exe accepts a URL directly, avoiding a shell-interpreted
        // `start` command when a custom hostname is configured.
        return ["explorer.exe", [url]];
    }

    if (process.platform === "darwin") {
        return ["open", [url]];
    }

    if (process.env.TERMUX_VERSION || process.env.PREFIX?.includes("com.termux")) {
        const termuxBin = process.env.PREFIX
            ? `${process.env.PREFIX}/bin/termux-open-url`
            : "termux-open-url";
        return [termuxBin, [url]];
    }

    return ["xdg-open", [url]];
}

function formatHostPort(host: string, port: number) {
    return `${formatUrlHost(host)}:${port}`;
}

function formatListeningTarget(host: string, port: number) {
    if (host === "0.0.0.0") {
        return `all IPv4 interfaces, port ${port}`;
    }
    if (host === "::") {
        return `all IPv6 interfaces, port ${port}`;
    }

    return formatHostPort(host, port);
}

function formatUrlHost(host: string) {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
