import type { DescMessage, JsonValue, MessageShape } from "@bufbuild/protobuf";
import { fromWireJson } from "@workfort/proto";
import { RelayError } from "../domain/errors.js";

const maxBodyBytes = 16 * 1024;

/**
 * The credential of an Authorization header, or null if it has another scheme or
 * isn't one token.
 */
export function readCredential(
  request: Request,
  scheme: "Bearer" | "DPoP",
): string | null {
  const match = /^([A-Za-z]+) +([A-Za-z0-9._~+/-]+=*)$/.exec(
    request.headers.get("Authorization") ?? "",
  );
  return match?.[1]?.toLowerCase() === scheme.toLowerCase()
    ? (match[2] ?? null)
    : null;
}

export interface Body<Desc extends DescMessage> {
  readonly message: MessageShape<Desc>;
  /** What was sent, with the fields that `schema` doesn't know. */
  readonly json: Readonly<Record<string, JsonValue>>;
}

/** Reads a JSON body. An empty one counts as `{}`. */
export async function readBody<Desc extends DescMessage>(
  request: Request,
  schema: Desc,
): Promise<Body<Desc>> {
  const text = await readText(request);
  try {
    const json = (text === "" ? {} : JSON.parse(text)) as JsonValue;
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw new TypeError("not an object");
    }
    return { message: fromWireJson(schema, json), json };
  } catch {
    // Not the cause: its message may quote the body.
    throw new RelayError("invalid_request");
  }
}

async function readText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBodyBytes) {
      await reader.cancel();
      throw new RelayError("invalid_request");
    }
    text += decoder.decode(value, { stream: true });
  }
}
