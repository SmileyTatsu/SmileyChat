# Plugin API Reference

Plugins export an `activate(api)` function from their `main` file.

```js
export function activate(api) {
    // register hooks here
}
```

`activate` may return a cleanup function. SmileyChat calls it when the plugin is deactivated or reloaded in the current browser session.

```js
export function activate(api) {
    const off = api.events.on("my-plugin:changed", () => {});
    return () => off();
}
```

The API shape is defined in `src/lib/plugins/types.ts`. Most runtime APIs require matching `permissions` declarations in `plugin.json`.
`api.state.getSnapshot()` can return `undefined` before the app has published its first plugin snapshot.

## Permissions

Permissions are runtime API declarations for trusted local plugins. They make plugin behavior visible and cause undeclared API calls to fail, but they are not a browser sandbox or security boundary.

These permissions are currently checked:

| API                                                                            | Required permission     |
| ------------------------------------------------------------------------------ | ----------------------- |
| `api.state.getSnapshot`, `api.state.subscribe`                                 | `state:read`            |
| `api.actions.*`                                                                | `actions`               |
| `api.model.generate`, `api.model.estimateTokens`, `api.model.getContextBudget` | `model:generate`        |
| `api.network.fetch`                                                            | `network:fetch`         |
| `api.ui.registerSettingsPanel`                                                 | `ui:settings`           |
| `api.ui.registerSidebarPanel`, `api.ui.registerChatDetailsSection`             | `ui:sidebar`            |
| `api.ui.registerCharacterDetailsSection`                                       | `ui:character-details`  |
| `api.ui.registerMessageRenderer`                                               | `ui:messages`           |
| `api.ui.registerMessageDisplayMiddleware`                                      | `chat:display`          |
| `api.ui.registerMessageAction`                                                 | `ui:message-actions`    |
| `api.ui.registerComposerAction`, `api.ui.registerComposerOption`               | `ui:composer`           |
| `api.ui.setComposerState`                                                      | `ui:composer-state`     |
| `api.ui.registerHeaderAction`                                                  | `ui:header`             |
| `api.ui.openModal`, `api.ui.confirm`                                           | `ui:modals`             |
| `api.ui.addStyles` and manifest `styles` loading                               | `ui:styles`             |
| `api.chat.registerInputMiddleware`                                             | `chat:input`            |
| `api.chat.registerPromptContextMiddleware`                                     | `chat:prompt-context`   |
| `api.chat.registerPromptInjector`                                              | `chat:prompt-inject`    |
| `api.chat.registerPromptMiddleware`                                            | `chat:prompt`           |
| `api.chat.registerOutputMiddleware`                                            | `chat:output`           |
| `api.chat.registerMessageUpdateMiddleware`                                     | `chat:message-update`   |
| `api.presets.registerMacro`, `api.presets.resolveMacros`                       | `presets:macros`        |
| `api.presets.compileMessages`                                                  | `presets:compile`       |
| `api.connections.registerProvider`, `api.formatting.*`                         | `connections:providers` |
| `api.connections.hasApiKey`, `api.connections.getProfileWithSecrets`           | `connections:secrets`   |
| `api.tools.registerTool`                                                       | `tools:register`        |
| `api.commands.register`                                                        | `commands:register`     |
| `api.events.on`, `api.events.emit`                                             | `events`                |
| `api.host.fetch`, manifest `serverMain` loading                                | `server:process`        |

`api.storage` and `api.logger` are available to loaded plugins without separate runtime permissions. `storage` is still a useful manifest label for user visibility. `api.messages` and `api.util` are pure helpers and need no permission either. `api.services` has no permission label either: the manifest's `provides` and `requires` are the declaration, and the runtime checks those.

`connections:secrets` is the other permission that also needs a separate approval after
install. Declaring it makes the plugin visible in Options > Plugins > Approvals as
"Use connection secrets"; until the user approves it, `api.connections.hasApiKey` and
`api.connections.getProfileWithSecrets` throw. Bundled core extensions ship with the
approval already in place.

`server:process` is one of the permissions that also needs a separate approval after
install. Declaring it makes the plugin visible in Options > Plugins > Approvals as
"Run programs on your computer"; until the user approves it, `api.host.fetch` throws
and `serverMain` is not loaded. See [Plugin Security](security.md#server-modules).

## `api.plugin`

The normalized plugin manifest.

```js
console.log(api.plugin.id, api.plugin.name, api.plugin.version);
```

## `api.state`

Read or subscribe to app state.

```js
const snapshot = api.state.getSnapshot();

const unsubscribe = api.state.subscribe((snapshot) => {
    console.log(snapshot.character.data.name);
});
```

Requires `state:read`.

Snapshot contains:

- `mode`
- `activeChat`
- `messages`
- `character`
- `characterPresence`
- `persona`
- `userStatus`
- `connectionSettings`
- `lorebooks`
- `preferences`
- `presetCollection`

Treat snapshots as read-only.

## `api.actions`

Programmatic app actions.

```js
await api.actions.sendMessage("Hello");
await api.actions.injectMessage("system", "Luna went offline.", {
    authorName: "SmileyChat",
    includeInPrompt: false,
});
await api.actions.generateResponse();
await api.actions.switchCharacter("character-id");
await api.actions.editMessage("message-id", "Updated message text.");
api.actions.setCharacterPresence("away");
api.actions.setDraft("Draft text");
api.actions.insertDraft(" appended text");

// Atomic data mutations
await api.actions.updateCharacter(character.id, { personality: "Friendly and upbeat." });
await api.actions.updateChatMetadata(chat.id, { metadata: { customPluginState: 1 } });
await api.actions.addLorebookEntry(lorebook.id, { keys: ["magic"], content: "..." });
```

Requires `actions`.

### `api.actions.injectMessage`

Adds a message to the active chat without calling the active provider/model.

```js
await api.actions.injectMessage("character", "I need a moment.");
await api.actions.injectMessage("user", "Plugin-inserted user note.");
await api.actions.injectMessage("system", "Character is offline.", {
    authorName: "Presence",
    avatarPath: "/plugins/example-plugin/assets/presence.png",
    includeInPrompt: false,
});
```

Roles:

- `character`: appears as the active character by default.
- `user`: appears as the active persona by default.
- `system`: appears as an unregistered system-style speaker with optional custom name and avatar.

Options:

- `authorName`: override the visible message author.
- `avatarPath`: override the visible avatar path. Plugin asset URLs should use `/plugins/{pluginFolder}/...`.
- `includeInPrompt`: controls whether the message is included in future compiled prompts. Defaults to `true` for `character` and `user`, and `false` for `system`.
- `promptRole`: optional prompt role when included: `assistant`, `user`, `system`, or `none`.

Injected messages are stored in the active chat JSON using normal chat autosave. System messages are represented as visible message metadata, not as registered characters.

### `api.actions.editMessage`

Edits the active swipe content of an existing message in the active chat.

```js
await api.actions.editMessage(message.id, "Rewritten message text.");
```

This uses the same message editing path as the built-in chat UI, including normal chat autosave and macro resolution against the surrounding chat messages. It only changes the active swipe content; attachments and other swipe metadata are preserved unless the core edit path changes them.

### `api.actions.setCharacterPresence`

Sets a runtime presence override for the active character.

```js
api.actions.setCharacterPresence("offline");
api.actions.setCharacterPresence("away");
api.actions.setCharacterPresence("dnd");
api.actions.setCharacterPresence("online");
```

Presence is UI/runtime state and is not saved to `userData`. Multiple plugins can set presence; the effective priority is `offline`, then `dnd`, then `away`, then `online`. A plugin's override is removed when that plugin is deactivated.

### Atomic Data Mutations

Plugins can safely modify underlying data (Characters, Lorebooks, and Chats) using granular actions. These mutations use serialized REST patches to avoid race conditions with user edits and other plugins. The frontend state will instantly reflect changes.

```js
// Update specific character card fields
await api.actions.updateCharacter("character-id", {
    scenario: "A new scenario begins.",
    personality: "Determined.",
});

// Update active Persona (the user) fields
await api.actions.updatePersona("persona-id", {
    name: "New Name",
    description: "I am wearing a wizard hat.",
});

// Update chat metadata or mode (does not affect messages)
await api.actions.updateChatMetadata("chat-id", {
    title: "New Chapter",
    metadata: { storyAct: 2 },
});

// Manage and read Lorebooks
const newBook = await api.actions.createLorebook({ title: "Campaign Notes" });
const fullBook = await api.actions.getLorebook(newBook.id);
await api.actions.addLorebookEntry(newBook.id, {
    title: "The Artifact",
    keys: ["artifact", "relic"],
    content: "A mysterious glowing stone.",
});
await api.actions.updateLorebookEntry(newBook.id, "entry-id", {
    content: "It glows brighter now.",
});
await api.actions.deleteLorebookEntry(newBook.id, "entry-id");
```

## `api.model.generate`

Sends a custom temporary message history through a configured connection/model and returns a normalized generation result. By default this uses the active connection profile, but a plugin can pass a `profileId` from `api.state.getSnapshot().connectionSettings.profiles` to target another saved profile without changing the user's active UI state. This does not append messages to the active chat and does not expose provider API keys to the plugin.

```js
const result = await api.model.generate({
    messages: [
        {
            role: "system",
            content: "You summarize lore entries for a roleplay chat.",
        },
        {
            role: "user",
            content: "Summarize this lore entry in two short bullets: ...",
        },
    ],
});

console.log(result.message);
```

Use another saved connection profile or preset generation settings when needed:

```js
const snapshot = api.state.getSnapshot();
const backgroundProfile = snapshot?.connectionSettings.profiles.find(
    (profile) => profile.name === "Background tasks",
);
const quickPreset = snapshot?.presetCollection.presets.find(
    (preset) => preset.title === "Fast summary",
);

const result = await api.model.generate({
    profileId: backgroundProfile?.id,
    modelId: "custom-background-model",
    presetId: quickPreset?.id,
    messages: [{ role: "user", content: "Summarize the last scene." }],
});
```

Streaming callbacks are optional:

```js
let text = "";

const result = await api.model.generate({
    stream: true,
    messages: [{ role: "user", content: "Write one atmospheric sentence." }],
    onToken: (token) => {
        text += token;
    },
});
```

Pass an `AbortSignal` when a plugin-owned workflow needs user cancellation:

```js
const controller = new AbortController();

const resultPromise = api.model.generate({
    messages: [{ role: "user", content: "Rewrite this paragraph: ..." }],
    signal: controller.signal,
    stream: true,
});

controller.abort();
```

Requires `model:generate`.

Notes:

- Uses the active connection profile and provider adapter by default.
- `profileId` optionally selects another saved connection profile for this request only. Unknown profile IDs throw an error.
- `modelId` optionally uses a custom model name for this request only on native connection providers. Leave it unset to use the selected profile's configured model. Plugin-provided connection providers receive their normal profile config.
- `presetId` optionally selects another preset's generation settings for this request only. Unknown preset IDs fall back to the active preset.
- Uses only the messages supplied by the plugin.
- Uses preset generation settings, but does not compile preset prompts.
- Does not run chat input, prompt, or output middleware.
- Supports multimodal message parts where the active provider supports them.
- `signal` is forwarded to the active provider adapter so supported requests can be aborted.

## `api.model.estimateTokens`

Returns SmileyChat's estimated token count for a plugin-supplied temporary message
history. This uses the same local estimator SmileyChat uses for generation message
budget checks. It is an estimate, not a provider tokenizer.

```js
const messages = [
    { role: "system", content: "Keep the reply brief." },
    { role: "user", content: "Summarize this scene: ..." },
];

const estimatedTokens = api.model.estimateTokens(messages);
console.log(`${estimatedTokens} tokens estimated`);
```

Requires `model:generate`.

Notes:

- Accepts the same message shape used by `api.model.generate`.
- Counts text, image parts, and file parts with SmileyChat's local heuristic.
- Does not contact the provider and does not expose API keys.

## `api.model.getContextBudget`

Returns the configured context token limit for a connection profile. By default this
uses the active connection profile. Pass `profileId` to inspect another saved
profile without changing the user's active UI state.

```js
const snapshot = api.state.getSnapshot();
const backgroundProfile = snapshot?.connectionSettings.profiles.find(
    (profile) => profile.name === "Background tasks",
);

const activeBudget = api.model.getContextBudget();
const backgroundBudget = api.model.getContextBudget({
    profileId: backgroundProfile?.id,
});
```

Requires `model:generate`.

Use `estimateTokens` and `getContextBudget` together when a plugin needs to trim its
own temporary request history:

```js
let messages = buildPluginMessages();
const budget = api.model.getContextBudget({ profileId: backgroundProfile?.id });

while (api.model.estimateTokens(messages) > budget && messages.length > 2) {
    messages = [messages[0], ...messages.slice(2)];
}

const result = await api.model.generate({
    profileId: backgroundProfile?.id,
    messages,
});
```

Notes:

- Unknown `profileId` values fall back to SmileyChat's default context budget.
- The returned value is the local context limit configured in Connections, not a
  live provider model limit.

## `api.network.fetch`

Makes an outbound request through the local Bun server instead of the browser. This is intended for trusted local plugins that need non-provider helper APIs affected by CORS.

```js
const response = await api.network.fetch("https://example.com/data.json", {
    method: "GET",
    headers: { Accept: "application/json" },
    maxResponseBytes: 250_000,
});
const data = await response.json();
```

Requires `network:fetch` and `SMILEYCHAT_PLUGINS_ALLOW_OUTBOUND_FETCH=true` in `.env`. The server bridge allows HTTPS only, blocks loopback/private/reserved destinations through `safe-fetch.ts`, rechecks redirects, filters unsafe headers, and caps response size.

Supported options:

- `method`: `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`. Defaults to `GET`.
- `headers`: string header values. Unsafe headers such as `cookie`, `host`, `origin`, `referer`, and SmileyChat CSRF headers are dropped by the server.
- `body`: string request body. `GET` requests cannot include a body. Request bodies are capped at 1 MiB.
- `maxResponseBytes`: response size cap from 1 byte through 10 MiB. Defaults to 10 MiB.

The returned `Response` contains the upstream status and filtered response headers. Unsafe response headers such as `set-cookie`, `content-length`, and transfer headers are removed.

## `api.logger`

Logs structured diagnostic messages and client-side telemetry from the plugin. Messages are output to the browser console and dispatched asynchronously to the local server logger under the `plugins` subsystem with a `[pluginId]` prefix.

```js
// Info logging with optional structured detail
api.logger.info("Custom tool initialized successfully", { toolCount: 3 });

// Debug-level diagnostics
api.logger.debug("Parsing temporary input fragment", { length: 128 });

// Warnings
api.logger.warn("External endpoint returned deprecated schema version");

// Errors with error object or string
api.logger.error("Failed to parse plugin cache", error);
```

Methods:

- `api.logger.info(message: string, detail?: Record<string, unknown>): void`
- `api.logger.debug(message: string, detail?: Record<string, unknown>): void`
- `api.logger.warn(message: string, detail?: Record<string, unknown>): void`
- `api.logger.error(message: string, error?: unknown): void`

Notes:

- Messages are capped at 2,048 characters.
- Detail objects support up to 30 keys with truncated string values for safety.
- Dispatched server logs appear in the live in-app Diagnostics viewer, Server-Sent Events log stream (`/api/logs/stream`), and daily rotating server log files under `userData/logs/`.
- Automatic secret scrubbing is performed by the server logger.

## `api.messages`

Read-only helpers for the message model.

```js
const text = api.messages.content(message);
```

`content(message)` returns the text of the message's active swipe, or an empty string
when there is none, so plugins do not reimplement swipe lookup. No permission required.

## `api.util`

Small pure helpers so plugins stop reimplementing them.

```js
const id = api.util.createId("job");
if (api.util.isAbortError(error)) return;
```

`createId(prefix)` returns a unique id, and `isAbortError(error)` recognizes aborted
fetch/stream errors. No permission required.

## `api.ui.h`

Preact `h` helper for plugin UI.

```js
api.ui.h("button", { type: "button" }, "Click me");
```

## `api.ui.registerSettingsPanel`

Adds custom configuration UI inside the plugin card in **Options > Plugins > Configure**.

Register the settings before registering the panel. SmileyChat then manages panel
autosaving (700ms debounce), queued writes, unmount flushing, and the
`Saving...` / `Saved` or error status in the section header.

```js
await api.settings.register({
    defaultValues: { enabled: true },
});

api.ui.registerSettingsPanel({
    id: "settings",
    label: "Settings",
    render: ({ pluginId, settings, updateSettings, snapshot }) =>
        api.ui.h("section", null, [
            api.ui.h(
                "button",
                {
                    type: "button",
                    onClick: () => updateSettings({ enabled: !settings.enabled }),
                },
                settings.enabled ? "Disable" : "Enable",
            ),
        ]),
});
```

The render callback also receives `pluginId`, `storage`, `snapshot`,
`requestState`, and `statusMessage`. For object settings, `updateSettings`
shallow-merges the supplied patch; non-object settings are replaced.

For a non-default storage key, set the same key on the registration and panel:

```js
await api.settings.register({
    key: "advanced",
    defaultValues: { enabled: false },
});

api.ui.registerSettingsPanel({
    id: "advanced",
    label: "Advanced",
    settingsKey: "advanced",
    render: ({ settings, updateSettings }) =>
        api.ui.h(
            "button",
            {
                onClick: () => updateSettings({ enabled: !settings.enabled }),
            },
            settings.enabled ? "Disable" : "Enable",
        ),
});
```

Alternatively, provide declarative fields instead of `render`:

```js
await api.settings.register({
    defaultValues: { enabled: true, limit: 10 },
});

api.ui.registerSettingsPanel({
    id: "settings",
    label: "Settings",
    fields: [
        { type: "toggle", key: "enabled", label: "Enable Feature" },
        { type: "number", key: "limit", label: "Max Items", min: 1, max: 100 },
    ],
});
```

Declarative field types are `toggle` (or `checkbox`), `number`, `text`,
`textarea`, and `select`. Every field accepts `key`, `label`, optional
`description`, and optional `disabled`. Number fields also accept `min`, `max`,
`step`, and `integer`; textarea fields accept `rows`; text and textarea fields
accept `placeholder`; and select fields accept `options` with string `value`
and `label` properties. Fields may also be supplied through
`api.settings.register({ fields: [...] })`.

Requires `ui:settings`.

## `api.ui.registerSidebarPanel`

Adds a custom panel to the left or right sidebar.

```js
api.ui.registerSidebarPanel({
    id: "lorebook",
    label: "Lorebook",
    side: "right",
    render: ({ snapshot }) =>
        api.ui.h("p", null, `Active character: ${snapshot.character.data.name}`),
});
```

Requires `ui:sidebar`.

## `api.ui.registerChatDetailsSection`

Adds a collapsible section to the active chat details panel.

```js
api.ui.registerChatDetailsSection({
    id: "custom-notes",
    render: ({ snapshot, updateChatMetadata }) =>
        api.ui.h("div", null, [
            api.ui.h("h4", null, "Chat Notes"),
            api.ui.h(
                "button",
                {
                    type: "button",
                    onClick: () => updateChatMetadata({ metadata: { chapter: 2 } }),
                },
                "Set Chapter 2",
            ),
        ]),
});
```

Requires `ui:sidebar`.

## `api.ui.registerCharacterDetailsSection`

Adds a plugin-owned section to the Character Details modal with isolated JSON persistence in `character.data.extensions[pluginId]`.

```js
api.ui.registerCharacterDetailsSection({
    id: "rpg-stats",
    label: "RPG Stats",
    render: ({ character, extension, updateExtension }) =>
        api.ui.h("div", null, [
            api.ui.h("label", null, [
                "Level: ",
                api.ui.h("input", {
                    type: "number",
                    value: String(extension.level ?? 1),
                    onInput: (e) =>
                        updateExtension({
                            ...extension,
                            level: Number(e.currentTarget.value),
                        }),
                }),
            ]),
        ]),
});
```

Requires `ui:character-details`.

## `api.ui.registerMessageRenderer`

Overrides message content rendering.

```js
api.ui.registerMessageRenderer({
    id: "plain-uppercase",
    priority: 10,
    render: ({ content }) => api.ui.h("p", null, content.toUpperCase()),
});
```

Higher priority renderers run first. SmileyChat currently uses the highest-priority renderer.
The bundled Chat Formatter core extension has priority `20`, so a local plugin must use a priority above `20` to replace the default formatted message renderer.

Requires `ui:messages`.

## `api.ui.registerMessageDisplayMiddleware`

Transforms message content for rendering only without modifying the saved message JSON or chat history.

```js
api.ui.registerMessageDisplayMiddleware((content, context) => {
    return content.replace(
        /\[spoiler\](.*?)\[\/spoiler\]/gi,
        "<span class='spoiler'>$1</span>",
    );
});
```

Requires `chat:display`.

## `api.ui.registerMessageAction`

Adds actions to each message menu.

```js
api.ui.registerMessageAction({
    id: "copy-length",
    label: "Log length",
    run: ({ content }) => {
        console.log(content.length);
    },
});
```

Requires `ui:message-actions`.

## `api.ui.registerComposerAction`

Adds buttons above the composer input.

```js
api.ui.registerComposerAction({
    id: "insert-wave",
    label: "Wave",
    run: ({ insertText }) => {
        insertText("*waves*");
    },
});
```

Context includes:

- `draft`
- `setDraft`
- `insertText`
- `submit`
- `snapshot`

Requires `ui:composer`.

## `api.ui.registerComposerOption`

Adds items to the composer options menu.

```js
api.ui.registerComposerOption({
    id: "insert-scene-break",
    label: "Scene break",
    renderIcon: () => api.ui.h("span", { "aria-hidden": "true" }, "+"),
    run: ({ insertText }) => {
        insertText("\n\n---\n\n");
    },
});
```

Context matches `registerComposerAction`:

- `draft`
- `setDraft`
- `insertText`
- `submit`
- `snapshot`

Requires `ui:composer`.

## `api.ui.setComposerState`

Overrides the composer UI while the plugin is active.

```js
api.ui.setComposerState({
    disabled: true,
    placeholder: "Character is offline...",
});
```

Supported fields:

- `disabled`: disables message entry and sending when `true`.
- `placeholder`: replaces the composer placeholder text.

Composer state is runtime-only, scoped to the plugin, and cleared when the plugin is deactivated. If multiple plugins set composer state, any `disabled: true` disables the composer and the latest active placeholder wins.

Requires `ui:composer-state`.

## `api.ui.registerHeaderAction`

Adds a compact action button to the chat header.

```js
api.ui.registerHeaderAction({
    id: "open-lore",
    label: "Open lore",
    run: () => {
        api.ui.openModal({
            id: "lore-modal",
            title: "Lore",
            render: ({ close }) =>
                api.ui.h("button", { type: "button", onClick: close }, "Close"),
        });
    },
});
```

Requires `ui:header`. If the action opens a modal, the plugin also needs `ui:modals`.

## `api.ui.openModal`

Opens an app-hosted plugin modal. The returned function closes that modal.
Use `onClose` for plugin-owned workflows that must resolve or cancel pending work
when the user closes the modal, the plugin is deactivated, or the modal is closed
programmatically.

```js
const close = api.ui.openModal({
    id: "custom-dialog",
    title: "Custom Dialog",
    onClose: () => {
        console.log("Dialog closed.");
    },
    render: ({ close, snapshot }) =>
        api.ui.h("section", null, [
            api.ui.h("p", null, snapshot?.character.data.name ?? "No snapshot"),
            api.ui.h("button", { type: "button", onClick: close }, "Done"),
        ]),
});
```

Requires `ui:modals`.

## `api.ui.confirm`

Asks a yes/no question in an app-drawn dialog and resolves with the answer. Use it
instead of rendering a modal of your own for simple confirmations.

```js
const shouldDelete = await api.ui.confirm({
    title: "Delete image?",
    message: "This removes the generated image from the chat.",
    details: ["The file is deleted from the chat folder."],
    confirmLabel: "Delete",
    destructive: true,
});
```

`cancelLabel` defaults to `"Cancel"`, and `destructive: true` styles the confirm
button as dangerous.

Requires `ui:modals`.

## `api.ui.addStyles`

Injects CSS into the app page.

```js
api.ui.addStyles(`
  .my-plugin-text {
    color: #e1e7ff;
  }
`);
```

Prefer scoped class names to avoid affecting core UI accidentally.

Requires `ui:styles`.

## `api.chat.registerInputMiddleware`

Runs after the user submits a draft and before the user message is saved.

```js
api.chat.registerInputMiddleware((content, context) => {
    return content.replaceAll("{{char}}", context.character.data.name);
});
```

Return the modified content. Async functions are supported.

Requires `chat:input`.

## `api.chat.registerPromptMiddleware`

Runs after presets are compiled and before the provider request is sent.

```js
api.chat.registerPromptMiddleware((messages, context) => {
    return [
        ...messages,
        {
            role: "system",
            content: "Keep replies concise.",
        },
    ];
});
```

Messages use chat-completion roles:

- `developer`
- `system`
- `user`
- `assistant`

Requires `chat:prompt`.

## `api.chat.registerPromptContextMiddleware`

Runs before prompt budgeting and preset compilation. This is for trusted extensions that
need to adjust the structured prompt build context before history trimming.

```js
api.chat.registerPromptContextMiddleware((context) => ({
    ...context,
    messages: context.messages.slice(-20),
}));
```

Requires `chat:prompt-context`.

## `api.chat.registerPromptInjector`

Registers structured prompt injections before history budgeting. Injections are counted
against the active context budget unless `tokenBudgetBehavior` is set to
`"ignore-budget"`.

```js
api.chat.registerPromptInjector(() => [
    {
        id: "example-lore",
        source: "plugin",
        role: "system",
        content: "The city is built under glass.",
        anchor: "before-history",
        order: 100,
    },
]);
```

Requires `chat:prompt-inject`.

## `api.chat.registerOutputMiddleware`

Runs after the provider returns a response and before the character message is saved.
Output middleware is awaited, so long-running middleware can delay final message
saving. If a middleware opens a review modal or starts a cancellable workflow, it must
always resolve or reject on accept, reject, cancel, modal close, plugin deactivation,
and errors.

```js
api.chat.registerOutputMiddleware((content) => {
    return content.trim();
});
```

Named middleware can set a priority. Higher priority middleware runs first.

```js
api.chat.registerOutputMiddleware({
    id: "rewrite-review",
    priority: 50,
    async run(content, context) {
        if (context.trigger === "swipe") {
            return content;
        }

        console.log(context.chatId, context.targetMessageId);
        console.log(context.originalPromptMessages.length);
        return content.trim();
    },
});
```

Context includes:

- `chatId`
- `sourceChat`
- `targetMessageId`
- `trigger`
- `originalPromptMessages`
- `result`
- `character`
- `messages`
- `mode`
- `persona`
- `presetCollection`
- `userStatus`

This is the right hook for cleanup, censorship, formatting, translation, or test transformations.

Requires `chat:output`.

## `api.chat.registerMessageUpdateMiddleware`

Runs synchronously whenever an existing message changes through the core message
operations: editing its content, selecting or creating a swipe, or updating its
content, reasoning, status, or attachments. It does not run for newly created or
deleted messages. Return a replacement message to modify the saved update, or
`undefined` to leave it unchanged.

```js
api.chat.registerMessageUpdateMiddleware((message, context) => {
    if (context.kind !== "edit") return;

    return {
        ...message,
        metadata: { ...message.metadata, editedByPlugin: true },
    };
});
```

Context includes the containing `chat`, the read-only `previousMessage`, and `kind`
(`"edit"`, `"swipe"`, or `"update"`). The message ID must remain unchanged. This
hook is synchronous so streaming and swipe navigation stay responsive; errors are
logged and do not interrupt the message update.

Requires `chat:message-update`.

## `api.presets.registerMacro` and `api.presets.resolveMacros`

Adds a macro that works in presets and user text macro resolution.

```js
api.presets.registerMacro("mood", (context) => {
    return context.mode === "rp" ? "dramatic" : "casual";
});
```

Requires `presets:macros`.

Users can then write:

```txt
{{mood}}
```

Resolve SmileyChat macros against the current app snapshot when a plugin needs to
build temporary prompts for `api.model.generate`.

```js
const prompt = api.presets.resolveMacros(
    "Rewrite the latest {{char}} reply for {{user}}:\n{{last_char_message}}",
);
```

Pass partial context overrides for plugin-owned temporary workflows.

```js
const prompt = api.presets.resolveMacros(
    "Transform this as {{char}}:\n{{last_message}}",
    {
        messages: snapshot.messages.slice(-4),
        metadata: { reason: "post-processing" },
    },
);
```

`resolveMacros` uses the active snapshot by default and includes registered plugin
macros. It does not compile presets or run prompt middleware.

## `api.presets.compileMessages`

Compiles one saved preset into ordered chat-completion messages, the same output the
app builds when it sends a normal chat request. Pass `undefined` as the preset to
compile the default prompt order.

```js
const messages = api.presets.compileMessages(undefined, {
    character: snapshot.character,
    messages: snapshot.messages,
    mode: snapshot.mode,
    personaName: snapshot.persona.name,
    personaDescription: snapshot.persona.description,
    userStatus: snapshot.userStatus,
    historyMessages: snapshot.messages.slice(-8),
});
```

`messages` is the full session used for macro resolution; the optional
`historyMessages` is the budget-selected slice actually inserted as chat history. The
rest of the context supplies the character, mode, persona details, and user status that
macros resolve against. `formatting` and `isTextCompletion` are optional and let a
plugin compile for a text-completion provider. Compilation applies the preset's prompt
order, roles, macros, and preset prompt injections, but does not run plugin prompt
middleware or plugin prompt injectors.

Requires `presets:compile`.

## `api.commands.register`

Registers a slash command the composer runs when the user types `/name` in the draft.
The command name is validated as 1-32 characters of `a-z`, `0-9`, `_`, or `-`, and a
description is required. The returned function unregisters it.

```js
const unregister = api.commands.register({
    name: "mood",
    description: "Set the scene mood",
    run(argumentsText, { draft, snapshot }) {
        console.log(argumentsText, draft, snapshot.mode);
    },
});
```

`run` receives the text after the command name and the current draft plus app
snapshot.

Requires `commands:register`.

## `api.connections.registerProvider`

Adds a connection provider without editing SmileyChat source.

```js
api.connections.registerProvider({
    id: "example-provider",
    label: "Example Provider",
    defaultConfig: {
        baseUrl: "https://example.test/v1",
        model: "example-model",
    },
    createAdapter(profile) {
        return {
            id: "example-provider",
            label: "Example Provider",
            // Use "text-completion" when the provider expects one serialized prompt.
            promptMode: "chat",
            async generate(request) {
                return {
                    provider: "example-provider",
                    model: String(profile.config.model ?? ""),
                    message: "Example response",
                };
            },
        };
    },
    renderSettings({ profile, onChange, onSave, onTest, disabled }) {
        return api.ui.h("section", { className: "connection-provider-panel" }, [
            api.ui.h("label", null, [
                "Model",
                api.ui.h("input", {
                    value: profile.config.model ?? "",
                    disabled,
                    onInput: (event) =>
                        onChange({
                            ...profile.config,
                            model: event.currentTarget.value,
                        }),
                }),
            ]),
            api.ui.h("div", { className: "button-row" }, [
                api.ui.h("button", { type: "button", disabled, onClick: onSave }, "Save"),
                api.ui.h("button", { type: "button", disabled, onClick: onTest }, "Test"),
            ]),
        ]);
    },
    async testConnection(profile) {
        return `${profile.name} is configured.`;
    },
});
```

Set `promptMode` to `"text-completion"` for providers that expect a single
instruct-formatted prompt instead of discrete chat messages. SmileyChat then
compiles the active preset using its story-string flow, applies text-completion
prompt injections, trims against the serialized prompt, and supplies the result
through `request.promptMessages`. The active formatting settings and resolved
stop sequences are available as `request.formatting` and
`request.generation?.stopSequences`.

Provider adapters run in the browser. Built-in providers use the local server
generation path, while registered plugin providers receive generation requests
directly through their `createAdapter` result.

### `api.connections.hasApiKey` and `api.connections.getProfileWithSecrets`

Read a saved connection profile from inside a plugin. `hasApiKey` reports whether a
key exists for the profile; `getProfileWithSecrets` returns a detached copy of the
profile including its key.

```js
if (api.connections.hasApiKey(profileId)) {
    const profile = api.connections.getProfileWithSecrets(profileId);
    const key = profile?.apiKey;
}
```

Requires `connections:secrets` declared _and_ approved by the user in Options >
Plugins > Approvals. Bundled core extensions ship with the approval already in place.

## `api.formatting`

Text-completion providers can reuse the built-in instruct serializer rather than
maintaining their own templates.

```js
const prompt = api.formatting.formatTextCompletionPrompt(
    request.promptMessages ?? [],
    request.formatting ?? { instructTemplate: "auto" },
    String(profile.config.model ?? ""),
);
```

`formatTextCompletionPrompt` handles `custom`, `none`, and built-in/automatic
instruct templates. `formatInstructPrompt` and `formatCustomInstructPrompt` are
also exposed when a provider needs to select one explicitly.

Requires `connections:providers`.

## `api.tools.registerTool`

Registers a callable tool that can be invoked during generation or by tool calling workflows (such as Model Context Protocol or custom tool-enabled adapters). Returns a disposer function.

```js
const unregister = api.tools.registerTool({
    name: "roll_dice",
    description: "Rolls dice using standard notation like 2d6+3.",
    parameters: {
        type: "object",
        properties: {
            dice: { type: "string", description: "Dice notation (e.g. 1d20)" },
        },
        required: ["dice"],
    },
    run: async (args, context) => {
        return `Rolled ${args.dice}: Result = 14`;
    },
});
```

`run` may return a string or a structured result:

```js
return {
    content: "Created the requested image.",
    images: [imageDataUrl],
    imageContext: "blue-haired character taking an indoor handheld selfie",
    suppressHistoryProtocol: true,
};
```

Structured result fields:

- `content`: Required tool-result text used for the immediate continuation.
- `images`: Optional image URLs or base64 data URLs. SmileyChat copies generated images into the active chat's local attachment storage and removes the original image data from the persisted tool result.
- `imageContext`: Optional compact text used in place of tool-produced image bytes when the completed message is compiled into later prompts. SmileyChat places it in a separate internal system message rather than in the assistant's conversational content. Use it for tags, a caption, or another durable visual memory. It does not affect normal user-uploaded images.
- `suppressHistoryProtocol`: When `true`, the completed assistant tool-call frame and tool-result frame are not replayed into later prompts. The immediate continuation still receives a valid tool result. This is useful for media tools whose transport messages would otherwise add repeated `(empty)`, success, or error boilerplate to history.

For an image-producing tool, use `imageContext` and `suppressHistoryProtocol` together. The saved chat still retains tool activity for UI and diagnostics, while future model context contains the final assistant message plus a separate internal visual-continuity message.

Requires `tools:register`.

## `api.settings`

Registers and manages plugin settings with automatic persistence, in-memory caching, normalization, validation, and change subscriptions.

```js
const settingsHandle = await api.settings.register({
    key: "settings", // optional, defaults to "settings"
    defaultValues: { enabled: true, threshold: 10 },
    normalize: (raw) => ({
        enabled: Boolean(raw?.enabled),
        threshold: Number(raw?.threshold ?? 10),
    }),
    validate: (val) => {
        if (val.threshold < 0) return "Threshold must be positive.";
    },
});

// Synchronously read cached settings
const current = settingsHandle.get(); // or api.settings.get()

// Programmatic updates persist immediately. Settings-panel edits are debounced.
await settingsHandle.set({ threshold: 20 }); // or api.settings.set({ threshold: 20 })

// Subscribe to settings updates
const unsubscribe = settingsHandle.subscribe((newSettings) => {
    console.log("Settings changed:", newSettings);
});
```

`defaultValues` are used when the storage key has no saved value. `normalize`
runs after loading and before every write, making it suitable for sanitization
and migrations. `validate` may return an error string, throw, or return a
promise; rejected values are not persisted.

Object updates are shallow-merged with the current value. Arrays, primitives,
and other non-object values are replaced.

The handle returned by `register` is bound to its registration key:

```js
settingsHandle.get();
await settingsHandle.set(patchOrNext);
const unsubscribe = settingsHandle.subscribe(listener);
```

The plugin-wide API accepts an optional key, which defaults to `"settings"`:

```js
api.settings.get("advanced");
await api.settings.set(patchOrNext, "advanced");
const unsubscribe = api.settings.subscribe(listener, "advanced");
```

Programmatic `set` calls persist immediately and resolve with the normalized
saved value. Edits made through a managed settings panel are debounced by 700ms.
Subscribers run after a successful write and also receive changes made through
the managed panel.

## `api.storage`

Plugin-owned JSON storage.

```js
const settings = await api.storage.getJson("settings", {
    enabled: true,
});

await api.storage.setJson("settings", {
    ...settings,
    enabled: false,
});

await api.storage.remove("settings");
```

Data is stored through:

```txt
userData/plugins/{pluginId}/data/{key}.json
```

Core extension storage uses:

```txt
userData/settings/core-extensions/{pluginId}/{key}.json
```

Keys are sanitized by the server.

Storage can also be snapshotted by SmileyChat's plugin profile UI. Profile application may overwrite a plugin's storage with a saved snapshot, then reload the plugin if it is enabled.

## `api.events`

Simple plugin event bus.

```js
const off = api.events.on("my-plugin:changed", (payload) => {
    console.log(payload);
});

api.events.emit("my-plugin:changed", { ok: true });
```

Use namespaced event names to avoid collisions.

Requires `events`.

## `api.services`

Shared capabilities: one plugin registers a named service, another consumes it. Both sides declare the capability in `plugin.json` - the provider in `provides`, the consumer in `requires` - and the runtime checks that declaration on every `provide` and `use` call. The check keeps the Store and Options honest about what a plugin does; it is a declaration check, not a sandbox. Plugins share one page and are trusted code, so a capability grants no power a plugin could not take by itself.

Signatures:

```ts
provide<K extends keyof KnownServices>(capability: K, implementation: KnownServices[K], options?: ProvideServiceOptions): ServiceProvision;
provide<T>(capability: string, implementation: T, options?: ProvideServiceOptions): ServiceProvision;

use<K extends keyof KnownServices>(capability: K): ServiceHandle<KnownServices[K]>;
use<T = unknown>(capability: string): ServiceHandle<T>;
```

The types live in `src/lib/plugins/service-types.ts`.

### `api.services.provide`

Registers the implementation of a capability this plugin declared:

```js
const provision = api.services.provide(
    "embeddings",
    {
        info: () => ({ modelId: "local:embeddinggemma-2", label: "EmbeddingGemma 2" }),
        embed: async (texts, { role }) => texts.map((text) => embedOne(role, text)),
    },
    {
        // Optional; must match the version declared in `provides`.
        version: 1,
        // Optional; defaults to { state: "ready" }.
        status: { state: "starting", message: "Loading the model" },
    },
);

provision.setStatus({ state: "ready" }); // once it can serve requests
provision.notifyChanged(); // e.g. the model changed but the state did not
provision.dispose(); // unregister; the app also does this when the plugin is disabled
```

`provide` throws when the capability is not listed in the manifest's `provides`, when `version` disagrees with the declared version, or when the implementation is empty. Registering the same capability twice from one plugin replaces the first registration instead of failing.

### `api.services.use`

Returns a handle for a capability this plugin declared in `requires`, hard or soft. The handle exists even before a provider does:

```js
const handle = api.services.use("embeddings");

handle.capability; // "embeddings"
handle.status(); // { state: "missing" } until a provider registers
handle.get(); // the active implementation, or undefined
handle.require(); // the active implementation, or throws
const off = handle.onChange((status) => {
    // a provider registered, went away, changed status, or switched
});
```

- `status()` is cheap; call it whenever you need the current answer. It returns `{ state, message?, providerId? }`, where `state` is `ready`, `starting`, `unavailable`, or `missing` when nothing is registered at the declared version.
- `get()` returns the active implementation or `undefined`; `require()` throws an `Error` named `ServiceUnavailableError` that also carries `capability`.
- `onChange(listener)` fires on registration, removal, status changes, `notifyChanged`, and when the active provider switches. It returns an unsubscribe function, and the app drops the subscription when the plugin is disabled. It stays quiet when the status a listener would see did not change.

`use` throws when the capability is not listed in `requires`. An `optional` requirement uses the same call; only the manifest differs.

Status semantics:

- `ready`: the provider can serve requests now.
- `starting`: registered but not usable yet, such as a model still loading.
- `unavailable`: registered but cannot serve; `message` says why in words a user can act on.
- `missing`: consumer side only, nothing provides the capability at that version.

Provider selection: when several enabled plugins provide the same capability at the same version, a `ready` provider beats `starting`, which beats `unavailable`, and ties go to the lowest plugin id, so the choice is stable.

### The `embeddings@1` contract

`info()` is cheap and synchronous; re-read it after `onChange`:

```js
const info = handle.require().info();
// { modelId: "local:embeddinggemma-2", label: "EmbeddingGemma 2", family: "gemma", dimensions: 768 }
```

`modelId` identifies the vector space. Vectors from different `modelId`s must never be compared, so a consumer keys stored vectors on it and rebuilds when it changes; it is stable for the same model and settings. `family` and `dimensions` may be absent, and `maxInputChars` is the longest single text the provider accepts when it knows it. `remote` is `true` when the texts you pass leave the device (an API endpoint): treat bulk or automatic use as something that can cost money and share the user's text, and ask or cap it. Absent or `false` means the provider keeps them local.

`embed(texts, options)` resolves in input order with finite, unit-length vectors of one size:

```js
const [queryVector] = await handle.require().embed([question], {
    role: "query", // "document" for text you store, "query" for text you search with
    // instruction: task text for models that take one; providers may ignore it
    // signal: AbortSignal
});
```

`role` matters: the provider applies whatever prefix or instruction the model expects. A consumer stores text embedded as `document` and searches with `query`, or similarity drifts.

`embed` rejects with an `Error` carrying `code` and `hint`. Codes: `auth`, `unreachable`, `not-found`, `rate-limit`, `server`, `bad-response`, `timeout`, `aborted`, `too-long`, `not-ready`, `not-installed`. Show `hint` to the user and branch on `code`.

### Namespaced capabilities

SmileyChat defines only `embeddings`. Any other id carries a dot and belongs to its author, who also owns the contract: a plugin that provides `acme.sql@1` and a plugin that requires it exchange whatever object they agree on, and the app checks only the id and the major version.

```js
// provider: plugin.json -> "provides": ["acme.sql@1"]
api.services.provide("acme.sql", { query: (sql) => runQuery(sql) });

// consumer: plugin.json -> "requires": ["acme.sql@1"]
const db = api.services.use("acme.sql").require();
const rows = await db.query("select 1");
```

Both sides ship their own types; there is no shared contract in SmileyChat for them to import.

### A provider and a consumer

Provider `plugin.json`:

```json
{ "provides": ["embeddings@1"] }
```

```js
export function activate(api) {
    const model = loadModel();
    const provision = api.services.provide(
        "embeddings",
        {
            info: () => ({ modelId: `local:${model.id}`, label: model.name }),
            embed: async (texts, { role, signal }) =>
                model.batch(
                    texts.map((text) => model.prefix(role, text)),
                    { signal },
                ),
        },
        { status: { state: "starting", message: "Loading the model" } },
    );

    model.ready.then(() => provision.setStatus({ state: "ready" }));

    return () => provision.dispose();
}
```

Consumer `plugin.json`:

```json
{ "requires": ["embeddings@1"] }
```

```js
export function activate(api) {
    const handle = api.services.use("embeddings");
    let index;

    const off = handle.onChange((status) => {
        index = status.state === "ready" ? buildIndex(handle.require()) : undefined;
    });

    return () => off();
}
```

A consumer with a hard requirement does not need the else branch: the app refuses to enable and activate it without a provider. An `optional` one needs it, and keeps working while `status()` says `missing`.

## `api.host`

Calls the plugin's own server module (`serverMain`) through the app.

```js
const response = await api.host.fetch("/status");

if (response.ok) {
    const status = await response.json();
    console.log(status);
}
```

Requires `server:process` declared and approved. Core extensions cannot run a
server module, so they are refused.

`path` is relative to the plugin's server module, so it must start with a single
`/`. SmileyChat refuses `//`, backslashes, control characters, malformed
percent-encoding, and `.`/`..` segments, including percent-encoded ones, before
sending anything. Query strings are allowed and are passed through untouched.

`init` accepts the usual `RequestInit` fields, except `credentials` and `mode`,
which are ignored: the request always uses the app's own credentials and mode.
The promise resolves with whatever the module's `handle()` returned, including a
`503` when the module is not running or a `404` when it has no `handle()`.

The module decides what it exposes. A handler must not do state-changing work on
`GET`, must treat request data and its `data/` folder as untrusted input, and must
not assume a trusted caller: anything that can use this app can reach the route.

The TypeScript shape is generated into `types/smileychat-plugin-api.d.ts` with
`bun run plugin-types`. The generated file is committed so plugin authors can read
the API without building the app.

Regenerating it is automatic: a pre-commit hook (`.githooks/pre-commit`, installed
by `bun install`, or by `bun run setup:hooks` in a clone that predates it)
rebuilds the file whenever a commit stages a TypeScript file and stages the result
with it. On a push to `main` CI regenerates and commits the file itself when it is
still stale, so a type change no longer needs a separate "regenerate API typings"
commit to turn the pipeline green. Pull requests only run the check
(`bun run plugin-types:check`), so run `bun run plugin-types` before pushing from a
branch. Skip the hook with `SMILEYCHAT_SKIP_PLUGIN_TYPES=1` when a commit should
not touch the generated file.

## Server modules

A plugin can ship one ESM module that runs in the SmileyChat server process
instead of the browser page. The manifest points at it with `serverMain`, and the
module exports `activate`.

```js
// server/main.js
export async function activate(host) {
    host.logger.info(`Starting with data in ${host.dataDir}`);

    return {
        async handle(request, subpath) {
            if (subpath === "/status") {
                return Response.json({ pid: process.pid });
            }

            return new Response("Not found", { status: 404 });
        },
        dispose() {
            // release anything activate() opened
        },
    };
}
```

`activate(host)` may return `{ handle, dispose }`, both optional. `handle`
receives the raw `Request` and the plugin-relative subpath, and must return a
`Response`; anything else is reported as a failure. `dispose` runs before the
module is stopped and its processes are killed.

The host object:

- `pluginId`: the plugin's manifest ID.
- `dataDir`: absolute path of the plugin's `data/` folder, created if missing.
  This is the only place the module should keep user data.
- `logger`: `debug`, `info`, `warn`, `error`, writing to the `plugins` subsystem
  with a `Plugin server <id>:` prefix. Child process output goes here too.
- `spawn(command, args?, options?)`: starts a program and returns
  `{ pid, exited, kill() }`. Arguments are passed as an argv list with no shell,
  so `.cmd` shims, shell builtins, and globs are not resolved: pass the real
  executable. `options.cwd` defaults to the plugin folder, and `options.env` is
  added on top of the server's environment. Children are tracked and stopped with
  the module. On Windows each spawned process is killed with its whole process tree
  (`taskkill /F /T`) and also joins SmileyChat's kill-on-close job object, so
  descendants go too. On Linux, macOS, and Termux only the process the plugin
  spawned is killed: a child that starts a wrapper script or launcher must `exec`
  the real program, or stop its own grandchildren in `dispose()`, otherwise those
  descendants can survive. Spawning after a stop throws.

Limits: `activate` gets 15 seconds, `dispose` 5 seconds, and a killed process gets
up to 3 seconds to exit before the module stops waiting for it. Errors from
`activate`, `dispose`, and `handle`
are caught and logged instead of escaping into the server. A failed `activate`
shows on the plugin card through `serverStatus`, and a failed `handle` answers
`500` with `{ "error": "Plugin server request failed." }`. Requests to a module
that is not running answer `503`, and a module without `handle` answers `404`.

Restarts are decided from the plugin version and the `serverMain` entry file's
modification time and size only. Editing a helper module that the entry imports is
not noticed: the running module keeps the old code until the plugin version changes,
the plugin is toggled, or SmileyChat restarts. The same signature is why a failed
start is not retried while the version and entry file stay the same.

### Where the code is loaded from

Bun caches evaluated ES modules for the life of the process and ignores `?v=`
query strings, so a restart would otherwise keep running the code from a previous
install. Each start therefore copies the plugin folder, except `data/`, into a
private directory under the OS temp dir (`<tmp>/smileychat-plugin-runtime/<id>/<token>`),
imports the module from that copy, and deletes it on stop. Leftovers from a crash
are swept at the next start.

Consequences worth designing around:

- `import.meta.url` points at the copy, not at `userData/plugins`.
- User data must go through `host.dataDir`; writing next to the module is
  writing into a throwaway copy.
- Bare imports resolve against the copy of the plugin folder, so the artifact has to
  ship or bundle what the module imports. SmileyChat's own dependencies are not
  available to it.
- Module-level state does not survive a restart: every start imports a fresh copy.
- A large plugin folder is copied again on every start.

If the copy itself fails, the module is imported from the real plugin folder
instead, and the log warns that a restart may reuse previously cached code.

### Verification status

What has actually been run, on a Windows build of the app with a probe plugin:
grant and revoke, `api.host.fetch`, disable/revoke/uninstall killing the spawned
child, a hard kill of the app taking the child down through the job object, start
at boot, `SIGBREAK` shutdown running `dispose` and killing the child, and the
privileged gate from a non-loopback address. `bun test` covers the runtime, sync,
grants, and installer modules.

What that does not prove:

- Linux, macOS, and Termux: nothing was run on those platforms. The non-Windows
  kill path (`SIGKILL` to the spawned pid only) and the process behaviour around it
  are untested on a real host; CI runs only on `main` pushes and pull requests, not
  on pushes to feature branches.
- Installing a server-module plugin from a real ZIP through the Store or the manual
  artifact flow in the built app: the installer's HTTPS-only policy and host
  allowlist prevented it. ZIP install, update, and uninstall are covered only by
  unit tests using ZIPs in temp folders; the app test used a local folder with
  install metadata.
- Shutdown through `SIGINT`, `SIGTERM`, and `SIGHUP`: they share the handler that
  `SIGBREAK` exercised. The 4.5 s shutdown cap and the 15 s `activate` timeout are
  implemented but not exercised by any test.
- Updating an approved plugin from a remote client through the real update route:
  the gate is covered by unit tests, not by a request against a running server.
- The UI check covered two widths (390 and 1440 px) in the dark theme only.

Plugin capabilities are a newer surface than the rest of this page:

- `bun test` covers the declaration parser and the requirement graph (`capabilities.test.ts`), the runtime registry, provider selection and notifications (`services.test.ts`), activation order and blocked plugins (`activation.test.ts`, `runtime.test.ts`), the server gates and error shapes (`plugins.test.ts`, `plugin-uninstall.test.ts`, `plugin-server-sync.test.ts`), and the wording Options uses (`plugin-requirements.test.ts`).
- Verified in a browser on a throwaway copy of the built app, with a mock provider and a hard and a soft consumer installed as local plugins: the provider activates before its consumers, the details pane lists Provides and Requires, disabling the provider asks first and disables only the hard consumer (the soft one sees `missing`), and enabling the consumer is blocked with a reason until "Enable <provider> too" turns both on in order.
- Also verified on a throwaway copy of the built app with the real Smiley Local Engine 0.1.0 and Semantic Memory 0.2.0 packages (unzipped into `userData/plugins`) and a stub OpenAI-compatible `/embeddings` endpoint: enabling Semantic Memory first answers `409`, the engine imports the old Semantic Memory settings and moves its installed files, Semantic Memory indexes the chat through the capability, and disabling the engine reports Semantic Memory in `cascadeDisabled`.
- Verified against the published registry and the v1.4.0 release assets on a throwaway copy of the built app, through the install API: a plain Semantic Memory install answers `409` `requirements-missing` naming the engine, `withRequirements` installs the engine first and enables it, and uninstalling the engine disables Semantic Memory. The Store's dialogs were not driven with the real registry.
- Not yet verified in the running app: the engine's local llama.cpp path (build and model download, `llama-server`), and Linux, macOS and Termux.

## Local Plugin API Routes

These routes are used by the app and plugin runtime:

- `GET /api/plugins`: discover bundled core extensions and installed local plugin manifests.
- `PUT /api/plugins/{pluginId}`: enable or disable one plugin with `{ "enabled": true }` or `{ "enabled": false }`. Enabling a plugin whose hard capability requirement no enabled provider meets answers `409` with `{ error, code: "requirements-unmet", unmet: [{ capability, version, state, providers }] }`, where `state` is `provider-disabled`, `version-mismatch`, or `no-provider`. Disabling always succeeds and returns `cascadeDisabled`: the enabled plugins it switched off because they needed a capability this one provided.
- `GET /api/plugins/registry`: load the verified extension registry.
- `POST /api/plugins/install`: install one registry plugin with `{ "pluginId": "..." }`, or install one manual HTTPS ZIP artifact with `{ "artifactUrl": "..." }` when `SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS=true`. A plugin with hard capability requirements answers `409` with `{ error, code: "requirements-missing", install, enable, unresolved }` - the registry plugins it would install, the installed plugins it would enable, and the requirements nothing can provide. Add `"withRequirements": true` to the same body to install the providers from the registry and enable the installed ones before the target; the answer then also carries `installedRequirements` and `enabledRequirements`.
- `POST /api/plugins/{pluginId}/update`: update a plugin installed by SmileyChat using `smileychat-install.json`. The body is optional; send `{ "withRequirements": true }` to resolve the new version's capability requirements the way an install does. A Store update whose requirements cannot be met without that flag answers the same `409` with `code: "requirements-missing"`, and the flag adds `installedRequirements` and `enabledRequirements` to the answer.
- `DELETE /api/plugins/{pluginId}`: uninstall a plugin installed by SmileyChat. Refuses core extensions and local folders without `smileychat-install.json`, keeps the plugin's `data/` folder unless `?deleteData=true`, and revokes its runtime grants. Plugins that needed a capability the removed plugin provided are disabled first, never uninstalled, and the answer lists them in `cascadeDisabled`.
- `POST /api/plugins/fetch`: SSRF-guarded outbound fetch for trusted local plugins with `network:fetch`, gated by `SMILEYCHAT_PLUGINS_ALLOW_OUTBOUND_FETCH=true`.
- `GET /api/plugins/profiles`: load plugin profile state plus built-in profile definitions.
- `PUT /api/plugins/profiles`: save plugin profile state.
- `DELETE /api/plugins/profiles/{profileId}`: delete a user plugin profile.
- `GET /api/plugins/grants`: read the runtime permissions the user approved per plugin.
- `PUT /api/plugins/grants/{pluginId}`: replace one plugin's approved runtime permissions. Send `{ "permissions": [] }` to revoke. Adding `server:process` requires privileged access.
- `GET /api/plugins/{pluginId}/host` and `/api/plugins/{pluginId}/host/*`: forward a request to the plugin's server module for every method (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`). The subpath is passed to the module untouched; `.`/`..` segments, backslashes, and malformed percent-encoding are rejected with `400`. Normal API auth, host rules, rate limiting, and CSRF on unsafe methods apply, and a browser request whose `Sec-Fetch-Site` header is not `same-origin` or `none` is rejected with `403`. The route is not behind the privileged gate.
- `GET /api/plugins/{pluginId}/storage`: load a full plugin-owned JSON storage snapshot.
- `PUT /api/plugins/{pluginId}/storage`: replace a full plugin-owned JSON storage snapshot.
- `GET /api/plugins/{pluginId}/storage/{key}`: load one plugin-owned JSON value.
- `PUT /api/plugins/{pluginId}/storage/{key}`: save one plugin-owned JSON value.
- `DELETE /api/plugins/{pluginId}/storage/{key}`: delete one plugin-owned JSON value.
- `POST /api/plugins/{pluginId}/logs`: submit client-side plugin telemetry and diagnostics to the server logger.

Provider adapter testing and plugin providers run directly in the browser, while native chat generation uses the local server's `/api/generate` endpoint so saved API keys never reach a remote browser.
