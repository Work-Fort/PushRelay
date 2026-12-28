import { MemoryStore } from "../../src/adapters/memory/index.js";
import { describeStoreContract } from "../support/store-contract.js";

describeStoreContract("memory", async () => new MemoryStore());
