import { MemoryStore } from "../../src/adapters/memory/index.js";
import { describeKeyRotationContract } from "../support/key-rotation-contract.js";

describeKeyRotationContract("memory", async () => {
  const store = new MemoryStore();
  return { store, rotation: store };
});
