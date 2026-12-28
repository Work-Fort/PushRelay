import { describeDpopContract } from "../support/relay-contract.js";
import { setUpWorkerdRelay } from "./open-test-relay.js";

describeDpopContract("workerd", setUpWorkerdRelay());
