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
  MAX_ERROR_MESSAGE_LENGTH,
  SCHEMA_VERSION,
  boundErrorMessage,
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
export { CLI_VERSION, createTelemetryFromEnvironment, runCli, type CliIO } from "./main.js";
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
export {
  DEFAULT_LIST_KIND,
  LIST_KINDS,
  parseListKind,
  runListCommand,
  type DocumentListItem,
  type ListData,
  type ListItem,
  type ListKind,
  type ListOutcome,
  type SkillListItem,
  type SnapshotListItem,
  type SourceListItem,
} from "./commands/list.js";
export {
  GET_ID_MAX_LENGTH,
  parseGetId,
  runGetCommand,
  type GetData,
  type GetOutcome,
  type ParsedGetId,
} from "./commands/get.js";
export {
  SEARCH_MIN_TOKENS,
  SOURCE_PRIORITY,
  parseSearchLimit,
  parseSearchMaxTokens,
  runSearchCommand,
  type SearchData,
  type SearchFilters,
  type SearchHitRecord,
  type SearchOutcome,
} from "./commands/search.js";
export {
  configOverridesFor,
  documentIdOf,
  loadSnapshotRegistry,
  mapSnapshotError,
  openPinnedSnapshot,
  openSnapshotContext,
  readDocumentText,
  readUnitText,
  requireFilter,
  type PinnedSnapshot,
  type SnapshotContext,
  type SnapshotDocument,
  type SnapshotDocumentKind,
} from "./commands/snapshot-context.js";
export {
  mapSourceError,
  parseSourceId,
  runSourceCommand,
  type SourceData,
  type SourceOutcome,
  type SourceUnitItem,
} from "./commands/source.js";
export {
  mapUpdateError,
  runUpdateCommand,
  type UpdateData,
  type UpdateOptions,
  type UpdateOutcome,
} from "./commands/update.js";
export {
  bundleDirectory,
  installBundle,
  type BundleInstallOptions,
  type BundleInstallResult,
} from "./commands/bundle.js";
export {
  CONTENT_DIRECTORY_ENV,
  CONTENT_PACKAGE_NAME,
  bundledContentDirectory,
  installedContentDirectory,
} from "./commands/content-bundle.js";
export { runDoctorCommand, renderDoctorHuman, shellQuote, DOCTOR_DOCS_PATHS, DOCTOR_PATH_ROLES, DOCTOR_PROBLEM_IDS, DOCTOR_REQUIRED_NODE, type DoctorConfigData, type DoctorData, type DoctorDocsData, type DoctorIndexData, type DoctorNodeData, type DoctorOriginsData, type DoctorOutcome, type DoctorPathData, type DoctorPathKind, type DoctorPathRole, type DoctorProblem, type DoctorProblemId, type DoctorSessionData, type DoctorSnapshotData, type DoctorStoreData } from "./commands/doctor.js";
export { runVerifyCommand, type VerifyOutcome } from "./commands/verify.js";
export {
  ADAPTER_SUBCOMMANDS,
  runAdapterCommand,
  type AdapterCommandData,
  type AdapterCommandOptions,
  type AdapterHostDetection,
  type AdapterOutcome,
  type AdapterSubcommand,
} from "./commands/adapter.js";
export { runMcpCommand, type McpCommandIo } from "./commands/mcp.js";
export {
  MAX_VERIFY_FAILURES_REPORTED,
  SNAPSHOT_SUBCOMMANDS,
  compareSnapshotEntries,
  parseSnapshotIdArgument,
  parseSnapshotSubcommand,
  runSnapshotCommand,
  snapshotVerifyFailureMessage,
  verifyStoredSnapshot,
  type SnapshotVerifyResult,
  type SnapshotActivateData,
  type SnapshotData,
  type SnapshotListData,
  type SnapshotListEntry,
  type SnapshotOptions,
  type SnapshotOutcome,
  type SnapshotShowData,
  type SnapshotSubcommand,
  type SnapshotSummary,
  type SnapshotVerifyData,
  type SnapshotVerifyEntry,
} from "./commands/snapshot.js";