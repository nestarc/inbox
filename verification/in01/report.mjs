import { histories, policies, violations, canonical } from "./model.mjs";
import { createHash } from "node:crypto";
const all = histories();
const inputs = all
  .map(({ steps, ...input }) => canonical(input) + "\n")
  .join("");
console.log("# IN01 단계별 대조\n");
console.log(
  "입력 SHA-256 `" + createHash("sha256").update(inputs).digest("hex") + "`\n",
);
console.log(
  "|정책|이력|단계|적용|복구|업무 충돌|보류|거부|위반|첫 위반 경로/단계|",
);
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---|");
for (const p of policies) {
  const group = all.filter((h) => h.policy === p),
    steps = group.flatMap((h) => h.steps);
  const count = (k) =>
    steps.filter((s) => (s.reply.host ?? s.reply.kind) === k).length;
  const failures = violations(group),
    first = failures[0];
  console.log(
    "|" +
      [
        p,
        group.length,
        steps.length,
        ...["applied", "recovered", "conflict", "manual", "denied"].map(count),
        failures.length,
        first ? first.id + "/" + first.step : "없음",
      ].join("|") +
      "|",
  );
}
console.log(
  "\n각 칸은 호출 응답 또는 처리 판정과 결과, 영수증별 토큰/버전과 상태, 업무 누적 확정 수를 차례로 보여 준다. P는 대기, C는 완료, D는 영구 실패다. lost는 응답 유실이며 별도의 ACK 유실은 ack=lost로 표시한다.",
);
const examples = {
  "01": "ACK 유실 뒤 재전달",
  "04": "새 메시지에 같은 내용",
  "05": "새 메시지에 변경 내용",
  "08": "실패 복구와 이전 버전 거부",
  10: "같은 배송 재생",
  11: "같은 UUID로 재조회",
  12: "새 UUID와 같은 G1",
  13: "별도 승인한 G2",
  19: "권한 재발급과 재승인",
  20: "근거 복구",
};
for (const id of Object.keys(examples).sort()) {
  const group = all.filter((h) => h.id === id);
  console.log("\n## " + id + " · " + examples[id] + "\n");
  console.log("|단계|" + policies.join("|") + "|\n|---|---|---|---|---|");
  group[0].commands.forEach((c, i) => {
    const cells = group.map(({ steps }) => {
      const { reply: r, inbox, effects: e } = steps[i];
      return [
        r.host ?? r.kind,
        r.result ?? r.id,
        r.ack ? "ack=" + r.ack : null,
        inbox
          .map((x) => x.id + "@" + x.token + "/" + x.version + x.status[0])
          .join(","),
        e.applied.length,
      ]
        .filter((x) => x != null)
        .join(" ");
    });
    const label = [i + 1, c.op, c.request ?? c.message ?? c.id, c.g]
      .filter(Boolean)
      .join(" ");
    console.log("|" + label + "|" + cells.join("|") + "|");
  });
}
