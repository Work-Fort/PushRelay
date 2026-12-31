import { ConfigurationError } from "../core/index.js";

/**
 * Reads RELAY_STANDBY, the operator's fence around a deployment. Anything unclear
 * is refused, because either guess could be the wrong one.
 */
export function readStandby(settings: {
  readonly RELAY_STANDBY?: string | undefined;
}): boolean {
  switch (settings.RELAY_STANDBY) {
    case undefined:
    case "":
    case "false":
    case "0":
      return false;
    case "true":
    case "1":
      return true;
    default:
      throw new ConfigurationError("RELAY_STANDBY must be true or false");
  }
}
