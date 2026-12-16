/**
 * Programmatic entry point of `@nuxt-skills/cli`.
 *
 * The executable is `main.ts`; this module re-exports the parser, renderer,
 * exit-code table and runner so tests and embedders can drive them without a
 * process. It performs no I/O on import.
 */
export {
  EXIT_CODES,
  EXIT_CODE_MEANINGS,
  EXIT_CODE_NAMES,
  CliError,
  UsageError,
  NotFoundError,
  IntegrityError,
  UnavailableError,
  ProtocolError,
  InternalError,
  exitCodeFor,
  isExitCode,
  type ExitCode,
  type ExitCodeName,
} from "./exit-codes.js";
export {
  GLOBAL_OPTIONS,
  MAX_ARG_LENGTH,
  MAX_ARGV_ENTRIES,
  MAX_COMMAND_LENGTH,
  MAX_POSITIONALS,
  ArgsError,
  detectJsonIntent,
  hasUnsafeDisplayCharacter,
  isUnsafeDisplayCodePoint,
  parseArgs,
  quoteForDisplay,
  type GlobalOptionSpec,
  type GlobalOptions,
  type ParsedArgs,
} from "./args.js";
export {
  CLI_COMMANDS,
  CLI_NAME,
  HELP_EXIT_CODES,
  SCHEMA_VERSION,
  USAGE_LINE,
  envelopeError,
  errorEnvelope,
  helpData,
  renderHelp,
  renderHumanError,
  renderJson,
  renderVersion,
  successEnvelope,
  validateEnvelope,
  versionData,
  type Envelope,
  type EnvelopeError,
  type ErrorEnvelope,
  type HelpData,
  type HelpExitCode,
  type SuccessEnvelope,
  type VersionData,
} from "./output.js";
export { CLI_VERSION, runCli, type CliIO } from "./main.js";
export {
  INIT_CONFIG_HEADER,
  freshConfigText,
  initErrorFor,
  isManagedSnapshotLine,
  mergeManagedSnapshot,
  runInitCommand,
  type InitAction,
  type InitData,
  type InitOptions,
  type InitOutcome,
} from "./commands/init.js";