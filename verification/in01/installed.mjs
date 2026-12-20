import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  cpSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { compare, decode } from "./frozen.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const here = join(root, "verification/in01");
const pin = JSON.parse(readFileSync(join(here, "tarball.json")));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "in01-consumer-")));
const hash = (buf) => createHash("sha256").update(buf).digest("hex");
const json = (path) => JSON.parse(readFileSync(path));
const run = (cmd, args, cwd = dir, extra = {}) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "", ...extra },
  });
const matrix = [];
try {
  const [pkg] = JSON.parse(
    run(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", dir],
      root,
    ),
  );
  const tarball = join(dir, pkg.filename);
  const verify = () => {
    const bytes = readFileSync(tarball);
    assert.equal(hash(bytes), pin.sha256);
    assert.equal(
      "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      pin.integrity,
    );
    assert.equal(pkg.integrity, pin.integrity);
    assert.equal(pkg.version, pin.version);
    assert.equal(pkg.files.length, pin.files);
    for (const f of pkg.files)
      assert(
        !/(^|\/)(verification|in01|test|node_modules)(\/|$)/.test(f.path),
        f.path,
      );
  };
  verify();
  const { devDependencies: versions } = json(join(root, "package.json"));
  const dependencies = Object.fromEntries(
    [
      "@nestjs/common",
      "@nestjs/core",
      "@prisma/client",
      "@prisma/adapter-pg",
      "pg",
      "rxjs",
      "reflect-metadata",
    ].map((name) => [name, versions[name]]),
  );
  dependencies["@nestarc/inbox"] = "file:./" + pkg.filename;
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies }),
  );
  console.log(
    run("npm", [
      "install",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=1",
    ]),
  );
  assert.equal(
    json(join(dir, "package-lock.json")).packages["node_modules/@nestarc/inbox"]
      .integrity,
    pin.integrity,
  );
  const consumer = createRequire(join(dir, "package.json"));
  const resolved = realpathSync(consumer.resolve("@nestarc/inbox"));
  assert.equal(
    resolved,
    join(dir, "node_modules/@nestarc/inbox/dist/index.js"),
  );
  assert.equal(
    realpathSync(consumer.resolve("@nestarc/inbox/sql/create-inbox-table.sql")),
    join(dir, "node_modules/@nestarc/inbox/src/sql/create-inbox-table.sql"),
  );
  for (const filename of [
    "base.mjs",
    "db.mjs",
    "frozen.mjs",
    "host.mjs",
    "frozen/base/inputs.jsonl",
    "frozen/base/SHA256SUMS",
  ])
    cpSync(join(here, filename), join(dir, "verification/in01", filename));
  for (const f of ["fixture-guard.ts", "generated"])
    cpSync(join(root, "test/prisma", f), join(dir, "test/prisma", f), {
      recursive: true,
    });
  const bins = [process.argv[2], process.execPath];
  assert(bins[0], "Pass the alternate Node binary as an absolute path");
  for (const bin of bins) {
    const node = run(bin, ["--version"]).trim();
    assert.match(node, /^v(22|24)\./);
    for (const major of [16, 18]) {
      const output = join(dir, node + "-" + major + ".jsonl");
      const log = run(
        process.execPath,
        [
          "scripts/with-test-db.mjs",
          bin,
          "--experimental-strip-types",
          join(dir, "verification/in01/base.mjs"),
          output,
        ],
        root,
        { INBOX_TEST_POSTGRES_IMAGE: "postgres:" + major + "-alpine" },
      );
      const version = log.match(/PostgreSQL (\d+\.\d+) .* (v\d+\.\d+\.\d+)/);
      assert(
        version && version[1].startsWith(major + ".") && version[2] === node,
        log,
      );
      const actual = readFileSync(output);
      const summary = compare(decode(actual.toString("utf8")));
      assert.deepEqual(actual, readFileSync(join(here, "observed.jsonl")));
      verify();
      const row = {
        node,
        postgres: version[1],
        ...summary,
        sha256: hash(actual),
      };
      console.log(row);
      matrix.push(row);
    }
  }
  assert.deepEqual(
    matrix
      .map((r) => r.node.slice(1, 3) + "/" + r.postgres.split(".")[0])
      .sort(),
    ["22/16", "22/18", "24/16", "24/18"],
  );
  writeFileSync(
    join(here, "installed.json"),
    JSON.stringify({ pin, matrix }, null, 2) + "\n",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
