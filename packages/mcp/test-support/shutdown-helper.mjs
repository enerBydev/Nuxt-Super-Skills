/**
 * Child process for the shutdown regressions.
 *
 * It runs the real `runMcpServer` from the built package with four injected
 * handlers; the test sends the method it needs:
 *
 * - `hang`: a promise that never settles and ignores the abort signal;
 * - `slow`: resolves after 3 s, ignoring the abort signal (the timer is
 *   unref'd so the regression measures the server's shutdown deadline, not
 *   the handler's own handle);
 *
 * Every mode announces "handler-started" on stderr, so the test sends the
 * signal (or closes stdin) only after the server is up and the request is
 * really in flight, never during process startup.
 * - `delayed`: announces itself on stderr and resolves after 1 s without
 *   watching the signal;
 * - `cooperative`: resolves after 500 ms and rejects if its abort signal
 *   fires;
 * - `fast`: resolves immediately.
 *
 * The process exit code is the server's return value, so the test can assert
 * both the deadline and the clean-drain paths.
 */
import { runMcpServer } from "../dist/index.js";

const handlers = {
  "test/hang": () => {
    process.stderr.write("handler-started\n");
    return new Promise(() => {});
  },
  "test/slow": () => {
    process.stderr.write("handler-started\n");
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({}), 3000);
      timer.unref();
    });
  },
  "test/cooperative": (_params, context) =>
    new Promise((resolve, reject) => {
      process.stderr.write("handler-started\n");
      const timer = setTimeout(() => resolve({}), 500);
      context.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    }),
  "test/delayed": () =>
    new Promise((resolve) => {
      // The marker lets the test send the signal only after the server has
      // installed its handlers and the request is really in flight.
      process.stderr.write("handler-started\n");
      setTimeout(() => resolve({}), 1000);
    }),
  "test/fast": () => ({}),
};

const code = await runMcpServer(
  { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  { handlers },
);

process.exitCode = code;
