import type { EpochMillis } from "../domain/models.js";

/** This deployment may wake devices, but only for some time. */
export interface Permission {
  /** From then on no wake may be saved, sent or confirmed any more. */
  readonly expiresAt: EpochMillis;
}

/**
 * Where the permission comes from when only one of several deployments may be
 * active. It lives in memory only, so a stored copy can't bring it back.
 */
export interface PermissionPort {
  /** Throws a `provider_unavailable` RelayError if there is none now. */
  acquire(): Promise<Permission>;
}
