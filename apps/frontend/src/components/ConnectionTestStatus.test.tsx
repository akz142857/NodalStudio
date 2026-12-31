import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ConnectionTestStatus } from "./ConnectionTestStatus";
import { connectionFailure } from "./connection-test-state";
import type { SaveDataSourceInput } from "../platform";
afterEach(cleanup);
const form: SaveDataSourceInput = {
  displayName: "Fixture", host: "localhost", port: 5432, database: "app", username: "user", password: "fixture",
  databaseType: "postgreSql", sslMode: "prefer", security: { tls: {}, ssh: { host: "jump", port: 22, username: "user", authentication: "password" } },
};
it("shows all network nodes in order, including disabled TLS", () => {
  render(<ConnectionTestStatus form={{ ...form, databaseType: "mySql", database: "", sslMode: "disable" }} state={{ status: "success", result: { database: { name: "", databaseType: "mySql", version: "8.4" }, sslActive: false, serverReadOnly: false } }} />);
  const route = within(screen.getByRole("list"));
  const nodes = route.getAllByRole("listitem");
  expect(nodes).toHaveLength(3);
  expect(within(nodes[0]).getByRole("group", { name: "SSH status" })).toHaveTextContent("Connected");
  expect(within(nodes[1]).getByRole("group", { name: "TLS status" })).toHaveTextContent("Not enabled");
  expect(within(nodes[2]).getByRole("group", { name: "Server status" })).toHaveTextContent("Connected");
  expect(nodes.map((node) => node.getAttribute("data-tone"))).toEqual(["success", "neutral", "success"]);
  expect(screen.getByRole("status")).toHaveTextContent("Server connected");
});
it("does not claim TLS passed when Prefer falls back to plaintext", () => {
  render(<ConnectionTestStatus form={form} state={{ status: "success", result: { database: { name: "app", databaseType: "postgreSql", version: "16" }, sslActive: false, serverReadOnly: false } }} />);
  expect(screen.getByRole("status")).toHaveTextContent("Not encrypted");
  expect(screen.getByRole("status")).toHaveTextContent("Choose Require or Verify full");
  expect(within(screen.getByRole("list")).getByRole("group", { name: "TLS status" })).toHaveTextContent("Not encrypted");
});
it("guides the user to TLS when PostgreSQL rejects an unencrypted connection", () => {
  render(<ConnectionTestStatus form={{ ...form, sslMode: "disable" }} state={{ status: "error", failure: {
    stage: "tls", code: "unencryptedConnectionRejected", message: "Native fallback", sshConnected: true,
  } }} />);
  const result = within(screen.getByRole("alert"));
  expect(result.getByText("Unencrypted connection rejected")).toBeVisible();
  expect(result.getByText(/Choose Require or Verify full in the TLS tab/)).toBeVisible();
  expect(result.getByRole("group", { name: "SSH status" })).toHaveTextContent("Connected");
  expect(result.getByRole("group", { name: "TLS status" })).toHaveTextContent("Not enabled");
});
it("offers a TLS retry for a new MySQL login without blaming metadata permissions", () => {
  let retries = 0;
  render(<ConnectionTestStatus form={{ ...form, databaseType: "mySql", sslMode: "disable" }}
    state={{ status: "error", failure: { stage: "tls", code: "mysqlLoginRequiresTls", message: "Native fallback", sshConnected: true } }}
    onRequireTls={() => { retries++; }} />);
  const result = within(screen.getByRole("alert"));
  expect(result.getByText("This MySQL login requires TLS")).toBeVisible();
  expect(retries).toBe(0);
  result.getByRole("button").click();
  expect(retries).toBe(1);
});
it("keeps successful SSH visible when database authentication fails", () => {
  render(<ConnectionTestStatus form={form} state={{ status: "error", failure: { stage: "database", message: "Authentication rejected", sshConnected: true } }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("SSHConnected");
  expect(screen.getByRole("alert")).toHaveTextContent("TLSNot verified");
});
it("keeps the established connection visible when reading server metadata times out", () => {
  render(<ConnectionTestStatus form={form} state={{
    status: "error",
    failure: { stage: "timeout", code: "connectionMetadataTimeout", message: "Metadata timed out", sshConnected: true },
    progress: { phase: "metadata", sshConnected: true },
  }} />);
  expect(screen.getByRole("group", { name: "SSH status" })).toHaveTextContent("Connected");
  expect(screen.getByRole("group", { name: "TLS status" })).toHaveTextContent("Not verified");
  expect(screen.getByRole("group", { name: "Database status" })).toHaveTextContent("Connected");
});
it("handles structured native errors and plain platform errors", () => {
  expect(connectionFailure({ stage: "ssh", message: "Unknown host key", sshConnected: false }).stage).toBe("ssh");
  expect(connectionFailure(new Error("Unavailable")).message).toBe("Unavailable");
});
it("reports missing App Store host authorization as configuration with SSH still untested", () => {
  const failure = connectionFailure({
    stage: "configuration", code: "sshKnownHostsRequired", message: "Native fallback message", sshConnected: false,
  });
  render(<ConnectionTestStatus form={form} state={{ status: "error", failure }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Check connection settings");
  expect(screen.getByRole("alert")).toHaveTextContent("In the SSH tab, use Choose to authorize a trusted known_hosts file");
  expect(screen.getByRole("group", { name: "SSH status" })).toHaveTextContent("Not tested");
});
it("shows separate checks and truthful indeterminate progress", () => {
  render(<ConnectionTestStatus form={form} state={{ status: "testing", progress: { phase: "handshake", sshConnected: true } }} />);
  expect(screen.getByRole("group", { name: "SSH status" })).toHaveTextContent("Connected");
  expect(screen.getByRole("group", { name: "TLS status" })).toHaveTextContent("Negotiating");
  expect(screen.getByRole("group", { name: "Database status" })).toHaveTextContent("Connecting");
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
});
it("preserves finished SSH after cancellation without marking TLS successful", () => {
  render(<ConnectionTestStatus form={form} state={{ status: "cancelled", progress: { phase: "handshake", sshConnected: true } }} />);
  expect(screen.getByRole("group", { name: "SSH status" })).toHaveTextContent("Connected");
  expect(screen.getByRole("group", { name: "TLS status" })).toHaveTextContent("Not verified");
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("presents a SQLite file failure without an unrelated not-tested network checklist", () => {
  render(<ConnectionTestStatus form={{ ...form, databaseType: "sqlite" }} state={{ status: "error", failure: { stage: "file", message: "Choose a readable SQLite file.", sshConnected: false } }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Unable to open SQLite file");
  expect(screen.getByRole("alert")).toHaveTextContent("Choose a readable SQLite file.");
  expect(screen.queryByText("Not tested")).not.toBeInTheDocument();
  expect(screen.queryByRole("group")).not.toBeInTheDocument();
});
