import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { verifyArtifact } from "./release-artifact.mjs";

const tenancyOnly = process.argv.includes("--tenancy");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const releaseTarball = process.env.INBOX_RELEASE_TARBALL;
const releaseMetadata = process.env.INBOX_RELEASE_METADATA;
const candidateMode =
  releaseTarball !== undefined || releaseMetadata !== undefined;
if (
  candidateMode &&
  (!releaseTarball ||
    !releaseMetadata ||
    !isAbsolute(releaseTarball) ||
    !isAbsolute(releaseMetadata))
) {
  throw new Error(
    "Set both INBOX_RELEASE_TARBALL and INBOX_RELEASE_METADATA to absolute paths.",
  );
}
let activeChild;
let interrupted;
let candidate;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = signal;
    activeChild?.kill(signal);
  });
}
if (
  process.env.INBOX_TEST_DATABASE !== "1" ||
  !process.env.INBOX_TEST_DATABASE_URL
) {
  throw new Error(
    "Use scripts/with-test-db.mjs to provide a disposable database.",
  );
}

function run(command, args, cwd, env = process.env, capture = false) {
  return new Promise((done, reject) => {
    if (interrupted) return reject(new Error(`Interrupted by ${interrupted}`));
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    });
    activeChild = child;
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (activeChild === child) activeChild = undefined;
      return code === 0
        ? done(output.trim())
        : reject(new Error(`${command} exited ${code}`));
    });
  });
}

const directory = await mkdtemp(
  join(tmpdir(), "nestarc-inbox-packed-examples-"),
);
async function verifyCandidateAfterTests() {
  if (!candidate) return;
  if (
    !(await readFile(releaseMetadata)).equals(candidate.metadataBytes) ||
    !(await readFile(candidate.metadataPath)).equals(candidate.metadataBytes)
  )
    throw new Error("Release candidate metadata changed during example tests.");
  await verifyArtifact(
    releaseTarball,
    candidate.metadataPath,
    candidate.options,
  );
  await verifyArtifact(
    candidate.tarballPath,
    candidate.metadataPath,
    candidate.options,
  );
}
try {
  const cache =
    process.env.npm_config_cache ??
    process.env.NPM_CONFIG_CACHE ??
    join(tmpdir(), "nestarc-inbox-example-npm-cache");
  let tarball;
  if (candidateMode) {
    const manifest = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    );
    const options = {
      expectedVersion: manifest.version,
      ...(process.env.GITHUB_SHA
        ? { expectedCommit: process.env.GITHUB_SHA }
        : {}),
    };
    const metadataBytes = await readFile(releaseMetadata);
    await verifyArtifact(releaseTarball, releaseMetadata, options);
    tarball = join(directory, basename(releaseTarball));
    const metadataPath = join(directory, "release-metadata.json");
    await copyFile(releaseTarball, tarball);
    await writeFile(metadataPath, metadataBytes, { flag: "wx" });
    await chmod(tarball, 0o444);
    await chmod(metadataPath, 0o444);
    await verifyArtifact(tarball, metadataPath, options);
    candidate = { tarballPath: tarball, metadataPath, metadataBytes, options };
    console.log(`Verified release candidate: ${basename(tarball)}.`);
  } else {
    await run("npm", ["run", "build"], root);
    const result = JSON.parse(
      await run(
        "npm",
        [
          "pack",
          "--ignore-scripts",
          "--json",
          "--cache",
          cache,
          "--pack-destination",
          directory,
        ],
        root,
        process.env,
        true,
      ),
    );
    if (
      result.length !== 1 ||
      !/^nestarc-inbox-[\w.-]+\.tgz$/.test(result[0].filename)
    ) {
      throw new Error("Unexpected npm pack result.");
    }
    tarball = join(directory, result[0].filename);
  }

  async function installExamples(name, legacy = false) {
    // Extract a fresh copy for each install. Never reuse another lane's
    // node_modules, generated client or dependency manifest.
    const unpacked = join(directory, name);
    await mkdir(unpacked);
    await run("tar", ["-xzf", tarball, "-C", unpacked], root);
    const packageDir = join(unpacked, "package");
    if (tenancyOnly) {
      const inbox = JSON.parse(
        await readFile(join(packageDir, "package.json"), "utf8"),
      );
      assert.equal(
        inbox.peerDependencies?.["@nestarc/tenancy"],
        "^0.16.2 || ^0.18.0",
        "Unexpected Tenancy peer range",
      );
      assert.equal(
        inbox.peerDependenciesMeta?.["@nestarc/tenancy"]?.optional,
        true,
        "Tenancy must remain optional",
      );
    }
    const consumer = join(packageDir, "examples");
    if (legacy) {
      const path = join(consumer, "package.json");
      const manifest = JSON.parse(await readFile(path, "utf8"));
      manifest.dependencies["@nestarc/tenancy"] = "0.16.2";
      // 0.16.2 references these optional types in its public declarations.
      manifest.devDependencies["@opentelemetry/api"] = "1.9.0";
      await writeFile(path, JSON.stringify(manifest));
    }
    await run(
      "npm",
      [
        "install",
        tenancyOnly ? "--save-exact" : "--no-save",
        "--strict-peer-deps",
        "--no-audit",
        "--no-fund",
        "--cache",
        cache,
        tarball,
      ],
      consumer,
    );
    return consumer;
  }

  if (tenancyOnly) {
    const env = {
      ...process.env,
      INBOX_EXAMPLE_DATABASE_URL: process.env.INBOX_TEST_DATABASE_URL,
    };
    for (const version of ["0.18.0", "0.16.2"]) {
      const legacy = version === "0.16.2";
      const consumer = await installExamples(version, legacy);
      const installed = JSON.parse(
        await readFile(
          join(consumer, "node_modules", "@nestarc", "tenancy", "package.json"),
          "utf8",
        ),
      );
      assert.equal(installed.version, version);
      await run("npm", ["ls", "@nestarc/inbox", "@nestarc/tenancy"], consumer);
      await run("npm", ["run", "generate"], consumer, env);
      await run(
        "npm",
        ["run", "build", "--", "--skipLibCheck", "false"],
        consumer,
        env,
      );
      await run("npm", ["run", "db:prepare"], consumer, env);
      await run(
        process.execPath,
        ["dist/tenancy/main.js", ...(legacy ? ["--legacy-context"] : [])],
        consumer,
        env,
      );
    }
  } else {
    const consumer = await installExamples("unpacked");
    // This runs the examples shipped INSIDE the tarball with their own dependency
    // tree. Repository source imports and the repository node_modules cannot mask
    // missing package assets, exports, or example dependencies.
    const { withRabbitmq } = require(
      join(consumer, "scripts", "with-rabbitmq.cjs"),
    );
    const { withBrokers } = require(
      join(consumer, "scripts", "with-brokers.cjs"),
    );
    await withRabbitmq(async (brokerUrl) => {
      await withBrokers(async (brokers) => {
        await run(
          process.execPath,
          ["scripts/smoke.cjs", "--rabbitmq", "--brokers"],
          consumer,
          {
            ...process.env,
            ...brokers,
            INBOX_EXAMPLE_AMQP_URL: brokerUrl,
          },
        );
      });
    });
  }
} finally {
  try {
    await verifyCandidateAfterTests();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
console.log(
  tenancyOnly
    ? "Packed Inbox with Tenancy 0.16.2 and 0.18.0 passed strict installation, types and PostgreSQL RLS."
    : "Packed outbox, webhook, tenancy, idempotency, RabbitMQ, Kafka, SQS-compatible, and BullMQ examples passed.",
);
