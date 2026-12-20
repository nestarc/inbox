import { writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { canonical, histories } from "./model.mjs";
const dir = new URL("./frozen/base/", import.meta.url);
mkdirSync(dir, { recursive: true });
const rows = histories();
function save(name, list) {
  const content = list.map((x) => canonical(x) + "\n").join("");
  writeFileSync(new URL(name, dir), content, { flag: "wx" });
  return (
    createHash("sha256").update(content).digest("hex") + "  " + name + "\n"
  );
}
writeFileSync(
  new URL("SHA256SUMS", dir),
  save(
    "inputs.jsonl",
    rows.map(({ steps, ...input }) => input),
  ) +
    save(
      "expected.jsonl",
      rows.flatMap((h) => h.steps),
    ),
  { flag: "wx" },
);
