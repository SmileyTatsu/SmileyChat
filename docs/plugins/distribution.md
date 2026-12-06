# Plugin Distribution

SmileyChat supports three plugin distribution paths:

- Extension Store installs from the verified registry.
- Manual artifact installs from an HTTPS ZIP URL, only when explicitly enabled.
- Local folder plugins copied into `userData/plugins` for development.

End users should install prebuilt artifacts. SmileyChat does not run `git`,
`bun install`, `bun run build`, or any other plugin build command during install.

## Registry Format

Registry plugins use this shape:

```json
{
    "version": 1,
    "plugins": [
        {
            "id": "example-plugin",
            "name": "Example Plugin",
            "version": "1.0.0",
            "description": "Adds one useful extension.",
            "author": "Example Author",
            "category": "tools",
            "status": "verified",
            "repository": "https://github.com/example/example-plugin",
            "permissions": ["chat:output", "ui:settings"],
            "requires": ["embeddings@1"],
            "artifact": {
                "url": "https://github.com/example/example-plugin/releases/download/v1.0.0/example-plugin-1.0.0.zip"
            }
        }
    ]
}
```

Rules:

- `version` must be `1`.
- `id` must be a safe folder name and must match the packaged `plugin.json`.
- `status` must be `official` or `verified`.
- `category` must be one of SmileyChat's plugin categories.
- `artifact.url` must be an HTTPS `.zip` URL.
- `repository` is optional but recommended so users can inspect source.
- `icon` is optional: an HTTPS URL to a square image the Store shows before the
  plugin is installed. The manifest inside the artifact cannot be read until the
  download finishes, so the registry carries its own copy. After install the
  plugin's own `plugin.json` icon takes over.
- `permissions` is optional. When present it must be an array of up to 32 non-empty
  strings (64 characters each) and lists the permissions this artifact was reviewed
  for. SmileyChat rejects a Store install or update whose `plugin.json` requests any
  permission missing from this list, with a `400` naming the extra permissions. An
  empty array means the artifact must declare no permissions. Entries without the
  field still install, and the Store shows an explicit "Permissions not listed by the
  registry" warning before install. An artifact that ships a server module must list
  `server:process` both in `plugin.json` and in the registry entry's `permissions`.
- `provides` and `requires` are optional capability declarations, in the same two forms
  `plugin.json` accepts (`"embeddings@1"` or an object). Listing them lets the Store show
  what the artifact registers and needs before it is downloaded, and lets install resolve
  the requirements in advance. An artifact may require only what its entry lists, at the
  same version, and may not turn a listed-optional requirement into a hard one; an entry
  that lists no `requires` refuses an artifact that requires anything. `provides` does not
  have to match the entry, and a malformed declaration invalidates the entry.
- SHA-256 hashes are not required for release v1.
- Registry artifacts may be hosted on GitHub Releases (`github.com` and its
  `*.githubusercontent.com` asset redirects) or on the registry's own host. Any other
  artifact host must be added to `SMILEYCHAT_PLUGIN_REGISTRY_ALLOWED_HOSTS`
  (comma-separated). Every redirect hop is checked against the same list.

The registry is a curated trust list. It is not a sandbox and does not make plugin
code safe to install from unknown authors.

## Capability Requirements

A registry plugin can need a capability another plugin provides, declared in its entry's
`requires`. SmileyChat resolves that against what is installed and what the registry lists:

1. The entry is checked before the artifact is downloaded, so a plugin whose requirements
   cannot be met is refused without the download.
2. Without the flag, the request answers `409` with
   `{ error, code: "requirements-missing", install, enable, unresolved }`: `install` lists
   the registry plugins it would add (providers before their dependents, official entries
   first, then the lowest id), `enable` lists installed but disabled providers, and
   `unresolved` lists the requirements nothing available provides.
3. With `"withRequirements": true` in the install or update body, SmileyChat installs
   those providers, enables the installed ones, then installs the target. The answer adds
   `installedRequirements` and `enabledRequirements`.

The Store turns this into one action: **Install with <provider>** instead of **Install**,
with a line saying what else comes along, or the reason nothing available can satisfy a
hard requirement. Options > Plugins refuses to enable a plugin whose hard requirement is
unmet and explains why, and disabling or uninstalling a provider also disables the
plugins that needed it after a confirmation that names them.

## Artifact Layout

The ZIP must contain `plugin.json` at the archive root:

```txt
example-plugin-1.0.0.zip
  plugin.json
  dist/
    index.js
    style.css
  server/
    main.js
  assets/
    icon.png
```

GitHub source archives with one containing folder are not accepted by the release
installer. Package the built plugin files at the ZIP root.

## Artifact Requirements

An artifact must include:

- Root `plugin.json`.
- The built browser ESM file referenced by `plugin.json.main`.
- Every CSS file referenced by `plugin.json.styles`.
- The ESM file referenced by `plugin.json.serverMain`, when the plugin declares one.
  Bundle it like the browser entry: the module loads from a private copy of the
  plugin folder, so bare imports resolve only against what the artifact itself ships,
  never SmileyChat's own dependencies.

Artifacts should not include:

- `.git`
- `node_modules`
- `src`
- tests
- lockfiles
- build configs
- `.env`
- local user data
- generated caches

The packaged manifest ID must match the registry entry for Store installs.

## Installation Flow

When installing or updating a Store plugin, SmileyChat resolves the entry's capability requirements before the artifact is downloaded (see [Capability Requirements](#capability-requirements)), then:

1. Fetches the registry from `SMILEYCHAT_PLUGIN_REGISTRY_URL`.
2. Validates the registry entry and artifact URL.
3. Shows the registry-declared permissions and waits for the user to confirm.
4. Downloads one HTTPS ZIP artifact.
5. Extracts the ZIP into `userData/plugins/.installing/{pluginId}-{timestamp}`.
6. Rejects path traversal, absolute paths, Windows drive paths, backslash paths, too many entries, oversized files, and oversized extracted payloads.
7. Requires root `plugin.json` and a valid manifest ID.
8. Rejects plugin IDs that collide with core extensions.
9. Rejects artifacts whose `plugin.json` requests a permission the registry entry does not list, naming the extra permissions in the error.
10. Rejects a manifest whose `apiVersion` or `minAppVersion` does not fit this build.
11. Validates `plugin.json`, `main`, `styles`, and `serverMain`. A declared `serverMain` that is missing, escapes the plugin folder, or comes without the `server:process` permission is rejected.
12. Stops the plugin's running server module and releases its module copy.
13. Moves the existing plugin aside, then copies its `data/` folder into the staged plugin.
14. Writes `smileychat-install.json`.
15. Moves the staged plugin into `userData/plugins/{pluginId}`.
16. Restores the previous plugin if validation or swap fails.

Installing or updating over a plugin that already holds the `server:process` grant
needs privileged access, because it replaces code the user approved to run programs
on this computer. Without loopback access or the admin secret the request is refused
with `403` before anything is swapped, and the existing plugin keeps running.

The installed metadata file looks like this for Store installs:

```json
{
    "source": "registry",
    "pluginId": "example-plugin",
    "artifactUrl": "https://github.com/example/example-plugin/releases/download/v1.0.0/example-plugin-1.0.0.zip",
    "repository": "https://github.com/example/example-plugin",
    "installedAt": "2026-06-17T00:00:00.000Z"
}
```

## Updates

Options > Plugins shows **Update** only when the registry version is newer than the
installed manifest version.

- Registry-installed plugins update from the current registry entry for the same plugin ID.
- The Local Plugins card shows the update target (`Update to 1.2.0`), and the plugin
  list marks plugins with a small update dot.
- The Extension Store card shows the installed version, `Update to x.y.z`, or an
  **Up to date** state when the registry version matches the installed manifest.
- Manual artifact plugins have no registry version to compare against, so their card
  keeps a clearly labelled **Reinstall** action that downloads the stored `artifactUrl`.
- Updates use the same staging, validation, swap, rollback, and `data/` preservation
  flow as installs.
- Updating a plugin that has the `server:process` grant needs privileged access,
  because it replaces approved code. The running module is stopped before the folder
  swap, then started again if the plugin is still enabled and approved.
- If the registry entry for the update lists permissions the installed plugin did not declare, the Store asks for confirmation again and lists only the added permissions.
- A new version can start requiring a capability the previous one did not. When the registry entry lists one the app cannot meet yet, the update is refused the same way as an install: the Store offers the update with its providers (sending `"withRequirements": true`), or blocks it with the requirement as the reason.
- Local folder plugins are development-only and are not updateable by SmileyChat.

If the registry is unavailable, update information is silently omitted; the
Extension Store tab still shows its own unavailable state.

Updating never runs `git pull` or a build command.

## Uninstall

Plugins installed by SmileyChat have an **Uninstall** action on their Local Plugins
card and on their installed Extension Store card. The confirmation dialog also
offers **Also delete this plugin's saved data**, which is off by default.

`DELETE /api/plugins/{pluginId}` follows these rules:

- Core extensions cannot be uninstalled.
- Only plugins with a valid `smileychat-install.json` can be uninstalled. Local
  development folders are refused so a hand-made plugin folder is never deleted.
- Plugin IDs must be a safe single folder segment; traversal and unknown plugins
  are rejected.
- Uninstalling stops the plugin's server module and the programs it started before
  any file is removed, because a Windows delete fails while the module still holds
  files in the folder.
- With `?deleteData=true`, the whole plugin folder is removed.
- Without `deleteData`, plugin code and install metadata are removed but `data/` is
  kept, so reinstalling the plugin restores its saved settings.
- Uninstalling keeps `data/` but drops the plugin's runtime approvals too: its
  entry in `userData/settings/plugin-grants.json` is removed, for `server:process` and
  `connections:secrets` alike, whatever `deleteData` says. A reinstall has to approve
  them again.
- `plugin.json` and `smileychat-install.json` are deleted first, so a partially
  removed folder is never discovered as an installed plugin.
- Enabled plugins that needed a capability this plugin provided are disabled first,
  never uninstalled, and the response lists them in `cascadeDisabled`.

Uninstalling stops the plugin in the current session, removes it from Options >
Plugins, and clears the removed plugin ID from the active plugin-profile state.

## Manual Artifact Installs

Manual installs are hidden unless:

```txt
SMILEYCHAT_ALLOW_UNVERIFIED_PLUGINS=true
```

When enabled, Options > Plugins > Extension Store shows an **Install Artifact**
field. The URL must be an HTTPS `.zip` artifact with the same root layout described
above.

Manual installs write:

```json
{
    "source": "manual-artifact",
    "artifactUrl": "https://example.com/example-plugin-1.0.0.zip",
    "installedAt": "2026-06-17T00:00:00.000Z",
    "unverified": true
}
```

Manual artifacts are unverified trusted code. Enable this flow only when you know
where the artifact came from and trust the author.

## Local Development Vs Distribution

Local development can be loose and fast:

1. Build a plugin locally.
2. Copy or link the plugin folder into `userData/plugins/{pluginId}`.
3. Open Options > Plugins and press **Refresh**.
4. Enable, disable, and configure the plugin from its card.

Distribution should be release-oriented:

1. Build the plugin in the developer repository.
2. Package only `plugin.json`, built `dist/` files, declared styles, the optional
   server module, and needed assets.
3. Upload the ZIP to a release host.
4. Add or update the registry entry with `artifact.url`.
5. Users install or update from the Extension Store.

The user-facing install flow always consumes prebuilt artifacts.

## Review Guidance

For verified registry plugins, review the exact ZIP artifact before adding or updating
the registry entry.

Prefer immutable release URLs with stable version tags. Avoid mutable URLs that can
change while the registry entry stays the same.

Changing plugin code should require:

1. A newly built artifact.
2. A new release URL or versioned artifact path.
3. A registry entry update, including any `permissions` the artifact adds.
