import {
  create,
  type DescMessage,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { ProblemSchema, toWireJsonString } from "@workfort/proto";
import type { RelayError } from "../domain/errors.js";

const commonHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

/** Every response of the relay is made here, so that none can be cached. */
function respond(
  status: number,
  body: string | null,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(body, { status, headers: { ...headers, ...commonHeaders } });
}

export function jsonResponse(status: number, json: string): Response {
  return respond(status, json, { "Content-Type": "application/json" });
}

export function messageResponse<Desc extends DescMessage>(
  status: number,
  schema: Desc,
  message: MessageInitShape<Desc>,
): Response {
  return jsonResponse(status, toWireJsonString(schema, create(schema, message)));
}

export function emptyResponse(status: 200 | 202 | 204): Response {
  return respond(status, null);
}

/** An RFC 9457 problem. */
export function errorResponse(error: RelayError): Response {
  const problem = create(ProblemSchema, {
    title: error.message,
    status: error.status,
    code: error.code,
  });
  return respond(error.status, toWireJsonString(ProblemSchema, problem), {
    ...error.headers,
    "Content-Type": "application/problem+json",
  });
}
