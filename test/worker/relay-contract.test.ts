import { describeRelayContract } from "../support/relay-contract.js";
import { setUpWorkerdRelay } from "./open-test-relay.js";

describeRelayContract("workerd", setUpWorkerdRelay());
