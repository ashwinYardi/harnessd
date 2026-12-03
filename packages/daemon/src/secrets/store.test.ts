import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Exec } from "../status/detect.ts";
import { createSecretStore, SecretError } from "./store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function home() {
  const root = await mkdtemp(join(tmpdir(), "harnessd-secrets-"));
  roots.push(root);
  return root;
}

const KEY = "lin_api_s3cretvalue0123456789";
const HOOK = "https://hooks.slack.com/services/T000/B000/s3cretHOOK";

test("save writes one 0600 file per secret in a 0700 folder, through a temp file", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  assert.deepEqual(await store.state("linear.api_key"), {
    id: "linear.api_key",
    set: false,
    source: null,
    stored: false,
  });
  const saved = await store.save("linear.api_key", `  ${KEY}\n`);
  assert.deepEqual(saved, { id: "linear.api_key", set: true, source: "saved", stored: true });
  const folder = join(dir, "secrets");
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(join(folder, "linear.api_key"))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(folder, "linear.api_key"), "utf8"), KEY);
  assert.deepEqual(await readdir(folder), ["linear.api_key"]);
  assert.deepEqual(await store.resolve("linear.api_key"), { value: KEY, source: "saved" });
});

test("save tightens a folder that is too open", async () => {
  const dir = await home();
  await mkdir(join(dir, "secrets"), { mode: 0o755 });
  const store = createSecretStore({ globalDir: dir, env: {} });
  await store.save("slack.webhook_url", HOOK);
  assert.equal((await stat(join(dir, "secrets"))).mode & 0o777, 0o700);
});

test("lookup order: saved value, then the environment variable", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: { LINEAR_API_KEY: "lin_api_fromenv" } });
  assert.deepEqual(await store.state("linear.api_key"), {
    id: "linear.api_key",
    set: true,
    source: "env",
    stored: false,
  });
  assert.deepEqual(await store.resolve("linear.api_key"), {
    value: "lin_api_fromenv",
    source: "env",
  });
  await store.save("linear.api_key", KEY);
  assert.equal(await store.value("linear.api_key"), KEY);
  await store.remove("linear.api_key");
  assert.equal(await store.value("linear.api_key"), "lin_api_fromenv");
  assert.deepEqual(await readdir(join(dir, "secrets")), []);
});

test("a reference is written to config.toml, never the value, and replaces a saved file", async () => {
  const dir = await home();
  await writeFile(join(dir, "config.toml"), '# mine\n[linear]\nteam_id = "MET"\n');
  const store = createSecretStore({ globalDir: dir, env: { MY_HOOK: HOOK } });
  await store.save("slack.webhook_url", "https://hooks.slack.com/services/old");
  const state = await store.save("slack.webhook_url", "env:MY_HOOK");
  // An env: reference is stored here, so it can be removed, unlike the variable fallback.
  assert.deepEqual(state, { id: "slack.webhook_url", set: true, source: "env", stored: true });
  assert.equal(
    await readFile(join(dir, "config.toml"), "utf8"),
    '# mine\n[linear]\nteam_id = "MET"\n\n[secrets.slack]\nwebhook_url = "env:MY_HOOK"\n',
  );
  assert.deepEqual(await readdir(join(dir, "secrets")), []);
  assert.deepEqual(await store.resolve("slack.webhook_url"), { value: HOOK, source: "env" });

  // A saved value replaces the reference.
  await store.save("slack.webhook_url", HOOK);
  assert.equal(
    await readFile(join(dir, "config.toml"), "utf8"),
    '# mine\n[linear]\nteam_id = "MET"\n',
  );
  assert.equal((await store.resolve("slack.webhook_url"))?.source, "saved");
});

test("an op:// reference is read with the op CLI at use time, argv only, and cached", async () => {
  const dir = await home();
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    return { code: 0, stdout: `${KEY}\n`, stderr: "" };
  };
  let now = 0;
  const store = createSecretStore({ globalDir: dir, env: {}, exec, now: () => now });
  const ref = "op://Private/Linear API; rm -rf ~/credential";
  await assert.rejects(store.save("linear.api_key", "op://Private"), SecretError);
  await assert.rejects(store.save("linear.api_key", ref), SecretError);
  await store.save("linear.api_key", "op://Private/Linear/credential");
  assert.deepEqual(await store.state("linear.api_key"), {
    id: "linear.api_key",
    set: true,
    source: "1Password",
    stored: true,
  });
  assert.equal(calls.length, 0, "state never runs op");
  assert.deepEqual(await store.resolve("linear.api_key"), { value: KEY, source: "1Password" });
  await store.resolve("linear.api_key");
  assert.deepEqual(calls, [
    { cmd: "op", args: ["read", "--no-newline", "op://Private/Linear/credential"] },
  ]);
  now += 10 * 60_000;
  await store.resolve("linear.api_key");
  assert.equal(calls.length, 2, "the cache expires");
});

test("a failed op read is a SecretError that names the reference source, not a value", async () => {
  const dir = await home();
  const results = [
    { code: 127, stdout: "", stderr: "" },
    { code: 1, stdout: "", stderr: `[ERROR] could not read ${KEY}\nmore` },
    { code: 124, stdout: "", stderr: "" },
  ];
  const exec: Exec = async () => results.shift() ?? { code: 1, stdout: "", stderr: "" };
  const store = createSecretStore({ globalDir: dir, env: {}, exec });
  // A value this store has seen is masked in op's error output too.
  await store.save("linear.api_key", KEY);
  await store.save("linear.api_key", "op://Private/Linear/credential");
  const messages: string[] = [];
  for (let i = 0; i < 3; i++) {
    await assert.rejects(store.resolve("linear.api_key"), (e: unknown) => {
      assert.ok(e instanceof SecretError);
      messages.push(e.message);
      return true;
    });
  }
  assert.deepEqual(messages, [
    "1Password: the op CLI is not installed",
    "1Password: op read failed: [ERROR] could not read ***",
    "1Password: op read timed out",
  ]);
});

test("an env: reference to an unset variable is an error, not a silent fallback", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: { LINEAR_API_KEY: "lin_api_fromenv" } });
  await store.save("linear.api_key", "env:OTHER_KEY");
  await assert.rejects(
    store.resolve("linear.api_key"),
    (e: unknown) => e instanceof SecretError && e.message === "env:OTHER_KEY is not set",
  );
});

test("invalid values are refused, and the error never repeats them", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  const bad: Array<[Parameters<typeof store.save>[0], string]> = [
    ["linear.api_key", ""],
    ["linear.api_key", "lin_api_a b"],
    ["linear.api_key", "lin_api_\u0007x"],
    ["linear.api_key", "x".repeat(5000)],
    ["slack.webhook_url", "http://hooks.slack.com/services/plain"],
    ["slack.webhook_url", "s3cret-not-a-url"],
    ["slack.webhook_url", "env:9NOPE"],
  ];
  for (const [id, value] of bad) {
    await assert.rejects(
      store.save(id, value),
      (e: unknown) =>
        e instanceof SecretError &&
        e.code === "invalid" &&
        (value.trim() === "" || !e.message.includes(value.trim())),
    );
  }
  assert.deepEqual(await readdir(dir), []);
});

test("known() lists every value read, longest first, for redaction", async () => {
  const dir = await home();
  const store = createSecretStore({
    globalDir: dir,
    env: { HARNESSD_SLACK_WEBHOOK_URL: HOOK },
  });
  await store.save("linear.api_key", KEY);
  await store.resolve("linear.api_key");
  await store.resolve("slack.webhook_url");
  assert.deepEqual(store.known(), [HOOK, KEY]);
});

test("a saved file that others can read, or a link, is refused, and Replace still works", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  await store.save("linear.api_key", KEY);
  await chmod(join(dir, "secrets", "linear.api_key"), 0o644);
  await assert.rejects(
    store.resolve("linear.api_key"),
    (e: unknown) =>
      e instanceof SecretError &&
      e.message === "the saved linear.api_key can be read by others; save it again",
  );
  assert.deepEqual(await store.state("linear.api_key"), {
    id: "linear.api_key",
    set: true,
    source: "saved",
    stored: true,
  });
  await store.save("linear.api_key", KEY);
  assert.equal(await store.value("linear.api_key"), KEY);

  await rm(join(dir, "secrets", "linear.api_key"));
  await writeFile(join(dir, "elsewhere"), KEY, { mode: 0o600 });
  await symlink(join(dir, "elsewhere"), join(dir, "secrets", "linear.api_key"));
  await assert.rejects(store.resolve("linear.api_key"), /not a plain file/);
});

test("a secrets folder that is a link is refused before any write", async () => {
  const dir = await home();
  const other = await home();
  await symlink(other, join(dir, "secrets"));
  const store = createSecretStore({ globalDir: dir, env: {} });
  await assert.rejects(store.save("linear.api_key", KEY), /is not a plain folder/);
  assert.deepEqual(await readdir(other), []);
});

test("writing a reference keeps config.toml's own mode", async () => {
  const dir = await home();
  await writeFile(join(dir, "config.toml"), "[daemon]\nport = 4747\n", { mode: 0o600 });
  const store = createSecretStore({ globalDir: dir, env: {} });
  await store.save("linear.api_key", "env:MY_KEY");
  assert.equal((await stat(join(dir, "config.toml"))).mode & 0o777, 0o600);
});

// MET-409: a Project's own Linear key (D-030, D-091).
const PROJECT_KEY = "lin_api_projectkey0123456789";

test("a Project key is one 0600 file, project.<name>.linear.api_key, in the 0700 folder", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  assert.deepEqual(await store.projectState("app", "linear.api_key"), {
    project: "app",
    id: "linear.api_key",
    set: false,
    source: null,
    stored: false,
  });
  const saved = await store.saveProject("app", "linear.api_key", ` ${PROJECT_KEY}\n`);
  assert.deepEqual(saved, {
    project: "app",
    id: "linear.api_key",
    set: true,
    source: "saved (Project)",
    stored: true,
  });
  const folder = join(dir, "secrets");
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  const file = join(folder, "project.app.linear.api_key");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, "utf8"), PROJECT_KEY);
  // Written through a temp file and a rename: nothing else is left in the folder.
  assert.deepEqual(await readdir(folder), ["project.app.linear.api_key"]);
  // The global key is not touched.
  assert.equal(await store.resolve("linear.api_key"), undefined);
});

test("Project lookup: its own key, then the global saved key or reference, then LINEAR_API_KEY", async () => {
  const dir = await home();
  let ran = 0;
  const exec: Exec = async () => {
    ran++;
    return { code: 0, stdout: "lin_api_from_op", stderr: "" };
  };
  const store = createSecretStore({
    globalDir: dir,
    env: { LINEAR_API_KEY: "lin_api_fromenv" },
    exec,
  });
  assert.deepEqual(await store.resolve("linear.api_key", "app"), {
    value: "lin_api_fromenv",
    source: "env",
  });
  assert.deepEqual(await store.projectState("app", "linear.api_key"), {
    project: "app",
    id: "linear.api_key",
    set: true,
    source: "env",
    stored: false,
  });
  await store.save("linear.api_key", "op://vault/linear/key");
  assert.deepEqual(await store.resolve("linear.api_key", "app"), {
    value: "lin_api_from_op",
    source: "1Password",
  });
  assert.equal(ran, 1);
  await store.save("linear.api_key", KEY);
  assert.deepEqual(await store.resolve("linear.api_key", "app"), { value: KEY, source: "saved" });
  await store.saveProject("app", "linear.api_key", PROJECT_KEY);
  assert.deepEqual(await store.resolve("linear.api_key", "app"), {
    value: PROJECT_KEY,
    source: "saved (Project)",
  });
  assert.equal(await store.value("linear.api_key", "app"), PROJECT_KEY);
  // Another Project, and the global lookup, never see this Project's key.
  assert.deepEqual(await store.resolve("linear.api_key", "other"), { value: KEY, source: "saved" });
  assert.deepEqual(await store.resolve("linear.api_key"), { value: KEY, source: "saved" });
  assert.ok(store.known().includes(PROJECT_KEY));

  const removed = await store.removeProject("app", "linear.api_key");
  assert.deepEqual(removed, {
    project: "app",
    id: "linear.api_key",
    set: true,
    source: "saved",
    stored: false,
  });
  assert.deepEqual(await store.resolve("linear.api_key", "app"), { value: KEY, source: "saved" });
  // The global key stays after a Project remove.
  assert.deepEqual(await readdir(join(dir, "secrets")), ["linear.api_key"]);
});

test("a Project key is a value only: a reference is refused and writes nothing", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  for (const text of ["op://vault/linear/key", "env:LINEAR_API_KEY", "", "two words"]) {
    await assert.rejects(
      store.saveProject("app", "linear.api_key", text),
      (e: unknown) => e instanceof SecretError && e.code === "invalid",
      text,
    );
  }
  assert.equal(await stat(join(dir, "secrets")).catch(() => null), null);
  assert.equal(await stat(join(dir, "config.toml")).catch(() => null), null);
});

test("a Project name that fails the D-091 pattern never names a file", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  for (const name of ["../x", "A", "", ".hidden", "a/b"]) {
    await assert.rejects(
      store.saveProject(name, "linear.api_key", PROJECT_KEY),
      (e: unknown) => e instanceof SecretError && e.code === "invalid",
      name,
    );
    await assert.rejects(store.resolve("linear.api_key", name), SecretError, name);
  }
  assert.equal(await stat(join(dir, "secrets")).catch(() => null), null);
});

test("a Project key file others can read is refused, and its state still counts as stored", async () => {
  const dir = await home();
  const store = createSecretStore({ globalDir: dir, env: {} });
  await store.saveProject("app", "linear.api_key", PROJECT_KEY);
  await chmod(join(dir, "secrets", "project.app.linear.api_key"), 0o644);
  await assert.rejects(store.resolve("linear.api_key", "app"), /can be read by others/);
  assert.equal((await store.projectState("app", "linear.api_key")).stored, true);
});
