// Test-only declarations. Kept out of src/ on purpose: this file tells
// TypeScript that the local Env can stand in for the wrangler-generated
// global Env, and that would mask the very drift we want to catch if it
// lived and file-checked alongside the Worker code.
import type { Env as StreamEnv } from "../../src/room";

declare global {
  interface Env extends StreamEnv {}
}

declare module "cloudflare:test" {
  interface ProvidedEnv extends StreamEnv {}
}

export {};
