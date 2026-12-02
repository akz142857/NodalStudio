import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider, useI18n } from "../i18n";
import { ConnectionEnvironmentBadge } from "./ConnectionEnvironmentBadge";

afterEach(() => {
  cleanup();
});

function WithChineseLocale({ children }: { children: React.ReactNode }) {
  const i18n = useI18n("zhCn");
  return <I18nProvider value={i18n}>{children}</I18nProvider>;
}

describe("ConnectionEnvironmentBadge", () => {
  it("renders nothing when neither environment nor readOnlyLock is set", () => {
    const { container } = render(<ConnectionEnvironmentBadge />);
    expect(container.firstChild).toBeNull();
  });

  it("renders a prominent PROD badge for production connections", () => {
    render(<ConnectionEnvironmentBadge environment="production" />);
    const badge = screen.getByText("PROD");
    expect(badge).toHaveAttribute("data-environment", "production");
    expect(badge).toHaveAttribute("title", "Production environment — exercise caution");
  });

  it("renders STAGING and DEV badges for staging and development connections", () => {
    const { rerender } = render(<ConnectionEnvironmentBadge environment="staging" />);
    expect(screen.getByText("STAGING")).toHaveAttribute("data-environment", "staging");

    rerender(<ConnectionEnvironmentBadge environment="development" />);
    expect(screen.getByText("DEV")).toHaveAttribute("data-environment", "development");
  });

  it("renders the read-only lock badge with tooltip", () => {
    render(<ConnectionEnvironmentBadge readOnlyLock />);
    const lockBadge = screen.getByLabelText("Read-only lock enabled — all write operations are blocked");
    expect(lockBadge).toHaveAttribute("data-readonly-lock", "true");
    expect(lockBadge).toHaveTextContent("RO");
    expect(lockBadge.querySelector("svg")).not.toBeNull();
  });

  it("renders both environment and lock badges together and supports compact mode", () => {
    const { container } = render(
      <ConnectionEnvironmentBadge environment="production" readOnlyLock compact />,
    );
    expect(container.firstChild).toHaveAttribute("data-compact", "true");
    expect(screen.getByText("PROD")).toBeVisible();
    expect(screen.getByText("RO")).toBeVisible();
  });

  it("renders localized Simplified Chinese labels under zh-CN", () => {
    render(
      <WithChineseLocale>
        <ConnectionEnvironmentBadge environment="production" readOnlyLock />
      </WithChineseLocale>,
    );
    expect(screen.getByText("PROD")).toHaveAttribute("title", "生产环境 — 请谨慎操作");
    expect(screen.getByText("只读")).toBeVisible();
    expect(screen.getByLabelText("已开启只读保护锁 — 禁止一切写入操作")).toBeVisible();
  });
});
