import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, symlinkSync, renameSync, unlinkSync, chmodSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { loadConfig } from "../src/config.js";
import { safeLogs } from "../src/ops/service.js";
import { seedSkillManager, parseSkillFrontmatter, listBotSkills, readBotSkill, buildCrossCwdSkillIndex,
  BUILTIN_SKILL_MANAGER_MD, SKILL_FILENAME, SKILL_MANAGER_NAME, MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES,
  MAX_SKILLS_LIST, MAX_SKILL_INDEX_SKILLS, MAX_SKILL_INDEX_BYTES } from "../src/bridge/skills.js";
import { temp } from "./helpers.js";

function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), skills = resolve(cwd, ".agents", "skills"); mkdirSync(cwd, { mode: 0o700 });
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state.json") };
  const put = (name = "demo", text = `---\nname: ${name}\ndescription: Reusable workflow\n---\nBODY_SENTINEL`) => {
    const path = resolve(skills, name, SKILL_FILENAME); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path;
  };
  return { root, cwd, skills, options, put, seed: () => seedSkillManager(options) };
}
function syncMocks(t: TestContext) {
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test("AUTO_SEED_SKILL_MANAGER defaults true, validates strictly, and loadConfig never seeds", t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: "offline", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const load = (value?: string, readOnly = true) => loadConfig({ ...env, ...(value === undefined ? {} : { AUTO_SEED_SKILL_MANAGER: value }) }, home, { readOnly });
  assert.equal(load().autoSeedSkillManager, true); assert.equal(load("false").autoSeedSkillManager, false);
  assert.equal(existsSync(resolve(home, ".agy-telegram-bot")), false);
  const config = load("true", false); assert.equal(config.autoSeedSkillManager, true);
  assert.equal(existsSync(resolve(config.defaultCwd, ".agents")), false);
  for (const value of ["", "TRUE", "1", " false "]) assert.throws(() => load(value));
});
test("seed writes a valid private builtin once and never overwrites user edits", t => {
  const h = fixture(t), path = resolve(h.skills, SKILL_MANAGER_NAME, SKILL_FILENAME);
  assert.deepEqual(h.seed(), { kind: "seeded" }); assert.equal(readFileSync(path, "utf8"), BUILTIN_SKILL_MANAGER_MD);
  for (const dir of [h.cwd, dirname(h.skills), h.skills, dirname(path)]) assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.deepEqual(parseSkillFrontmatter(BUILTIN_SKILL_MANAGER_MD), { name: SKILL_MANAGER_NAME,
    description: "Guides creation, review and maintenance of Bot-specific reusable workflows when a complex multi-step task yields a verified method or the user asks to package a workflow.", valid: true });
  writeFileSync(path, "hand edited"); assert.deepEqual(h.seed(), { kind: "exists" }); assert.equal(readFileSync(path, "utf8"), "hand edited");
});
test("seed creates an absent default directory and safeLogs strips unknown fields", t => {
  const h = fixture(t); h.options.defaultCwd = resolve(h.root, "new-work");
  assert.deepEqual(h.seed(), { kind: "seeded" }); assert.equal(lstatSync(h.options.defaultCwd).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(safeLogs('prefix {"event":"skill_seed_failed","path":"private","error":"secret"}', 1)), { event: "skill_seed_failed" });
});
test("disabled seed is a no-op even with invalid paths", t => {
  const h = fixture(t);
  assert.deepEqual(seedSkillManager({ ...h.options, allowedRoots: [], autoSeedSkillManager: false }), { kind: "disabled" });
  assert.equal(existsSync(dirname(h.skills)), false);
});
for (const component of ["cwd", ".agents", "skills", "skill-manager", "file"]) test("seed rejects symlink at " + component, t => {
  const h = fixture(t), file = h.put(SKILL_MANAGER_NAME), paths = { cwd: h.cwd, ".agents": dirname(h.skills), skills: h.skills, "skill-manager": dirname(file), file };
  const path = paths[component as keyof typeof paths], target = path + ".target";
  renameSync(path, target); symlinkSync(target, path);
  const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
  assert.deepEqual(h.seed(), { kind: "failed" });
  assert.deepEqual(logs.map(line => JSON.parse(line).event), ["skill_seed_failed"]);
  assert.match(safeLogs(logs.join("\n"), 10), /skill_seed_failed/); assert.ok(!logs.join("\n").includes(h.root));
});
for (const kind of ["outside", "sensitive", "state", "state-inside", "state-suffix", "directory", "fifo"]) test("seed safely fails: " + kind, t => {
  const h = fixture(t), path = resolve(h.skills, SKILL_MANAGER_NAME, SKILL_FILENAME);
  if (kind === "outside") h.options.allowedRoots = [resolve(h.root, "other")];
  if (kind === "sensitive") { h.options.defaultCwd = resolve(h.cwd, ".ssh"); mkdirSync(h.options.defaultCwd); }
  if (kind === "state") h.options.stateFile = path;
  if (kind === "state-inside") h.options.stateFile = resolve(h.cwd, "state.json");
  if (kind === "state-suffix") h.options.stateFile = resolve(dirname(path), "SKILL");
  if (kind === "directory" || kind === "fifo") { mkdirSync(dirname(path), { recursive: true }); if (kind === "directory") mkdirSync(path); else execFileSync("mkfifo", [path]); }
  const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
  assert.deepEqual(h.seed(), { kind: "failed" }); assert.equal(logs.length, 1);
  assert.match(safeLogs(logs[0]!, 1), /skill_seed_failed/); assert.ok(!logs[0]!.includes(h.root));
});
for (const unsafe of [false, true]) test("exclusive seed handles concurrent EEXIST safely: " + unsafe, t => {
  const h = fixture(t), original = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (unsafe) symlinkSync(resolve(h.root, "elsewhere"), String(args[0])); else writeFileSync(args[0], "concurrent owner");
    return original(...args);
  });
  syncMocks(t); t.mock.method(console, "log", () => {});
  assert.deepEqual(h.seed(), { kind: unsafe ? "failed" : "exists" });
  if (!unsafe) assert.equal(readFileSync(resolve(h.skills, SKILL_MANAGER_NAME, SKILL_FILENAME), "utf8"), "concurrent owner");
});
test("seed write failures are contained and close the descriptor", t => {
  const h = fixture(t), original = fs.closeSync; let closed = false;
  t.mock.method(fs, "writeFileSync", () => { throw new Error("private error"); });
  t.mock.method(fs, "closeSync", (...args: Parameters<typeof fs.closeSync>) => { closed = true; return original(...args); });
  syncMocks(t); const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
  assert.deepEqual(h.seed(), { kind: "failed" }); assert.equal(closed, true); assert.ok(!logs.join("").includes("private error"));
});

test("seed rejects a parent swap after exclusive open without writing skill content", t => {
  const h = fixture(t), original = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => {
    const result = original(...args); renameSync(h.skills, h.skills + ".old"); symlinkSync(h.skills + ".old", h.skills); return result;
  });
  syncMocks(t); t.mock.method(console, "log", () => {});
  assert.deepEqual(h.seed(), { kind: "failed" });
  assert.equal(readFileSync(resolve(h.skills + ".old", SKILL_MANAGER_NAME, SKILL_FILENAME), "utf8"), "");
});
test("frontmatter parses plain/quoted scalars, cleans controls and preserves emoji ZWJ", () => {
  for (const value of ["demo", "'demo'", '"demo"']) {
    const result = parseSkillFrontmatter(`\uFEFF---\r\nname: ${value}\r\ndescription: 'It''s a 👩‍💻 flow\u202E\u200B'\r\n---\r\nbody`);
    assert.deepEqual(result, { name: "demo", description: "It's a 👩‍💻 flow", valid: true });
  }
  assert.equal(parseSkillFrontmatter('---\nname: demo\ndescription: "a\\nb\\u202E"\n---').description, "a\nb");
});
for (const scalar of [">", ">-", "|", "|-"]) test("frontmatter block scalar " + scalar, () => {
  assert.deepEqual(parseSkillFrontmatter(`---\nname: demo\ndescription: ${scalar}\n  First line\n  second line\n---\nbody`), {
    name: "demo", description: scalar.startsWith(">") ? "First line second line" : "First line\nsecond line", valid: true,
  });
});
for (const text of ["", "body\n---\nname: demo\ndescription: text\n---", "---\nname: demo", "---\nname: Bad_Name\ndescription: text\n---",
  "---\nname: demo\n---", "---\nname: demo\ndescription: ''\n---", "---\nname: demo\ndescription: 'unclosed\n---",
  "---\nname: demo\nname: other\ndescription: text\n---", "---\nname: demo\ndescription: [array]\n---"])
  test("invalid frontmatter: " + JSON.stringify(text), () => assert.equal(parseSkillFrontmatter(text).valid, false));

test("list sorts, skips unrelated entries, reports metadata/anomalies and missing root", t => {
  const h = fixture(t); assert.deepEqual(listBotSkills(h.options), { skills: [], truncatedList: false });
  const path = h.put("z-last"); h.put("a-first", "---\nname: different\ndescription: 'Useful workflow'\n---\nbody"); h.put("invalid", "no frontmatter");
  mkdirSync(resolve(h.skills, "missing")); h.put(".hidden"); h.put("Bad_Name");
  writeFileSync(resolve(h.skills, "plain-file"), "not dir"); symlinkSync(dirname(path), resolve(h.skills, "linked"));
  for (const subdir of ["scripts", "references", "examples", "resources"]) mkdirSync(resolve(dirname(path), subdir));
  const result = listBotSkills(h.options);
  assert.deepEqual(result.skills.map(s => s.name), ["a-first", "invalid", "missing", "z-last"]); assert.equal(result.truncatedList, false);
  assert.equal(result.skills[0]!.nameMismatch, true); assert.equal(result.skills[0]!.invalidFrontmatter, false);
  assert.equal(result.skills[1]!.invalidFrontmatter, true); assert.equal(result.skills[2]!.skipped, true);
  assert.deepEqual(result.skills[3]!.subdirs, ["scripts", "references", "examples", "resources"]);
  assert.equal(result.skills[3]!.bytes, Buffer.byteLength(readFileSync(path))); assert.equal(result.skills[3]!.filePath, path);
});
test("list enforces 50-entry sorted budget", t => {
  const h = fixture(t); for (let i = 0; i < MAX_SKILLS_LIST + 3; i++) h.put("s-" + String(i).padStart(3, "0"));
  const result = listBotSkills(h.options); assert.equal(result.skills.length, MAX_SKILLS_LIST); assert.equal(result.truncatedList, true);
  assert.equal(result.skills.at(-1)!.name, "s-049");
});
test("read rejects traversal/invalid names, trims valid names and distinguishes missing", t => {
  const h = fixture(t); h.put();
  for (const name of ["", "../demo", "/demo", "demo/../demo", ".hidden", "Bad", "a_b", "a b", "-a", "a-", "a".repeat(65), "a\0b"]) {
    assert.deepEqual(readBotSkill(h.options, name), { kind: "invalid-name" });
  }
  assert.equal(readBotSkill(h.options, " demo ").kind, "ok"); assert.deepEqual(readBotSkill(h.options, "missing"), { kind: "missing" });
  h.put("a".repeat(64)); assert.equal(readBotSkill(h.options, "a".repeat(64)).kind, "ok");
});
for (const kind of ["symlink", "directory", "fifo", "permission", "binary", "oversized", "outside", "sensitive", "state", "state-suffix", "parent-link", "canonical-escape"])
  test("read/list safely skip " + kind, t => {
    const h = fixture(t), path = h.put();
    if (kind === "symlink") { renameSync(path, path + ".target"); symlinkSync(path + ".target", path); }
    if (kind === "directory" || kind === "fifo") { unlinkSync(path); if (kind === "directory") mkdirSync(path); else execFileSync("mkfifo", [path]); }
    if (kind === "permission") chmodSync(path, 0);
    if (kind === "binary") writeFileSync(path, Buffer.from([65, 0, 66]));
    if (kind === "oversized") writeFileSync(path, "a".repeat(MAX_SKILL_FILE_BYTES + 1));
    if (kind === "outside") h.options.allowedRoots = [resolve(h.root, "other")];
    if (kind === "sensitive") { const target = resolve(h.cwd, ".ssh"); mkdirSync(target); renameSync(dirname(h.skills), resolve(target, ".agents")); h.options.defaultCwd = target; }
    if (kind === "state") h.options.stateFile = path;
    if (kind === "state-suffix") h.options.stateFile = resolve(dirname(path), "SKILL");
    if (kind === "parent-link") { renameSync(dirname(path), dirname(path) + ".target"); symlinkSync(dirname(path) + ".target", dirname(path)); }
    if (kind === "canonical-escape") {
      const outside = temp(t); renameSync(h.skills, resolve(outside, "skills")); symlinkSync(resolve(outside, "skills"), h.skills);
    }
    assert.deepEqual(readBotSkill(h.options, "demo"), { kind: "skipped" });
    assert.ok(listBotSkills(h.options).skills.every(skill => skill.skipped || skill.name !== "demo"));
  });
test("resource detection excludes symlinks, files and sensitive paths", t => {
  const h = fixture(t), path = h.put();
  mkdirSync(resolve(dirname(path), "scripts")); symlinkSync(resolve(dirname(path), "scripts"), resolve(dirname(path), "references"));
  writeFileSync(resolve(dirname(path), "examples"), "not directory");
  const result = readBotSkill(h.options, "demo"); assert.equal(result.kind, "ok"); if (result.kind === "ok") assert.deepEqual(result.subdirs, ["scripts"]);
});
for (const value of ["a", "中", "😀", "👩‍💻"]) test("32 KiB UTF-8 truncation: " + value, t => {
  const h = fixture(t), content = value.repeat(Math.ceil((MAX_SKILL_BYTES + 10) / Buffer.byteLength(value))), path = h.put("demo", content);
  const result = readBotSkill(h.options, "demo"); assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
  assert.equal(result.truncated, true); assert.equal(result.limit, MAX_SKILL_BYTES); assert.equal(result.bytes, Buffer.byteLength(content));
  assert.ok(Buffer.byteLength(result.text) <= MAX_SKILL_BYTES); assert.ok(result.text.isWellFormed()); assert.ok(!result.text.includes("\uFFFD"));
  assert.ok(content.startsWith(result.text)); assert.equal(readFileSync(path, "utf8"), content);
});
test("read exact budgets and newline fallback", t => {
  const h = fixture(t), path = h.put("demo", "a".repeat(MAX_SKILL_BYTES));
  let result = readBotSkill(h.options, "demo"); assert.equal(result.kind, "ok"); if (result.kind === "ok") assert.equal(result.truncated, false);
  writeFileSync(path, "first line\n" + "a".repeat(MAX_SKILL_BYTES)); result = readBotSkill(h.options, "demo");
  if (result.kind === "ok") assert.equal(result.text, "first line"); else assert.fail();
  writeFileSync(path, "a".repeat(MAX_SKILL_FILE_BYTES)); assert.equal(readBotSkill(h.options, "demo").kind, "ok");
});
for (const phase of ["open", "after-fstat", "parent"]) test("read rejects inode race: " + phase, t => {
  const h = fixture(t), path = h.put();
  const swap = () => { renameSync(path, path + ".old"); writeFileSync(path, "replacement"); };
  if (phase === "open" || phase === "parent") {
    const original = fs.openSync;
    t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (phase === "parent") { renameSync(dirname(path), dirname(path) + ".old"); symlinkSync(dirname(path) + ".old", dirname(path)); }
      else swap();
      return original(...args);
    });
  } else {
    const original = fs.fstatSync;
    t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => { const result = original(...args); swap(); return result; });
  }
  syncMocks(t); assert.deepEqual(readBotSkill(h.options, "demo"), { kind: "skipped" });
});
test("bounded reading rejects concurrent growth beyond hard limit", t => {
  const h = fixture(t), path = h.put(), original = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => { const stat = original(...args); writeFileSync(path, "x".repeat(MAX_SKILL_FILE_BYTES + 10)); return stat; });
  syncMocks(t); assert.deepEqual(readBotSkill(h.options, "demo"), { kind: "skipped" });
});

test("cross-cwd index is canonical, sorted, description-only and handles missing description", t => {
  const h = fixture(t), path = h.put(), alias = resolve(h.root, "alias"); symlinkSync(h.cwd, alias);
  assert.equal(buildCrossCwdSkillIndex(h.options), ""); assert.equal(buildCrossCwdSkillIndex(h.options, alias), "");
  assert.equal(buildCrossCwdSkillIndex(h.options, h.cwd), "");
  const other = resolve(h.root, "other"); mkdirSync(other);
  h.put("a-first", "---\nname: a-first\ndescription: |\n  Line one\n  👩‍💻\u202E two\n---\nBODY_SENTINEL"); h.put("no-description", "BODY_SENTINEL");
  h.put("skip-binary", "\0");
  const index = buildCrossCwdSkillIndex(h.options, other);
  assert.match(index, /^- a-first: Line one 👩‍💻 two /); assert.ok(index.includes(path)); assert.match(index, /no-description: No description/);
  assert.doesNotMatch(index, /BODY_SENTINEL|skip-binary|\u202E/);
});
test("cross-cwd index enforces exactly 30 entries when the byte budget permits", t => {
  const h = fixture(t);
  for (let i = 0; i < 31; i++) { const name = String(i).padStart(2, "0"); h.put(name, `---\nname: ${name}\ndescription: x\n---\nBODY_SENTINEL`); }
  const index = buildCrossCwdSkillIndex(h.options, h.root);
  assert.equal(index.split("\n").filter(line => line.startsWith("- ")).length, MAX_SKILL_INDEX_SKILLS);
  assert.match(index, /1 skills omitted/); assert.ok(Buffer.byteLength(index) <= MAX_SKILL_INDEX_BYTES);
});
test("cross-cwd index respects 30 entries / 4 KiB including omission note", t => {
  const h = fixture(t); for (let i = 0; i < 55; i++) h.put("s-" + String(i).padStart(2, "0"));
  const index = buildCrossCwdSkillIndex(h.options, h.root);
  const count = index.split("\n").filter(line => line.startsWith("- ")).length;
  assert.ok(count <= MAX_SKILL_INDEX_SKILLS); assert.ok(Buffer.byteLength(index) <= MAX_SKILL_INDEX_BYTES); assert.ok(count > 0);
  assert.ok(index.includes(`${MAX_SKILLS_LIST - count}+ skills omitted`));
  for (let i = 0; i < 55; i++) h.put("s-" + String(i).padStart(2, "0"), `---\nname: s-${String(i).padStart(2, "0")}\ndescription: ${"😀".repeat(200)}\n---\nBODY_SENTINEL`);
  const large = buildCrossCwdSkillIndex(h.options, h.root);
  assert.ok(Buffer.byteLength(large) <= MAX_SKILL_INDEX_BYTES); assert.doesNotMatch(large, /BODY_SENTINEL/);
  for (const line of large.split("\n").filter(line => line.startsWith("- "))) assert.equal(Array.from(line.split(": ")[1]!.split(" (")[0]!).length, 160);
});
