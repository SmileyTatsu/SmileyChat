# Plugin Manifest

Each plugin needs a `plugin.json` file at the root of its plugin folder.

```json
{
    "id": "example-plugin",
    "name": "Example Plugin",
    "version": "1.0.0",
    "description": "Short description shown in Options > Plugins.",
    "main": "dist/index.js",
    "styles": ["dist/style.css"],
    "icon": "assets/icon.png",
    "permissions": ["chat:output", "ui:styles"],
    "enabled": true,
    "category": "interface"
}
```

## Fields

`id`

Stable plugin identifier. Use lowercase letters, numbers, hyphens, or underscores. Do not change it after users install the plugin because storage is keyed by plugin ID.
If the field is omitted or blank, SmileyChat falls back to the plugin folder name during manifest normalization.

`name`

User-facing plugin name.

`version`

User-facing version string. SmileyChat displays it but does not enforce semver yet.

`description`

Optional text shown in Options > Plugins.

`apiVersion`

Optional version of the plugin API contract the plugin was built against. Missing means `1`, which is the contract every plugin has used so far. A plugin that targets a newer contract than this SmileyChat build exposes is refused instead of being activated against an API it does not know.

`minAppVersion`

Optional oldest SmileyChat release that can run the plugin, as a version such as `0.0.6`. SmileyChat rejects a manifest whose `minAppVersion` is newer than the running app, and the Extension Store disables **Install** with the same reason. A malformed value is an error, not a silent skip.

A plugin that uses `serverMain` should set `minAppVersion` to the first SmileyChat release that includes plugin server modules, so the Store does not offer it to a build that would ignore the field. Older builds ignore `serverMain` entirely and expose no `api.host`.

`provides`

Optional list of capabilities this plugin registers at runtime through `api.services.provide`. An entry is `"embeddings@1"` or `{ "id": "embeddings", "version": 1 }`; an omitted `version` means `1`, and the version the plugin registers must match the declaration.

Capability ids use lowercase letters, digits, `-`, and `.`, start with a letter, never start or end with a separator or repeat one, and are at most 64 characters long. An id without a dot belongs to SmileyChat: `embeddings` is the only one today, and its contract is the `EmbeddingsService` type documented in the [Plugin API Reference](api-reference.md#apiservices). Anything else must be namespaced, such as `acme.sql`, so two plugins cannot claim the same name.

`requires`

Optional list of capabilities the plugin reads through `api.services.use`. An entry is `"embeddings@1"` for a hard requirement, or `{ "capability": "embeddings", "version": 1, "optional": true }` for a soft one.

A hard requirement has to hold before the plugin may run: an enabled, compatible plugin must provide the same capability **at the same major version**. `@2` is a different contract, not a minimum. Without one the plugin cannot be enabled — the server answers `409` with `code: "requirements-unmet"` and the unmet list, and Options > Plugins shows the reason — and it is not activated at startup. A soft requirement never blocks: the plugin runs without a provider and reacts to one appearing through the handle's `onChange`.

The version is a whole number of `1` or higher and names the contract's major. There are no minor capability versions and no version ranges.

```json
{
    "id": "acme-sql",
    "name": "ACME SQL",
    "version": "1.0.0",
    "main": "dist/index.js",
    "requires": ["acme.sql@1"]
}
```

The two lists share one validator, and a malformed value is an error rather than a silent drop: a plugin that quietly lost a hard requirement would run without something it needs. Both fields must be lists; ids, versions, and `optional` must be valid; an id may not be listed twice; and a plugin cannot both provide and require the same capability. The failure reaches compatibility checking as `<name> declares invalid capabilities: <reason>`, so the plugin is listed as incompatible with that reason, the installer refuses the ZIP, and the Store disables **Install**. Registry entries go through the same parser, where a malformed value invalidates the whole entry (`502`).

Registry entries mirror these declarations. An entry may carry `provides` and `requires` in the same two forms, so the Store can show them before the artifact is downloaded and resolve the requirements in advance; an artifact may require only what its entry lists. See [Capability requirements](distribution.md#capability-requirements).

Options > Plugins shows a **Provides** row and a **Requires** row on the plugin card and in the Store, blocks the toggle of a plugin with an unmet hard requirement and offers **Enable <provider> too** when turning an already installed provider on is all that stands in the way, and asks for confirmation before disabling or uninstalling a plugin that enabled plugins depend on (the answer's `cascadeDisabled` lists what it switched off). A missing provider the registry can supply reads as **Install <provider> from the Store**.

Recommended practice:

- A consumer that cannot work without a provider should declare the requirement hard and let the app enforce it, instead of handling a missing provider itself.
- A plugin that keeps working with less should declare `optional: true` and treat the handle's state as normal: read `status()` before using it and subscribe with `onChange`, never check only once in `activate`, because a provider can be enabled, disabled, or replaced while the app runs.
- A provider should list only capabilities it can actually register, and call `setStatus` — or `notifyChanged` when only `get()` changed, such as the model in use — so consumers do not act on a stale `ready`.

`main`

Path to the browser ESM entry file, relative to the plugin folder.
If omitted or blank, SmileyChat falls back to `dist/index.js`.

`serverMain`

Optional path to an ESM module that the Bun server runs on this machine, relative to the plugin folder. The path rules match `main` and `styles`: relative only, no drive letter, no backslashes, no `.`, `..`, or empty segments, and the file must stay inside the plugin folder. The file must also exist in the installed artifact.

Declaring `serverMain` requires the `server:process` permission in the same manifest. A Store or manual install that ships a server module without it is rejected with `400`. For a local folder, the plugin stays listed and its browser half still loads, but the module is dropped and the plugin card reports `serverStatus` with `state: "error"`; the module never runs.

```json
{
    "id": "example-plugin",
    "name": "Example Plugin",
    "version": "1.0.0",
    "minAppVersion": "0.0.6",
    "main": "dist/index.js",
    "serverMain": "server/main.js",
    "permissions": ["server:process"]
}
```

The permission is only a declaration. The module starts after the user approves it separately in Options > Plugins (see [Plugin Security](security.md#server-modules)). The contract for the module itself is documented in the [Plugin API Reference](api-reference.md#server-modules).

Discovery adds a computed `serverStatus` to the manifest that `GET /api/plugins` returns: `state` (`running`, `stopped`, or `error`), `error` when the start failed, and `lastRequestError` from the most recent failed `/host` request. SmileyChat never writes `serverStatus` to `plugin.json`.

`styles`

Optional list of CSS files, relative to the plugin folder. SmileyChat injects them before activating the plugin.
Plugins that define `styles` must include the `ui:styles` permission.

`icon`

Optional path to a square image inside the plugin folder (`assets/icon.png`). PNG, WebP, and SVG all work: the app renders it through an `<img>`, so SVG cannot run script. Use at least 128×128. A missing, unsafe, or unreadable icon falls back to a monogram tile made from the plugin name, so the field is never required. Store entries also carry an optional `icon` URL in the registry, shown before the artifact is installed.

`permissions`

Optional list of permission labels. These are displayed to the user before install and enforced by the runtime for protected plugin APIs. If a plugin calls a protected API without the matching permission, that call throws and the plugin may show as a load error.

Store installs cross-check this list against the registry entry's optional `permissions` list. If the registry lists permissions for the artifact, a manifest that asks for anything else is rejected before it is installed.

Recommended labels:

- `state:read`
- `ui:settings`
- `ui:sidebar`
- `ui:character-details`
- `ui:header`
- `ui:modals`
- `ui:messages`
- `ui:message-actions`
- `ui:composer`
- `ui:composer-state`
- `ui:styles`
- `actions`
- `model:generate`
- `network:fetch`
- `chat:input`
- `chat:display`
- `chat:prompt-context`
- `chat:prompt-inject`
- `chat:prompt`
- `chat:output`
- `chat:message-update`
- `presets:macros`
- `presets:compile`
- `commands:register`
- `server:process`
- `connections:providers`
- `connections:secrets`
- `tools:register`
- `events`
- `storage`

`storage` is currently a user-visible label only. The storage API is available to loaded plugins without a separate runtime permission.

`model:generate` covers custom model requests plus related local model utilities:
`api.model.generate`, `api.model.estimateTokens`, and
`api.model.getContextBudget`.

`presets:compile` permits `api.presets.compileMessages`, which turns one saved preset
into the chat-completion messages the app would send for it.

`commands:register` permits `api.commands.register`, which adds a slash command the
composer runs when the user types `/name`.

`connections:providers` permits registering browser-run connection adapters. A
provider using `promptMode: "text-completion"` can use
`api.formatting.formatTextCompletionPrompt(...)` to serialize the active
instruct template and prompt messages.

`server:process` declares that the plugin runs code outside the browser: a server module, and any programs that module starts, on the user's computer. It is required for `serverMain` and for `api.host`, and it is one of the two permissions the user has to approve after install (the other is `connections:secrets`). Revoking the approval in Options > Plugins stops the module without uninstalling the plugin. The permission is per plugin ID, so it survives updates; uninstalling an installed plugin drops it, so a reinstall has to be approved again.

`connections:secrets` declares that the plugin reads saved connection secrets through
`api.connections.hasApiKey` and `api.connections.getProfileWithSecrets`. Like
`server:process`, the declaration alone is not enough: the user approves "Use
connection secrets" for that plugin in Options > Plugins > Approvals, and the key is
only handed out after that. Bundled core extensions ship with the approval in place.

`enabled`

Optional boolean. Defaults to `true`. The Options > Plugins toggle writes this field.

`category`

Optional category label used purely for grouping plugins in Options > Plugins. Does not affect permissions or trust. Defaults to `other` when omitted or unrecognized.

Accepted values:

- `interface` — visual UI additions, message renderers, themes, side panels.
- `input-output` — transforms drafts, prompts, chat messages, or rendered output.
- `automation` — performs app actions automatically or semi-automatically.
- `connections` — adds model providers or provider-specific adapters.
- `tools` — explicit user-triggered utilities, slash commands, dice rollers, exporters.
- `memory-lore` — context, lorebooks, summaries, retrieval, long-term memory.
- `other` — fallback for uncategorized plugins.

## Runtime URLs

The server exposes plugin files under:

```txt
/plugins/{pluginFolder}/...
```

Plugins should not hardcode absolute local filesystem paths.
