import { ConfigurationError } from "../../core/index.js";

export type Environment = Readonly<Record<string, string | undefined>>;

// Errors name a variable, never its value.

export function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigurationError(`${name} is not set`);
  return value;
}

export function integer(
  env: Environment,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const text = env[name];
  if (!text) return fallback;
  const value = /^\d{1,9}$/.test(text) ? Number(text) : NaN;
  if (!(value >= min && value <= max)) {
    throw new ConfigurationError(`${name} must be from ${min} to ${max}`);
  }
  return value;
}
