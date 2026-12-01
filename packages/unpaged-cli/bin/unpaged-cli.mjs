#!/usr/bin/env node
import { buildProxyReexecEnv, reexecWithEnv } from "../src/auth-store.mjs";
import { runCli } from "../src/cli.mjs";

const proxyEnv = buildProxyReexecEnv();
if (proxyEnv) {
  await reexecWithEnv(proxyEnv, { label: "unpaged-cli" });
} else {
  process.umask?.(0o077);
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
