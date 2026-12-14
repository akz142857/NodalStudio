import type { Translate } from "../../i18n/messages";
import { docs, type Root } from "../../platform/docs";
import { contentDigest } from "../code-view/code-review-checks";
import type { Session } from "../docs/session";
import { agentLabel, baselineOf, checkBaseline, proposalDigest, publicText, readBaseline, verifiedProposal, type Proposal } from "./lead-proposal";

export function proposalPath(plan: Proposal, draft = plan.status !== "passed") {
  return `Nodal-Plans/${plan.topic}/${draft ? "draft-" : ""}v${String(plan.revision).padStart(3, "0")}.md`;
}

export function proposalText(plan: Proposal, t: Translate) {
  const body = plan.candidate;
  if (!body || !plan.digest) throw new Error("invalid");
  const sections = (["goal", "scope", "approach", "evidence", "risk", "delivery", "decisions"] as const)
    .map(key => `## ${t(`proposal.${key}`)}\n\n${body[key]}`);
  return [
    `# ${body.title} · v${plan.revision}`,
    t(plan.status === "outdated" ? "proposal.outdated" : plan.status === "passed" ? "proposal.reviewed" : "proposal.draftOnly"),
    `${t("lead.topics")} · ${plan.topic} · ${plan.baseline?.head ?? "local"} · ${plan.baseline?.fingerprint}`,
    `Lead · ${agentLabel(plan.author)}`,
    ...sections.slice(0, 4),
    `## ${t("proposal.checks")}`,
    ...body.checks.map(item => `- **${item.id}** ${item.condition}\n  - ${item.method}`),
    ...sections.slice(4),
    `## ${t("proposal.review")}`,
    plan.review ? `${agentLabel(plan.reviewer)} · ${body.focus}\n\n${plan.review.evidence}` : t("proposal.incomplete"),
    ...(plan.review?.issues ?? []).map(issue => `- ${issue.problem} · ${issue.evidence} · ${issue.recommendation}`),
    `SHA-256 · ${plan.digest}`,
  ].join("\n\n") + "\n";
}

function checkSession(session: Session, folder: Root, path: string) {
  if (session.busy || session.root !== folder || session.tabs.some(tab => tab.path === path
    && (tab.dirty || tab.conflict || tab.saving || tab.error))) throw new Error("conflict");
}

export async function writeProposal(plan: Proposal, session: Session, folder: Root, root: string, t: Translate,
  active: () => boolean): Promise<NonNullable<Proposal["document"]>> {
  const draft = plan.status !== "passed";
  if (!plan.candidate || await proposalDigest(plan) !== plan.digest || (!draft && !await verifiedProposal(plan))) throw new Error("invalid");
  const path = proposalPath(plan, draft);
  const text = proposalText(plan, t);
  publicText(text, root);
  function check() {
    if (!active()) throw new Error("changed");
    checkSession(session, folder, path);
  }
  check();
  for (const dir of ["Nodal-Plans", `Nodal-Plans/${plan.topic}`]) {
    try { await docs.mkdir(folder, dir); } catch (error) {
      if (String(error) !== "exists") throw error;
    }
    check();
  }
  const before = await readBaseline(root);
  if (!draft) checkBaseline(plan, before);
  check();
  const saved = await docs.save(folder, path, text, null);
  const disk = await docs.read(folder, path);
  check();
  if (disk.text !== text || disk.version !== saved.version) throw new Error("conflict");
  const after = baselineOf(await docs.proposalBaseline(folder, path, root));
  checkBaseline({ ...plan, baseline: before }, after);
  check();
  session.reload();
  return { path, version: disk.version, folder: folder.key, digest: await contentDigest(text), draft };
}

export class ProposalConflict extends Error {
  constructor(readonly diskText: string) {
    super("conflict");
  }
}

export function firstChange(expected: string, actual: string) {
  const left = expected.split("\n");
  const right = actual.split("\n");
  const index = left.findIndex((line, i) => line !== right[i]);
  const changed = index === -1 ? left.length : index;
  if (index === -1 && left.length === right.length) return;
  return { line: changed + 1, before: left[changed]?.slice(0, 260) ?? "", after: right[changed]?.slice(0, 260) ?? "" };
}

export async function checkSavedCopy(plan: Proposal, session: Session) {
  const file = plan.document;
  const folder = session.root;
  if (!folder || !file || file.folder !== folder.key || file.path !== proposalPath(plan, file.draft)) throw new Error("access");
  checkSession(session, folder, file.path);
  const disk = await docs.read(folder, file.path);
  if (disk.version !== file.version || await contentDigest(disk.text) !== file.digest) throw new ProposalConflict(disk.text);
  checkSession(session, folder, file.path);
  return { folder, file };
}

export async function checkProposalDocument(plan: Proposal, session: Session, root: string) {
  const { folder, file } = await checkSavedCopy(plan, session);
  if (!file.draft) {
    if (!await verifiedProposal(plan)) throw new Error("invalid");
    checkBaseline(plan, baselineOf(await docs.proposalBaseline(folder, file.path, root)));
  }
  checkSession(session, folder, file.path);
}
