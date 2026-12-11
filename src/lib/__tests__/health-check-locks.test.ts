import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "os";
import { join } from "path";
import {
  busyProviderIds,
  credentialDirKey,
  singleFlight,
  withCredentialDirLock,
} from "../health-check-locks";

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("credentialDirKey", () => {
  it("treats a blank configDir as the default ~/.claude dir", () => {
    assert.equal(credentialDirKey({ type: "cli", configDir: null }), credentialDirKey({ type: "cli", configDir: "  " }));
    assert.equal(credentialDirKey({ type: "cli", configDir: null }), credentialDirKey({ type: "cli", configDir: join(homedir(), ".claude") }));
  });

  it("keeps Claude and Codex dirs apart and ignores key-based providers", () => {
    assert.notEqual(credentialDirKey({ type: "cli", configDir: "/x" }), credentialDirKey({ type: "codex-cli", configDir: "/x" }));
    assert.equal(credentialDirKey({ type: "api", configDir: null }), null);
  });
});

describe("busyProviderIds", () => {
  const providers = [
    { id: "a", type: "cli", configDir: null },
    { id: "b", type: "cli", configDir: "" },
    { id: "c", type: "cli", configDir: "/other" },
    { id: "d", type: "api", configDir: null },
  ];

  it("marks every connection sharing a running task's config dir as busy", () => {
    assert.deepEqual([...busyProviderIds(providers, ["a"])].sort(), ["a", "b"]);
  });

  it("marks only the running provider when it has its own dir", () => {
    assert.deepEqual([...busyProviderIds(providers, ["c"])], ["c"]);
    assert.deepEqual([...busyProviderIds(providers, ["d"])], ["d"]);
    assert.equal(busyProviderIds(providers, []).size, 0);
  });
});

describe("withCredentialDirLock", () => {
  it("runs calls for the same dir one after another", async () => {
    const events: string[] = [];
    const job = (name: string) => async () => {
      events.push(`${name}:start`);
      await tick();
      events.push(`${name}:end`);
      return name;
    };
    const results = await Promise.all([
      withCredentialDirLock("cli:/same", job("one")),
      withCredentialDirLock("cli:/same", job("two")),
    ]);
    assert.deepEqual(results, ["one", "two"]);
    assert.deepEqual(events, ["one:start", "one:end", "two:start", "two:end"]);
  });

  it("lets different dirs run in parallel and a failure not block the next call", async () => {
    const events: string[] = [];
    await Promise.all([
      withCredentialDirLock("cli:/x", async () => { events.push("x:start"); await tick(); events.push("x:end"); }),
      withCredentialDirLock("cli:/y", async () => { events.push("y:start"); await tick(); events.push("y:end"); }),
    ]);
    assert.deepEqual(events.slice(0, 2).sort(), ["x:start", "y:start"]);

    const failed = withCredentialDirLock("cli:/z", async () => { throw new Error("boom"); });
    const next = withCredentialDirLock("cli:/z", async () => "ok");
    await assert.rejects(failed, /boom/);
    assert.equal(await next, "ok");
  });
});

describe("singleFlight", () => {
  it("shares one run between overlapping callers, then starts fresh", async () => {
    let runs = 0;
    const fn = async () => { runs++; await tick(); return runs; };
    const [a, b] = await Promise.all([singleFlight("k", fn), singleFlight("k", fn)]);
    assert.equal(a, 1);
    assert.equal(b, 1);
    assert.equal(runs, 1);
    await tick();
    assert.equal(await singleFlight("k", fn), 2);
  });
});
