import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  BeginEnrollmentRequestSchema,
  CreateRegistrationRequestSchema,
  CreateRegistrationResponseSchema,
  fromWireJsonString,
  PushProvider,
  toWireJson,
  toWireJsonString,
  WakeEnvelopeSchema,
  WakeRequestSchema,
  WakeUrgency,
} from "@workfort/proto";
import { expect, it } from "vitest";

it("round-trips relay messages as snake_case ProtoJSON", () => {
  const enrollment = create(BeginEnrollmentRequestSchema, {
    provider: PushProvider.FCM,
    providerToken: "synthetic-token",
  });
  expect(toWireJson(BeginEnrollmentRequestSchema, enrollment)).toEqual({
    provider: "PUSH_PROVIDER_FCM",
    provider_token: "synthetic-token",
  });
  expect(
    fromWireJsonString(
      BeginEnrollmentRequestSchema,
      toWireJsonString(BeginEnrollmentRequestSchema, enrollment),
    ),
  ).toEqual(enrollment);

  const registration = create(CreateRegistrationResponseSchema, {
    registrationId: "synthetic-registration",
    generation: 1,
    wakeToken: "synthetic-wake-token",
    expiresAt: timestampFromDate(new Date("2030-01-01T00:00:00Z")),
  });
  expect(toWireJson(CreateRegistrationResponseSchema, registration)).toEqual({
    registration_id: "synthetic-registration",
    generation: 1,
    wake_token: "synthetic-wake-token",
    expires_at: "2030-01-01T00:00:00Z",
  });
  expect(
    fromWireJsonString(
      CreateRegistrationResponseSchema,
      toWireJsonString(CreateRegistrationResponseSchema, registration),
    ),
  ).toEqual(registration);
});

it("reads the common key type and an optional urgency", () => {
  const request = fromWireJsonString(
    CreateRegistrationRequestSchema,
    '{"sender_public_key_jwk":{"kty":"OKP","crv":"Ed25519","x":"synthetic"}}',
  );
  expect(request.senderPublicKeyJwk).toMatchObject({ kty: "OKP", x: "synthetic" });
  expect(request.ttlSeconds).toBeUndefined();

  expect(fromWireJsonString(WakeRequestSchema, "{}").urgency).toBeUndefined();
  expect(
    fromWireJsonString(WakeRequestSchema, '{"urgency":"WAKE_URGENCY_HIGH"}')
      .urgency,
  ).toBe(WakeUrgency.HIGH);
});

it("writes a wake as only a version and a route", () => {
  const wake = create(WakeEnvelopeSchema, { v: 1, route: "synthetic-route" });
  expect(toWireJsonString(WakeEnvelopeSchema, wake)).toBe(
    '{"v":1,"route":"synthetic-route"}',
  );
});
