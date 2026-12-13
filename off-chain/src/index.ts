// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GoteoContract, ProtocolSettings } from "hackaton-cardano-off-chain";
//
// Node-only helpers (building a wallet from environment variables, persisting
// the Settings deployment) live behind the "hackaton-cardano-off-chain/node"
// subpath so they never reach a browser bundle.
export * from "./goteo.js";
export * from "./merkle.js";
export * from "./pools.js";
export * from "./settings.js";
