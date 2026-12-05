/**
 * An environment row is a verifiable orphan only when discovery is off for it AND its last sync marked it gone
 * (`reconcileEnvironments` writes `error` + `not_found`). Pure and client-safe: the Integrations table and the server use the same rule.
 */
export const isOrphanEnvironment = (e: {enabled: boolean; lastSyncStatus: string | null; lastSyncErrorClass: string | null}): boolean =>
    !e.enabled && e.lastSyncStatus === "error" && e.lastSyncErrorClass === "not_found";
