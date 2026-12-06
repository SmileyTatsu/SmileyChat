import { Power } from "lucide-preact";

import type { PluginRequirementsSummary } from "./plugin-requirements";

/**
 * The compact "Provides / Requires" block shared by the local plugin card and
 * the Store card.
 *
 * It reuses the permission list's chip and row styles so requirements read as
 * part of the same card, not as a new widget: satisfied and optional rows stay
 * muted, unmet hard requirements take the amber high-impact row.
 */
export function PluginRequirementSummary({
    summary,
    onEnableProviders,
    enableDisabled = false,
    showInstallHint = true,
}: {
    summary: PluginRequirementsSummary;
    /** Present only where turning a provider on is an action the card offers. */
    onEnableProviders?: (providerIds: string[]) => void;
    enableDisabled?: boolean;
    /** The Store names the provider in its install action instead. */
    showInstallHint?: boolean;
}) {
    const { provides, requires, enableProviders, installHint } = summary;

    if (provides.length === 0 && requires.length === 0) {
        return null;
    }

    return (
        <div className="plugin-requirements">
            {provides.length > 0 && (
                <div className="plugin-permissions">
                    <span>Provides</span>
                    <div>
                        {provides.map((line) => (
                            <code key={line.key}>{line.text}</code>
                        ))}
                    </div>
                </div>
            )}

            {requires.length > 0 && (
                <div className="plugin-permissions">
                    <span>Requires</span>
                    <ul className="plugin-permission-list">
                        {requires.map((line) => (
                            <li
                                key={line.key}
                                className={
                                    line.tone === "warning"
                                        ? "plugin-permission-high-impact"
                                        : undefined
                                }
                            >
                                <span className="plugin-permission-name">
                                    {line.capability}
                                </span>
                                <small>{line.detail}</small>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {enableProviders && onEnableProviders && (
                <button
                    type="button"
                    className="plugin-requirement-action"
                    disabled={enableDisabled}
                    onClick={() => onEnableProviders(enableProviders.ids)}
                >
                    <Power size={14} aria-hidden="true" />
                    {enableProviders.label}
                </button>
            )}

            {installHint && showInstallHint && (
                <p className="plugin-requirement-hint">{installHint}</p>
            )}
        </div>
    );
}
