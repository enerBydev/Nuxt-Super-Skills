import test from "node:test";
import assert from "node:assert/strict";
import {
  GLOBAL_OPTIONS,
  MAX_ARG_LENGTH,
  MAX_ARGV_ENTRIES,
  MAX_COMMAND_LENGTH,
  MAX_POSITIONALS,
  ArgsError,
  detectJsonIntent,
  parseArgs,
  quoteForDisplay,
} from "../dist/index.js";

const usageCode = (code) => (error) => error instanceof ArgsError && error.code === code;

test("an empty argv yields defaults", () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.command, null);
  assert.deepEqual(parsed.positionals, []);
  assert.deepEqual({ ...parsed.options }, {
    home: null,
    config: null,
    snapshot: null,
    json: false,
    quiet: false,
    noColor: false,
    help: false,
    version: false,
    force: false,
    all: false,
    readOnly: false,
    bundle: null,
    activate: false,
    kind: null,
    host: null,
    dryRun: false,
    skillsSource: null,
    limit: null,
    maxTokens: null,
    skill: null,
    source: null,
  });
});

test("every API §1 global option is accepted", () => {
  assert.deepEqual(
    GLOBAL_OPTIONS.map((option) => option.name),
    ["--home", "--config", "--snapshot", "--json", "--quiet", "--no-color", "--help", "--version"],
  );
  const parsed = parseArgs([
    "--home", "/tmp/home",
    "--config", "nuxt-skills.toml",
    "--snapshot", `sha256:${"a".repeat(64)}`,
    "--json", "--quiet", "--no-color", "--help", "--version",
  ]);
  assert.equal(parsed.options.home, "/tmp/home");
  assert.equal(parsed.options.config, "nuxt-skills.toml");
  assert.equal(parsed.options.snapshot, `sha256:${"a".repeat(64)}`);
  assert.equal(parsed.options.json, true);
  assert.equal(parsed.options.quiet, true);
  assert.equal(parsed.options.noColor, true);
  assert.equal(parsed.options.help, true);
  assert.equal(parsed.options.version, true);
});

test("the snapshot --all flag is command-scoped", () => {
  assert.equal(parseArgs(["snapshot", "verify", "--all"]).options.all, true);
  assert.equal(parseArgs(["--all", "snapshot", "verify"]).options.all, true);
  for (const argv of [["--all"], ["search", "--all"], ["--all", "--help"]]) {
    assert.throws(() => parseArgs(argv), usageCode("USAGE_OPTION_NOT_ALLOWED"));
  }
});

test("the init --force flag is command-scoped", () => {
  assert.equal(parseArgs(["init", "--force"]).options.force, true);
  assert.equal(parseArgs(["--force", "init"]).options.force, true);
  for (const argv of [["--force"], ["search", "--force"], ["--force", "--help"]]) {
    assert.throws(
      () => parseArgs(argv),
      usageCode("USAGE_OPTION_NOT_ALLOWED"),
      argv.join(" "),
    );
  }
});

test("the mcp --read-only flag is command-scoped", () => {
  assert.equal(parseArgs(["mcp", "--read-only"]).options.readOnly, true);
  assert.equal(parseArgs(["--read-only", "mcp"]).options.readOnly, true);
  assert.equal(parseArgs(["mcp"]).options.readOnly, false);
  for (const argv of [["--read-only"], ["search", "--read-only"], ["--read-only", "--help"]]) {
    assert.throws(() => parseArgs(argv), usageCode("USAGE_OPTION_NOT_ALLOWED"), argv.join(" "));
  }
});

test("the update --bundle and --activate options are command-scoped", () => {
  const parsed = parseArgs(["update", "--bundle", "some/dir", "--activate"]);
  assert.equal(parsed.options.bundle, "some/dir");
  assert.equal(parsed.options.activate, true);
  assert.equal(parseArgs(["--activate", "update", "--bundle", "x"]).options.bundle, "x");
  for (const argv of [["--activate"], ["list", "--activate"], ["list", "--bundle", "x"], ["--bundle", "x"]]) {
    assert.throws(
      () => parseArgs(argv),
      usageCode("USAGE_OPTION_NOT_ALLOWED"),
      argv.join(" "),
    );
  }
});

test("command and positionals are split from options", () => {
  const parsed = parseArgs(["search", "useFetch", "--json", "extra"]);
  assert.equal(parsed.command, "search");
  assert.deepEqual(parsed.positionals, ["search", "useFetch", "extra"]);
  assert.equal(parsed.options.json, true);
});

test("an empty token never becomes the command", () => {
  assert.equal(parseArgs([""]).command, null);
  assert.deepEqual(parseArgs([""]).positionals, [""]);
  assert.equal(parseArgs(["--", ""]).command, null);
  assert.equal(parseArgs(["", "--json"]).command, null);
  assert.equal(parseArgs(["", "search"]).command, "search");
  assert.deepEqual(parseArgs(["", "search"]).positionals, ["", "search"]);
});

test("'--' ends option parsing", () => {
  const parsed = parseArgs(["--json", "--", "--help", "-x"]);
  assert.equal(parsed.command, "--help");
  assert.deepEqual(parsed.positionals, ["--help", "-x"]);
  assert.equal(parsed.options.help, false);
  assert.equal(parsed.options.json, true);
});

test("a lone '-' is positional, not an option", () => {
  assert.equal(parseArgs(["-"]).command, "-");
});

test("flags may repeat but a value option may not", () => {
  assert.equal(parseArgs(["--json", "--json"]).options.json, true);
  assert.throws(
    () => parseArgs(["--home", "a", "--home", "b"]),
    usageCode("USAGE_DUPLICATE_OPTION"),
  );
});

test("a missing value is a usage error", () => {
  assert.throws(() => parseArgs(["--home"]), usageCode("USAGE_MISSING_VALUE"));
  assert.throws(() => parseArgs(["--home", "--json"]), usageCode("USAGE_MISSING_VALUE"));
  assert.throws(() => parseArgs(["--snapshot", "--"]), usageCode("USAGE_MISSING_VALUE"));
});

test("an empty value is a usage error", () => {
  assert.throws(() => parseArgs(["--config", ""]), usageCode("USAGE_EMPTY_VALUE"));
});

test("unknown long and short options are usage errors", () => {
  assert.throws(() => parseArgs(["--bogus"]), usageCode("USAGE_UNKNOWN_OPTION"));
  assert.throws(() => parseArgs(["-h"]), usageCode("USAGE_UNKNOWN_OPTION"));
  assert.throws(() => parseArgs(["--json=x"]), usageCode("USAGE_UNKNOWN_OPTION"));
});

test("an argument over the length bound is rejected without echoing it", () => {
  const oversized = "x".repeat(MAX_ARG_LENGTH + 1);
  try {
    parseArgs([oversized]);
    assert.fail("expected a usage error");
  } catch (error) {
    assert.equal(error.code, "USAGE_INPUT_TOO_LONG");
    assert.ok(!error.message.includes(oversized));
  }
});

test("argv entries are bounded", () => {
  const argv = Array.from({ length: MAX_ARGV_ENTRIES + 1 }, () => "--json");
  assert.throws(() => parseArgs(argv), usageCode("USAGE_INPUT_TOO_LONG"));
});

test("positional arguments are bounded", () => {
  const argv = Array.from({ length: MAX_POSITIONALS + 1 }, (_, index) => `arg${index}`);
  assert.throws(() => parseArgs(argv), usageCode("USAGE_TOO_MANY_ARGUMENTS"));
});

test("the command name is bounded", () => {
  assert.throws(() => parseArgs(["x".repeat(MAX_COMMAND_LENGTH + 1)]), usageCode("USAGE_COMMAND_TOO_LONG"));
});

test("non-string entries and non-array argv are rejected", () => {
  assert.throws(() => parseArgs([42]), usageCode("USAGE_INVALID_ARGV"));
  assert.throws(() => parseArgs("--json"), usageCode("USAGE_INVALID_ARGV"));
  assert.throws(() => parseArgs(null), usageCode("USAGE_INVALID_ARGV"));
});

test("prototype-looking names stay plain strings and never pollute", () => {
  delete Object.prototype.polluted;
  const parsed = parseArgs(["__proto__", "--home", "constructor"]);
  assert.equal(parsed.command, "__proto__");
  assert.equal(parsed.options.home, "constructor");
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.throws(() => parseArgs(["--__proto__", "x"]), usageCode("USAGE_UNKNOWN_OPTION"));
  assert.equal(parseArgs(["constructor"]).command, "constructor");
});

test("the parsed result is immutable", () => {
  const parsed = parseArgs(["--json"]);
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.options));
  assert.ok(Object.isFrozen(parsed.positionals));
});

test("detectJsonIntent follows the parser's token consumption", () => {
  const cases = [
    [[], false],
    [["--json"], true],
    [["--json", "bogus"], true],
    [["bogus", "--json"], true],
    [["--bogus", "--json"], true],
    [["--home", "--json"], false],
    [["--home", "/tmp/home", "--json"], true],
    [["--", "--json"], false],
    [["--json=x"], false],
    [[42], false],
    ["--json", false],
  ];
  for (const [argv, expected] of cases) {
    assert.equal(detectJsonIntent(argv), expected, JSON.stringify(argv));
  }
});

test("quoteForDisplay strips terminal controls and bounds the length", () => {
  assert.equal(quoteForDisplay("\u001b[31mred\u001b[0m"), "?[31mred?[0m");
  assert.equal(quoteForDisplay("\u202eevil\u202c"), "?evil?");
  const long = quoteForDisplay("a".repeat(200));
  assert.equal(long.length, 81);
  assert.ok(long.endsWith("…"));
});