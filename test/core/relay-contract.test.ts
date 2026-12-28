import {
  describeDpopContract,
  describeLifecycleContract,
  describeRelayContract,
} from "../support/relay-contract.js";
import { createMemoryRelay } from "../support/relay-under-test.js";

const open = async () => createMemoryRelay();

describeDpopContract("memory", open);
describeLifecycleContract("memory", open);
describeRelayContract("memory", open);
