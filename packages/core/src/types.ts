/**
 * Typed domain model for the Nuxt Skills content corpus.
 *
 * Canonical content is Markdown with a deliberately small frontmatter
 * subset. These types are the parsed, validated shape: they never carry raw
 * frontmatter and never carry filesystem-specific data. Paths are POSIX and
 * relative to the corpus root so a corpus is identical across platforms.
 */

/** Role of a skill document in the router-first knowledge pack. */
export type SkillRole = "router" | "domain";

/**
 * A parsed and validated skill document.
 *
 * `body` is inert text: it is preserved exactly (after LF normalization) and
 * is never executed, imported or interpreted as instructions.
 */
export interface Skill {
  readonly kind: "skill";
  /** POSIX path relative to the corpus root, e.g. `skills/nuxt-routing/SKILL.md`. */
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly role: SkillRole;
  readonly triggers: readonly string[];
  readonly sources: readonly string[];
  readonly license: string;
  /** Topics owned by this skill. Empty for the router. */
  readonly owns: readonly string[];
  readonly body: string;
}

/**
 * A parsed and validated long-form reference document.
 *
 * References declare the source IDs they derive from, their redistributed
 * licence and the date a human last verified the content against upstream.
 */
export interface Reference {
  readonly kind: "reference";
  /** POSIX path relative to the corpus root, e.g. `references/nuxt-routing/pages.md`. */
  readonly path: string;
  readonly title: string | null;
  readonly sources: readonly string[];
  readonly license: string;
  /** ISO-8601 calendar date (`YYYY-MM-DD`) of the last human verification. */
  readonly lastVerified: string;
  readonly body: string;
}

/** Either canonical document kind. */
export type ContentDocument = Skill | Reference;

/** One topic and the single skill that owns it. */
export interface TopicOwner {
  readonly topic: string;
  readonly skill: string;
}

/**
 * A fully loaded corpus.
 *
 * `skills` and `references` are sorted by POSIX path and `ownership` by
 * topic, so the same input files always produce the same structure.
 */
export interface Corpus {
  readonly skills: readonly Skill[];
  readonly references: readonly Reference[];
  readonly router: Skill;
  readonly ownership: readonly TopicOwner[];
}

/** Hard limits applied while parsing and loading content. */
export interface ContentLimits {
  readonly maxDocumentBytes: number;
  readonly maxFrontmatterBytes: number;
  readonly maxFrontmatterLines: number;
  readonly maxScalarLength: number;
  readonly maxListItems: number;
  readonly maxNameLength: number;
  readonly maxDescriptionLength: number;
  readonly maxTriggers: number;
  readonly maxTriggerLength: number;
  readonly maxSources: number;
  readonly maxTopics: number;
  readonly maxTopicLength: number;
  readonly maxLicenseLength: number;
  readonly maxTitleLength: number;
}
