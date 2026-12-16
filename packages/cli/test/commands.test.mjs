import test from "node:test";
import assert from "node:assert/strict";
import { runBinary, parseJson } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const USAGE = /Usage: nuxt-skills \[global options\] <command> \[command options\]/;

test("an unknown command exits 2 and prints usage to stderr", () => {
  const result = runBinary(["frobnicate"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_UNKNOWN_COMMAND: unknown command: frobnicate/);
  assert.match(result.stderr, USAGE);
  assert.match(result.stderr, /--help/);
});

test("an unknown option exits 2 and prints usage to stderr", () => {
  const result = runBinary(["--bogus"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_UNKNOWN_OPTION: unknown option: --bogus/);
  assert.match(result.stderr, USAGE);
});

test("a missing option value exits 2", () => {
  for (const argv of [["--home"], ["--config"], ["--snapshot"], ["--home", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /USAGE_MISSING_VALUE/);
    assert.match(result.stderr, USAGE);
  }
});

test("an empty or duplicated option value exits 2", () => {
  const empty = runBinary(["--home", ""]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /USAGE_EMPTY_VALUE/);
  const duplicate = runBinary(["--snapshot", "a", "--snapshot", "b"]);
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /USAGE_DUPLICATE_OPTION/);
});

test("no command at all exits 2", () => {
  const result = runBinary([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_COMMAND_REQUIRED/);
  assert.match(result.stderr, USAGE);
});

test("an oversized argument exits 2 without echoing the value", () => {
  const oversized = "z".repeat(5000);
  const result = runBinary([oversized]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_INPUT_TOO_LONG/);
  assert.ok(!result.stderr.includes(oversized));
});

test("prototype-looking tokens are handled as plain strings", () => {
  const result = runBinary(["__proto__"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown command: __proto__/);
  const option = runBinary(["--constructor"]);
  assert.equal(option.status, 2);
  assert.match(option.stderr, /unknown option: --constructor/);
});

test("'--' makes a later --help a command token", () => {
  const result = runBinary(["--", "--help"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown command: --help/);
});

test("an empty command token is treated as no command and the envelope validates", () => {
  for (const argv of [["--json", ""], ["--json", "--", ""], ["", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, JSON.stringify(argv));
    assert.equal(result.stderr, "", JSON.stringify(argv));
    const envelope = parseJson(result);
    assert.deepEqual(validateEnvelope(envelope), [], JSON.stringify(argv));
    assert.equal(envelope.command, "nuxt-skills");
    assert.equal(envelope.error.code, "USAGE_COMMAND_REQUIRED");
  }
});

test("unsafe command tokens are sanitized in both renderers", () => {
  const hostile = "\u202eevil\u009b\u001b";
  const human = runBinary([hostile]);
  assert.equal(human.status, 2);
  assert.match(human.stderr, /unknown command: \?evil\?\?/);
  for (const unsafe of ["\u202e", "\u009b", "\u001b"]) {
    assert.ok(!human.stderr.includes(unsafe), JSON.stringify(unsafe));
  }
  const json = runBinary(["--json", hostile]);
  assert.equal(json.status, 2);
  const envelope = parseJson(json);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.command, "?evil??");
  assert.ok(!json.stdout.includes("\u202e"));
  assert.ok(!json.stdout.includes("\u009b"));
});

test("argument errors win over --help but --help wins over dispatch", () => {
  const error = runBinary(["--bogus", "--help"]);
  assert.equal(error.status, 2);
  assert.match(error.stderr, /USAGE_UNKNOWN_OPTION/);

  const help = runBinary(["--help", "bogus"]);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, USAGE);
});

test("--help wins over --version", () => {
  const result = runBinary(["--version", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Global options:/);
  assert.doesNotMatch(result.stdout, /^nuxt-skills 0\.0\.0\n$/);
});

test("a JSON error envelope goes to stdout, not stderr", () => {
  const result = runBinary(["--json", "frobnicate"]);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.equal(envelope.schemaVersion, "1");
  assert.equal(envelope.command, "frobnicate");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "USAGE_UNKNOWN_COMMAND");
  assert.equal(envelope.error.exitCode, 2);
  assert.equal(envelope.data, undefined);
});

test("--json after the failing token still selects the envelope", () => {
  const result = runBinary(["--bogus", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  assert.equal(parseJson(result).error.code, "USAGE_UNKNOWN_OPTION");
});

test("--json used as an option value is not a JSON request", () => {
  const result = runBinary(["--home", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_MISSING_VALUE/);
});

test("--json after '--' is positional", () => {
  const result = runBinary(["--", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown command: --json/);
});

test("--quiet does not suppress help or errors", () => {
  const help = runBinary(["--quiet", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, USAGE);

  const error = runBinary(["--quiet", "--bogus"]);
  assert.equal(error.status, 2);
  assert.match(error.stderr, USAGE);
});

test("--no-color and default output contain no ANSI escape", () => {
  for (const argv of [["--help"], ["--no-color", "--help"], ["--no-color", "--bogus"], ["--bogus"]]) {
    const result = runBinary(argv);
    assert.ok(!result.stdout.includes("\u001b"), argv.join(" "));
    assert.ok(!result.stderr.includes("\u001b"), argv.join(" "));
  }
});

test("control characters in an unknown token never reach the terminal raw", () => {
  const result = runBinary(["--\u001b[31mred\u001b[0m"]);
  assert.equal(result.status, 2);
  assert.ok(!result.stderr.includes("\u001b"));
  assert.match(result.stderr, /unknown option: --\?\[31mred\?\[0m/);
});