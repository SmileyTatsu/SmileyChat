/**
 * Contracts for the services plugins share through `api.services`.
 *
 * A *capability* is a named interface (`embeddings`). A plugin that declares
 * `provides: ["embeddings@1"]` registers an implementation with
 * `api.services.provide`; a plugin that declares `requires` reads it with
 * `api.services.use`. SmileyChat defines the TypeScript contract of the
 * well-known capabilities below, so a consumer never imports types from the
 * provider's package. Third-party capabilities (`acme.sql`) bring their own
 * types and are reached through the generic overloads.
 */

/** Whether a registered provider can serve requests right now. */
export type ServiceState = "ready" | "starting" | "unavailable";

export type ServiceStatus = {
    state: ServiceState;
    /** Why it is not ready, in words a user can act on. */
    message?: string;
};

/** What a consumer sees: a provider's status, or `missing` when none registered. */
export type ServiceHandleStatus = {
    state: ServiceState | "missing";
    message?: string;
    /** The plugin whose implementation `get()` returns. */
    providerId?: string;
};

/** Thrown by `ServiceHandle.require()` when no provider has registered. */
export type ServiceUnavailableError = Error & {
    name: "ServiceUnavailableError";
    capability: string;
};

export type ServiceHandle<T> = {
    readonly capability: string;
    /** Current provider state. Reads are cheap; call it whenever you need it. */
    status(): ServiceHandleStatus;
    /** The active provider's implementation, or `undefined` while none is registered. */
    get(): T | undefined;
    /** Like `get()` but throws a `ServiceUnavailableError` when nothing is registered. */
    require(): T;
    /**
     * Called when a provider registers, goes away, changes status or calls
     * `notifyChanged`, and when the active provider switches. Returns an
     * unsubscribe function; the app also drops it when your plugin is disabled.
     */
    onChange(listener: (status: ServiceHandleStatus) => void): () => void;
};

export type ServiceProvision = {
    /** Updates what consumers see. Call it when the provider becomes ready or fails. */
    setStatus(status: ServiceStatus): void;
    /**
     * Tell consumers that something `get()` returns changed without a status
     * change, for example the embeddings model the provider is using.
     */
    notifyChanged(): void;
    /** Unregisters the implementation. The app also does this when the plugin is disabled. */
    dispose(): void;
};

export type ProvideServiceOptions = {
    /** Defaults to the version declared in `provides`; it must match that declaration. */
    version?: number;
    /** Initial status. Defaults to `{ state: "ready" }`. */
    status?: ServiceStatus;
};

// --- embeddings@1 -----------------------------------------------------------

export type EmbeddingsRole = "document" | "query";

export type EmbeddingsErrorCode =
    | "auth"
    | "unreachable"
    | "not-found"
    | "rate-limit"
    | "server"
    | "bad-response"
    | "timeout"
    | "aborted"
    | "too-long"
    | "not-ready"
    | "not-installed";

/** What `embed` throws: an `Error` that also carries a code and a user-facing hint. */
export type EmbeddingsError = Error & {
    code: EmbeddingsErrorCode;
    /** What the user can do about it. */
    hint: string;
};

export type EmbeddingsInfo = {
    /**
     * Identity of the vector space. Vectors from different `modelId`s must never
     * be compared, so consumers key their stored vectors on it and rebuild when
     * it changes. Stable for the same model and settings, for example
     * `local:embeddinggemma-2` or `api:text-embedding-3-small`.
     */
    modelId: string;
    /** Human-readable model name for settings screens. */
    label: string;
    /**
     * Coarse model family (`gemma`, `qwen3`) for consumers that keep their own
     * calibration tables, such as a similarity cut-off. Absent when unknown.
     */
    family?: string;
    /** Vector length. Known for catalog models; otherwise only after the first embed. */
    dimensions?: number;
    /** Longest single text the provider accepts, in characters, when known. */
    maxInputChars?: number;
    /**
     * `true` when the texts you pass leave this device (an API endpoint). Consumers
     * should then be careful with bulk or automatic use, since it can cost money
     * and shares the user's text. Absent or `false` means it stays local.
     */
    remote?: boolean;
};

export type EmbeddingsEmbedOptions = {
    /**
     * `document` for text you store, `query` for text you search with. The
     * provider applies whatever prefix or instruction the model expects.
     */
    role: EmbeddingsRole;
    /** Task description for instruction-tuned models; providers may ignore it. */
    instruction?: string;
    signal?: AbortSignal;
};

export type EmbeddingsService = {
    /** The model currently in use. Cheap and synchronous; re-read after `onChange`. */
    info(): EmbeddingsInfo;
    /**
     * Embeds texts in order. Vectors are finite, unit length and all of one size.
     * Rejects with an `EmbeddingsError`.
     */
    embed(texts: string[], options: EmbeddingsEmbedOptions): Promise<Float32Array[]>;
};

/** Capabilities SmileyChat defines; the key is the capability id. */
export interface KnownServices {
    embeddings: EmbeddingsService;
}

export type PluginServicesApi = {
    /**
     * Registers the implementation of a capability this plugin declared in
     * `provides`. Registering twice for the same capability replaces the first.
     */
    provide<K extends keyof KnownServices>(
        capability: K,
        implementation: KnownServices[K],
        options?: ProvideServiceOptions,
    ): ServiceProvision;
    provide<T>(
        capability: string,
        implementation: T,
        options?: ProvideServiceOptions,
    ): ServiceProvision;
    /**
     * Access to a capability this plugin declared in `requires` (hard or soft).
     * Always returns a handle, even before a provider exists.
     */
    use<K extends keyof KnownServices>(capability: K): ServiceHandle<KnownServices[K]>;
    use<T = unknown>(capability: string): ServiceHandle<T>;
};
