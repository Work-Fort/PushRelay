import { describeLifecycleContract } from "../support/relay-contract.js";
import { setUpWorkerdRelay } from "./open-test-relay.js";

describeLifecycleContract("workerd", setUpWorkerdRelay());
