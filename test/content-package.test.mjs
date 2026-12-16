import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTENT_LIMITS,
  loadCorpus,
  loadSourceRegistry,
  resolveCorpusSources,
  verifyLockedContent,
} from "../packages/core/dist/index.js";

// Repository root: test/ -> root.
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DOMAINS = Object.freeze([
  "nuxt-routing",
  "nuxt-data",
  "nuxt-rendering",
  "nuxt-server",
  "nuxt-testing",
  "nuxt-deployment",
]);

const corpus = loadCorpus(ROOT);

test("the shipped corpus has one router and the six initial domain skills", () => {
  assert.equal(corpus.router.path, "skills/SKILL.md");
  assert.equal(corpus.router.role, "router");
  assert.deepEqual(corpus.router.owns, []);
  const domainNames = corpus.skills.filter((skill) => skill.role === "domain").map((skill) => skill.name);
  assert.deepEqual([...domainNames].sort(), [...DOMAINS].sort());
});

test("every topic is owned by exactly one skill", () => {
  const owners = new Map();
  for (const { topic, skill } of corpus.ownership) {
    assert.equal(owners.has(topic), false, `topic owned twice: ${topic}`);
    owners.set(topic, skill);
  }
  assert.equal(owners.size, corpus.ownership.length);
  assert.ok(owners.size >= 60, `expected broad topic coverage, got ${owners.size}`);
  for (const skill of corpus.skills) {
    if (skill.role === "router") continue;
    assert.ok(skill.owns.length > 0, `${skill.name} owns no topics`);
    for (const topic of skill.owns) {
      assert.equal(owners.get(topic), skill.name, `${topic} is not owned by ${skill.name}`);
    }
  }
});

test("the router table matches the ownership exactly", () => {
  const rows = [...corpus.router.body.matchAll(/^\| `([^`]+)` \| ([a-z0-9-]+) \|$/gm)].map(
    (match) => ({ topic: match[1], skill: match[2] }),
  );
  assert.equal(rows.length, corpus.ownership.length, "router table and owns lists disagree in size");
  const tableOwners = new Map();
  for (const { topic, skill } of rows) {
    assert.equal(tableOwners.has(topic), false, `topic listed twice in the router table: ${topic}`);
    tableOwners.set(topic, skill);
  }
  for (const { topic, skill } of corpus.ownership) {
    assert.equal(tableOwners.get(topic), skill, `router table mismatch for ${topic}`);
  }
  assert.equal(tableOwners.size, corpus.ownership.length);
});

test("every topic belongs to its domain and all six domains are covered", () => {
  const covered = new Set();
  for (const { topic, skill } of corpus.ownership) {
    const prefix = topic.slice(0, topic.indexOf("/"));
    assert.equal(prefix, skill, `${topic} is owned by ${skill} but prefixed ${prefix}`);
    assert.ok(DOMAINS.includes(prefix), `unknown domain prefix: ${prefix}`);
    covered.add(prefix);
  }
  assert.deepEqual([...covered].sort(), [...DOMAINS].sort());
});

test("every skill declares English and Spanish triggers", () => {
  const spanishHint = /[áéíóúñ¿¡]| de | la | el | y /i;
  for (const skill of corpus.skills) {
    assert.ok(skill.triggers.length >= 8, `${skill.name} has too few triggers`);
    assert.ok(skill.triggers.some((trigger) => spanishHint.test(trigger)), `${skill.name} has no Spanish trigger`);
    assert.ok(skill.triggers.some((trigger) => /^[\x20-\x7e]+$/.test(trigger)), `${skill.name} has no ASCII trigger`);
  }
});

test("the six references exist with complete metadata", () => {
  assert.equal(corpus.references.length, 6);
  for (const domain of DOMAINS) {
    const references = corpus.references.filter((reference) => reference.path.startsWith(`references/${domain}/`));
    assert.equal(references.length, 1, `${domain} must have exactly one initial reference`);
    const reference = references[0];
    assert.ok(reference.title, `${reference.path} has no title`);
    assert.ok(reference.sources.length > 0);
    assert.match(reference.lastVerified, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(reference.license.length > 0);
  }
});

test("every source ID resolves and every locked file verifies", () => {
  const { registry, lock } = loadSourceRegistry(
    join(ROOT, "sources/registry.toml"),
    join(ROOT, "sources/registry.lock.json"),
  );
  const resolved = resolveCorpusSources(corpus, registry);
  assert.deepEqual(resolved, registry.sourceIds, "every declared source must be cited by the corpus");
  const verification = verifyLockedContent(ROOT, registry, lock);
  assert.equal(verification.sources.length, registry.sources.length);
  assert.equal(verification.fileCount, lock.sources.reduce((total, entry) => total + entry.files.length, 0));
  assert.ok(verification.byteCount > 0);
});

test("every skill and reference stays within the content-model budget", () => {
  for (const document of [...corpus.skills, ...corpus.references]) {
    const bytes = readFileSync(join(ROOT, document.path)).length;
    assert.ok(
      bytes <= CONTENT_LIMITS.maxDocumentBytes,
      `${document.path}: ${bytes} bytes exceeds ${CONTENT_LIMITS.maxDocumentBytes}`,
    );
  }
});