// Opt-in fixture only. Run with Node and a new directory, then import in an
// isolated desktop test window with that directory open. No model requests.
const subjects = [
  "会员退款期限",
  "商家提现周期",
  "库存预警阈值",
  "发票申请时限",
  "包裹跟踪频率",
  "订单取消窗口",
  "优惠券有效期",
  "运费补贴上限",
  "预约改期次数",
  "客户积分倍率",
  "Session expiry",
  "Vendor settlement",
  "Parcel retention",
  "Invoice grace",
  "Trial quota",
  "Report interval",
  "Discount ceiling",
  "Booking cutoff",
  "Storage capacity",
  "Archive rotation",
];
const absent = ["冰川考察", "极地邮局", "木星轨道", "lunar observatory", "volcanic ash"];
const disputed = ["会员冻结时长", "换货申请期限", "商品保修天数", "Delivery deadline", "Warehouse delay"];
export const files = { "Start.md": "# Notes\n\nOnly for the isolated Docs test." };
export const cases = [];
subjects.forEach((subject, i) => {
  const path = "D" + i + "/policy.md";
  files[path] =
    "# Policy\n\n## Terms\n" +
    subject +
    " = " +
    (10 + i) +
    "\nException: premium only.\n\n## Terms\nPRIVATE-EXCLUDED-" +
    i;
  cases.push({ question: i < 10 ? subject + "是多少？" : "What is the " + subject + "?", paths: [path] });
});
for (const question of absent) cases.push({ question, paths: [] });
disputed.forEach((question, i) => {
  const paths = ["A", "B"].map((side) => side + i + "/policy.md");
  paths.forEach((path, k) => {
    files[path] = "# Rules\n## 条款\n" + question + " = " + (k ? 30 : 15) + " days\n\n## Notes\nPRIVATE-EXCLUDED";
  });
  cases.push({ question, paths });
});
subjects.forEach((subject, i) => cases.push({ question: '"' + subject + '"', paths: ["D" + i + "/policy.md"] }));

if (typeof document === "undefined") {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const folder = process.argv[2];
  if (!folder) throw Error("Pass an empty fixture directory");
  for (const [name, text] of Object.entries(files)) {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { flag: "wx" });
  }
}

export async function measure(folderKey) {
  if (!folderKey || document.querySelector(".docs-sidebar")?.dataset.docsRoot !== folderKey)
    throw Error("Unexpected folder");
  const scope = document.querySelector(".docs-organize");
  const editor = scope.querySelector("textarea");
  const trigger = () => scope.querySelector(".docs-recall button");
  const frame = () => new Promise(requestAnimationFrame);
  const samples = [];
  for (const { question, paths } of cases) {
    const input = scope.querySelector(".docs-recall input") ?? editor;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, question);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await frame();
    const start = performance.now();
    trigger().click();
    await frame();
    while (!scope.querySelector('.docs-recall [aria-busy="false"]')) {
      if (performance.now() - start > 10000) throw Error("No completed results for " + question);
      await frame();
    }
    const rows = [...scope.querySelectorAll(".docs-source-row")].filter((node) => node.getBoundingClientRect().height);
    const listed = rows.map((node) => node.querySelector("summary").textContent);
    const leaked = rows.some((node) => node.querySelector("pre").textContent.includes("PRIVATE-EXCLUDED"));
    const ok =
      !leaked &&
      !scope.querySelector('[role="alert"]') &&
      (paths.length
        ? paths.every((p) => listed.slice(0, 5).some((text) => text.includes("· " + p + " ·")))
        : !rows.length && !!scope.querySelector(".docs-recall [role=status]").textContent.trim());
    samples.push({ question, ms: performance.now() - start, ok, listed });
  }
  return samples;
}
