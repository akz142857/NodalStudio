import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubAccountSummary, GitHubRepoBinding } from "../../platform/github";
import { GitHubIntegrationSettings } from "./GitHubIntegrationSettings";

const githubMocks = vi.hoisted(() => ({
  githubListAccounts: vi.fn<() => Promise<GitHubAccountSummary[]>>(),
  githubDetectGhAccounts: vi.fn<() => Promise<GitHubAccountSummary[]>>(),
  githubSavePatAccount: vi.fn<(host: string, token: string) => Promise<GitHubAccountSummary>>(),
  githubRemoveAccount: vi.fn<(accountId: string) => Promise<void>>(),
  githubOAuthStart: vi.fn(),
  githubOAuthPoll: vi.fn(),
  githubGetRepoBinding: vi.fn<(repoKey: string) => Promise<GitHubRepoBinding | null>>(),
  githubSetRepoBinding: vi.fn<(input: GitHubRepoBinding) => Promise<GitHubRepoBinding>>(),
  notifyGitHubAccountsChanged: vi.fn<() => void>(),
}));

vi.mock("../../platform/github", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/github")>();
  return {
    ...actual,
    githubListAccounts: githubMocks.githubListAccounts,
    githubDetectGhAccounts: githubMocks.githubDetectGhAccounts,
    githubSavePatAccount: githubMocks.githubSavePatAccount,
    githubRemoveAccount: githubMocks.githubRemoveAccount,
    githubOAuthStart: githubMocks.githubOAuthStart,
    githubOAuthPoll: githubMocks.githubOAuthPoll,
    githubGetRepoBinding: githubMocks.githubGetRepoBinding,
    githubSetRepoBinding: githubMocks.githubSetRepoBinding,
    notifyGitHubAccountsChanged: githubMocks.notifyGitHubAccountsChanged,
  };
});

const patAccount: GitHubAccountSummary = {
  id: "acc_pat_1",
  host: "github.com",
  login: "octocat",
  source: "pat",
  scopes: ["repo", "read:org"],
  avatarUrl: null,
  updatedAt: "2026-12-06T00:00:00Z",
};

const ghAccount: GitHubAccountSummary = {
  id: "acc_gh_1",
  host: "ghes.acme.internal",
  login: "corp-dev",
  source: "ghCli",
  scopes: ["repo"],
  avatarUrl: null,
  updatedAt: "2026-12-06T00:00:00Z",
};

describe("GitHubIntegrationSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    githubMocks.githubListAccounts.mockResolvedValue([]);
    githubMocks.githubDetectGhAccounts.mockResolvedValue([]);
    githubMocks.githubRemoveAccount.mockResolvedValue(undefined);
    githubMocks.githubGetRepoBinding.mockResolvedValue(null);
    githubMocks.githubSetRepoBinding.mockImplementation((input) => Promise.resolve(input));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders connected accounts and disconnects an account", async () => {
    githubMocks.githubListAccounts
      .mockResolvedValueOnce([patAccount, ghAccount])
      .mockResolvedValueOnce([ghAccount]);

    render(<GitHubIntegrationSettings offlineMode={false} />);

    expect(await screen.findByText("@octocat")).toBeInTheDocument();
    expect(screen.getByText("@corp-dev")).toBeInTheDocument();
    expect(screen.getByText("PAT (Keychain)")).toBeInTheDocument();
    expect(screen.getByText("gh CLI")).toBeInTheDocument();
    expect(screen.getByText("Scopes: repo, read:org")).toBeInTheDocument();

    const disconnectButtons = screen.getAllByRole("button", { name: "Disconnect" });
    fireEvent.click(disconnectButtons[0]);

    await waitFor(() => {
      expect(githubMocks.githubRemoveAccount).toHaveBeenCalledWith("acc_pat_1");
    });
    expect(githubMocks.notifyGitHubAccountsChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByText("@octocat")).not.toBeInTheDocument();
    });
  });

  it("verifies and saves a PAT and clears the token field", async () => {
    githubMocks.githubListAccounts
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([patAccount]);
    githubMocks.githubSavePatAccount.mockResolvedValueOnce(patAccount);

    render(<GitHubIntegrationSettings offlineMode={false} />);
    await screen.findByText("No GitHub accounts connected yet.");

    const tokenInput = screen.getByLabelText("Fine-grained or Classic PAT");
    fireEvent.change(tokenInput, { target: { value: "github_pat_secret_123" } });

    const saveButton = screen.getByRole("button", { name: "Verify & Save Token" });
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);

    expect(await screen.findByText("Connected as @octocat on github.com.")).toBeInTheDocument();
    expect(githubMocks.githubSavePatAccount).toHaveBeenCalledWith(
      "github.com",
      "github_pat_secret_123",
    );
    expect(githubMocks.notifyGitHubAccountsChanged).toHaveBeenCalledTimes(1);
    expect((tokenInput as HTMLInputElement).value).toBe("");
    expect(screen.getByText("@octocat")).toBeInTheDocument();
  });

  it("displays an explicit SAML SSO authorize link on 403 sso_required error", async () => {
    const onOpenUrl = vi.fn();
    githubMocks.githubSavePatAccount.mockRejectedValueOnce(
      new Error(
        "sso_required::https://github.com/orgs/acme/sso?authorization_request=xyz|Organization requires SAML SSO authorization.",
      ),
    );

    render(<GitHubIntegrationSettings offlineMode={false} onOpenUrl={onOpenUrl} />);
    await screen.findByText("No GitHub accounts connected yet.");

    fireEvent.change(screen.getByLabelText("Fine-grained or Classic PAT"), {
      target: { value: "ghp_needs_sso" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify & Save Token" }));

    expect(
      await screen.findByText("Organization requires SAML SSO authorization."),
    ).toBeInTheDocument();
    const ssoLink = screen.getByRole("link", { name: "Authorize SAML SSO" });
    expect(ssoLink).toHaveAttribute(
      "href",
      "https://github.com/orgs/acme/sso?authorization_request=xyz",
    );
    fireEvent.click(ssoLink);
    expect(onOpenUrl).toHaveBeenCalledWith(
      "https://github.com/orgs/acme/sso?authorization_request=xyz",
    );
  });

  it("shows MAS sandbox notice and disables gh CLI detection when githubGhCliAvailable is false", async () => {
    render(
      <GitHubIntegrationSettings
        offlineMode={false}
        runtime={{
          kind: "desktop",
          distribution: "macAppStore",
          label: "Desktop",
          version: "1.0.0",
          githubGhCliAvailable: false,
        }}
      />,
    );

    expect(
      await screen.findByText(/gh CLI detection is unavailable in the Mac App Store sandbox/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Detect gh CLI Login" })).toBeDisabled();
  });

  it("shows offline notice and disables network actions in offline mode", async () => {
    render(<GitHubIntegrationSettings offlineMode={true} />);

    expect(
      await screen.findByText(/Offline mode is enabled\. Disable offline mode in Privacy settings/),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Fine-grained or Classic PAT"), {
      target: { value: "ghp_offline_token" },
    });

    expect(screen.getByRole("button", { name: "Detect gh CLI Login" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Verify & Save Token" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Start Browser Sign-In" })).toBeDisabled();
  });

  it("runs OAuth device flow start and polls until authorized", async () => {
    vi.useFakeTimers();

    const oauthAccount: GitHubAccountSummary = {
      id: "acc_oauth_1",
      host: "github.com",
      login: "oauth-user",
      source: "oauth",
      scopes: ["repo"],
      avatarUrl: null,
      updatedAt: "2026-12-06T00:00:00Z",
    };

    githubMocks.githubListAccounts
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([oauthAccount]);
    githubMocks.githubOAuthStart.mockResolvedValueOnce({
      deviceCode: "dev_code_1",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    });
    githubMocks.githubOAuthPoll
      .mockResolvedValueOnce({ status: "pending", account: null, interval: 5 })
      .mockResolvedValueOnce({ status: "authorized", account: oauthAccount, interval: null });

    render(<GitHubIntegrationSettings offlineMode={false} />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: "Start Browser Sign-In" }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("WDJB-MJHT")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Verification Page" })).toHaveAttribute(
      "href",
      "https://github.com/login/device",
    );
    expect(screen.getByText("Waiting for GitHub authorization…")).toBeInTheDocument();

    // First poll -> pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(githubMocks.githubOAuthPoll).toHaveBeenCalledTimes(1);
    expect(screen.getByText("WDJB-MJHT")).toBeInTheDocument();

    // Second poll -> authorized
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(githubMocks.githubOAuthPoll).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Authorized as @oauth-user.")).toBeInTheDocument();
    expect(screen.getByText("@oauth-user")).toBeInTheDocument();
    expect(githubMocks.notifyGitHubAccountsChanged).toHaveBeenCalledTimes(1);
  });

  it("allows binding a connected account to the active repository", async () => {
    githubMocks.githubListAccounts.mockResolvedValue([patAccount, ghAccount]);
    githubMocks.githubGetRepoBinding.mockResolvedValue({
      repoKey: "repo_1",
      host: "github.com",
      owner: "acme",
      repo: "nodal",
      remoteName: "origin",
      accountId: null,
      branchPattern: null,
      lastFilter: null,
      updatedAt: "2026-12-06T00:00:00Z",
    });

    render(
      <GitHubIntegrationSettings
        offlineMode={false}
        activeRepoKey="repo_1"
        activeRepoName="acme/nodal"
      />,
    );

    const select = await screen.findByLabelText("acme/nodal");
    fireEvent.change(select, { target: { value: "acc_pat_1" } });

    await waitFor(() => {
      expect(githubMocks.githubSetRepoBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          repoKey: "repo_1",
          accountId: "acc_pat_1",
        }),
      );
    });
  });

  it("uses the OAuth section host input, switches copy button text to Copied, and localizes expired/denied errors", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    githubMocks.githubOAuthStart.mockResolvedValueOnce({
      deviceCode: "dev_code_ghes",
      userCode: "GHES-1234",
      verificationUri: "https://ghes.acme.internal/login/device",
      expiresIn: 900,
      interval: 5,
    });
    githubMocks.githubOAuthPoll.mockResolvedValueOnce({
      status: "expired",
      account: null,
      interval: null,
    });

    render(<GitHubIntegrationSettings offlineMode={false} />);
    await act(async () => {
      await Promise.resolve();
    });

    const hostInputs = screen.getAllByLabelText("GitHub Host");
    expect(hostInputs).toHaveLength(2);
    fireEvent.change(hostInputs[1], { target: { value: "ghes.acme.internal" } });
    fireEvent.click(screen.getByRole("button", { name: "Start Browser Sign-In" }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(githubMocks.githubOAuthStart).toHaveBeenCalledWith("ghes.acme.internal", null);

    fireEvent.click(screen.getByRole("button", { name: "Copy Code" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("GHES-1234");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText("GitHub device authorization expired. Start sign-in again.")).toBeInTheDocument();
  });

  it("reloads repo binding and clears stale bound accountId on remove and accounts-changed event", async () => {
    const { GITHUB_ACCOUNTS_CHANGED_EVENT } = await import("../../platform/github");
    githubMocks.githubListAccounts
      .mockResolvedValueOnce([patAccount, ghAccount])
      .mockResolvedValueOnce([ghAccount])
      .mockResolvedValueOnce([ghAccount]);
    githubMocks.githubGetRepoBinding
      .mockResolvedValueOnce({
        repoKey: "repo_1",
        host: "github.com",
        owner: "acme",
        repo: "nodal",
        remoteName: "origin",
        accountId: "acc_pat_1",
        branchPattern: null,
        lastFilter: null,
        updatedAt: "2026-12-06T00:00:00Z",
      })
      .mockResolvedValueOnce({
        repoKey: "repo_1",
        host: "github.com",
        owner: "acme",
        repo: "nodal",
        remoteName: "origin",
        accountId: null,
        branchPattern: null,
        lastFilter: null,
        updatedAt: "2026-12-06T00:01:00Z",
      })
      .mockResolvedValueOnce({
        repoKey: "repo_1",
        host: "github.com",
        owner: "acme",
        repo: "nodal",
        remoteName: "origin",
        accountId: "acc_gh_1",
        branchPattern: null,
        lastFilter: null,
        updatedAt: "2026-12-06T00:02:00Z",
      });

    render(
      <GitHubIntegrationSettings
        offlineMode={false}
        activeRepoKey="repo_1"
        activeRepoName="acme/nodal"
      />,
    );

    const select = await screen.findByLabelText<HTMLSelectElement>("acme/nodal");
    await waitFor(() => {
      expect(select.value).toBe("acc_pat_1");
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    await waitFor(() => {
      expect(select.value).toBe("");
    });
    expect(githubMocks.githubGetRepoBinding).toHaveBeenCalledTimes(2);

    act(() => {
      window.dispatchEvent(new Event(GITHUB_ACCOUNTS_CHANGED_EVENT));
    });
    await waitFor(() => {
      expect(select.value).toBe("acc_gh_1");
    });
    expect(githubMocks.githubGetRepoBinding).toHaveBeenCalledTimes(3);
  });
});
