/**
 * `list`: enumerate what the session-pinned snapshot contains.
 *
 * Contract (docs/public/API.md §4.2):
 *
 * - `--kind skill` (default) lists the authored skill documents;
 * - `--kind source` lists the pinned upstream sources;
 * - `--kind document` lists every retrievable text document;
 * - `--kind snapshot` summarizes the pinned snapshot itself.
 *
 * Every item is read from the snapshot the project session pins, sorted by ID
 * in UTF-16 code-unit order (never `localeCompare`). The command renders the
 * same items in human and JSON form; binary units and registry/lockfile units
 * are not knowledge documents and are never listed as documents.
 */
import { parseSkill, type SkillRole } from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import { UsageError } from "../exit-codes.js";
import {
  mapSnapshotError,
  openSnapshotContext,
  readDocumentText,
  type SnapshotContext,
} from "./snapshot-context.js";

/** Values accepted by `list --kind`, in help order. */
export const LIST_KINDS = Object.freeze(["skill", "source", "document", "snapshot"] as const);
export type ListKind = (typeof LIST_KINDS)[number];
/** Kind listed when `--kind` is absent. */
export const DEFAULT_LIST_KIND: ListKind = "skill";

/** One authored skill document. */
export interface SkillListItem {
  readonly id: string;
  readonly name: string;
  readonly role: SkillRole;
  readonly sourceIds: readonly string[];
  readonly licence: string | null;
}

/** One pinned upstream source. */
export interface SourceListItem {
  readonly id: string;
  readonly url: string;
  readonly version: string;
  readonly commit: string | null;
  readonly licence: string;
  readonly retrievedAt: string;
  readonly contentSha256: string;
  /** Number of locked source units attributed to the source. */
  readonly units: number;
}

/** One retrievable text document. */
export interface DocumentListItem {
  readonly id: string;
  readonly kind: "skill" | "reference" | "source";
  readonly skill: string | null;
  readonly sourceIds: readonly string[];
  readonly licence: string | null;
}

/** Summary of the pinned snapshot. */
export interface SnapshotListItem {
  readonly id: string;
  readonly unitCount: number;
  readonly sourceCount: number;
  readonly byteCount: number;
}

export type ListItem = SkillListItem | SourceListItem | DocumentListItem | SnapshotListItem;

/** JSON payload of a successful `list`. */
export interface ListData {
  readonly kind: ListKind;
  readonly items: readonly ListItem[];
}

/** Rendered outcome of a successful `list`. */
export interface ListOutcome {
  readonly data: ListData;
  readonly snapshotId: string;
  readonly human: string;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Validate `--kind`; `null` selects the documented default. */
export function parseListKind(value: string | null): ListKind {
  if (value === null) return DEFAULT_LIST_KIND;
  if ((LIST_KINDS as readonly string[]).includes(value)) return value as ListKind;
  throw new UsageError(
    "USAGE_INVALID_KIND",
    `--kind must be one of: ${LIST_KINDS.join(", ")}`,
  );
}

function skillItems(context: SnapshotContext): readonly SkillListItem[] {
  const items: SkillListItem[] = [];
  for (const document of context.documents) {
    if (document.kind !== "skill") continue;
    const skill = parseSkill(readDocumentText(context, document), document.id);
    items.push(
      Object.freeze({
        id: document.id,
        name: skill.name,
        role: skill.role,
        sourceIds: document.sourceIds,
        licence: document.licence,
      }),
    );
  }
  return Object.freeze(items);
}

function sourceItems(context: SnapshotContext): readonly SourceListItem[] {
  const units = new Map<string, number>();
  for (const unit of context.manifest.units) {
    if (unit.kind !== "source") continue;
    for (const sourceId of unit.sourceIds) units.set(sourceId, (units.get(sourceId) ?? 0) + 1);
  }
  return Object.freeze(
    [...context.manifest.sources]
      .sort((left, right) => compareStrings(left.id, right.id))
      .map((source) =>
        Object.freeze({
          id: source.id,
          url: source.url,
          version: source.version,
          commit: source.commit,
          licence: source.license,
          retrievedAt: source.retrievedAt,
          contentSha256: source.contentSha256,
          units: units.get(source.id) ?? 0,
        }),
      ),
  );
}

function documentItems(context: SnapshotContext): readonly DocumentListItem[] {
  return Object.freeze(
    context.documents.map((document) =>
      Object.freeze({
        id: document.id,
        kind: document.kind,
        skill: document.skill,
        sourceIds: document.sourceIds,
        licence: document.licence,
      }),
    ),
  );
}

function snapshotItem(context: SnapshotContext): SnapshotListItem {
  let byteCount = 0;
  for (const unit of context.manifest.units) byteCount += unit.bytes;
  return Object.freeze({
    id: context.snapshotId,
    unitCount: context.manifest.units.length,
    sourceCount: context.manifest.sources.length,
    byteCount,
  });
}

function renderLabels(values: readonly string[]): string {
  return values.length === 0 ? "-" : values.join(",");
}

function renderItems(kind: ListKind, items: readonly ListItem[]): string {
  switch (kind) {
    case "skill":
      return (items as readonly SkillListItem[])
        .map(
          (item) =>
            `${item.id}  ${item.name}  ${item.role}  sources=${renderLabels(item.sourceIds)}  licence=${item.licence ?? "-"}`,
        )
        .join("\n");
    case "source":
      return (items as readonly SourceListItem[])
        .map(
          (item) =>
            `${item.id}  ${item.version}  ${item.licence}  units=${item.units}  ${item.url}`,
        )
        .join("\n");
    case "document":
      return (items as readonly DocumentListItem[])
        .map(
          (item) =>
            `${item.id}  ${item.kind}  skill=${item.skill ?? "-"}  sources=${renderLabels(item.sourceIds)}  licence=${item.licence ?? "-"}`,
        )
        .join("\n");
    case "snapshot": {
      const item = items[0] as SnapshotListItem | undefined;
      if (item === undefined) return "";
      return `${item.id}  units=${item.unitCount}  sources=${item.sourceCount}  bytes=${item.byteCount}`;
    }
  }
}

/** Run `list` for one parsed invocation. */
export function runListCommand(parsed: ParsedArgs): ListOutcome {
  try {
    if (parsed.positionals.length > 1) {
      throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "list does not accept positional arguments");
    }
    const kind = parseListKind(parsed.options.kind);
    const context = openSnapshotContext(parsed);

    let items: readonly ListItem[];
    switch (kind) {
      case "skill":
        items = skillItems(context);
        break;
      case "source":
        items = sourceItems(context);
        break;
      case "document":
        items = documentItems(context);
        break;
      case "snapshot":
        items = Object.freeze([snapshotItem(context)]);
        break;
    }
    const human = renderItems(kind, items);
    return Object.freeze({
      data: Object.freeze({ kind, items }),
      snapshotId: context.snapshotId,
      human: human.length === 0 ? "" : `${human}\n`,
    });
  } catch (error) {
    throw mapSnapshotError(error);
  }
}
