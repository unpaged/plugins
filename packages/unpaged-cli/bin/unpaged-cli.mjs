#!/usr/bin/env node
import { spawn } from "node:child_process";
import { runCli, shouldReexecWithEnvProxy } from "../src/cli.mjs";

if (shouldReexecWithEnvProxy()) {
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
      stdio: "inherit",
    });
    const onSigTerm = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if the child already exited.
      }
    };
    const onSigInt = () => {
      if (!process.stdin.isTTY) {
        try {
          child.kill("SIGINT");
        } catch {
          // Ignore if the child already exited.
        }
      }
    };
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    const cleanup = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
    };
    child.on("error", (err) => {
      cleanup();
      process.stderr.write(`unpaged-cli: failed to start with proxy support: ${err.message}\n`);
      process.exitCode = 1;
      resolve();
    });
    child.on("exit", (code, signal) => {
      cleanup();
      if (signal) {
        try {
          process.kill(process.pid, signal);
        } catch {
          process.exitCode = 1;
        }
      } else {
        process.exitCode = code ?? 1;
      }
      resolve();
    });
  });
} else {
  process.umask?.(0o077);
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
