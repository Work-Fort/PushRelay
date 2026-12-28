import type {
  ApnsProviderPort,
  FcmProviderPort,
  Provider,
  PushMessage,
  PushResult,
} from "../../core/index.js";

/** Records what it is asked to send and answers with `nextResult`. */
class FakeProvider<P extends Provider> {
  readonly sent: PushMessage[] = [];
  nextResult: PushResult = { kind: "accepted" };

  constructor(readonly provider: P) {}

  async send(message: PushMessage): Promise<PushResult> {
    this.sent.push(message);
    return this.nextResult;
  }
}

export class FakeFcmProvider
  extends FakeProvider<"fcm">
  implements FcmProviderPort
{
  constructor() {
    super("fcm");
  }
}

export class FakeApnsProvider
  extends FakeProvider<"apns">
  implements ApnsProviderPort
{
  constructor() {
    super("apns");
  }
}
