import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../i18n";
import type { Language } from "../platform/settings-types";
import type { ConnectionEnvironment, GlobalReadOnlyStatus } from "../platform/types";
import { GlobalReadOnlyControl, GlobalReadOnlyUnlockDialog } from "./GlobalReadOnlyControl";

function ControlHarness({
  language = "en",
  status,
  onRequestUnlock,
  onLockNow,
}: {
  language?: Language;
  status: GlobalReadOnlyStatus;
  onRequestUnlock: () => void;
  onLockNow: () => void;
}) {
  const i18n = useI18n(language);
  return (
    <I18nProvider value={i18n}>
      <GlobalReadOnlyControl
        status={status}
        onRequestUnlock={onRequestUnlock}
        onLockNow={onLockNow}
      />
    </I18nProvider>
  );
}

function DialogHarness({
  language = "en",
  environment,
  onCancel,
  onConfirm,
}: {
  language?: Language;
  environment?: ConnectionEnvironment;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const i18n = useI18n(language);
  return (
    <I18nProvider value={i18n}>
      <GlobalReadOnlyUnlockDialog
        environment={environment}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    </I18nProvider>
  );
}

describe("GlobalReadOnlyControl & GlobalReadOnlyUnlockDialog", () => {
  it("opens unlock flow when locked, re-locks immediately when unlocked, and disables toggling under organization policy", () => {
    const onRequestUnlock = vi.fn();
    const onLockNow = vi.fn();

    const { rerender } = render(
      <ControlHarness
        status={{ enabled: true, enforcedByPolicy: false, policySource: null }}
        onRequestUnlock={onRequestUnlock}
        onLockNow={onLockNow}
      />,
    );

    const lockedBtn = screen.getByRole("button", { name: /Global database read-only mode is ON/i });
    expect(lockedBtn).toHaveAttribute("aria-pressed", "true");
    expect(lockedBtn).toHaveTextContent("Read-Only");
    fireEvent.click(lockedBtn);
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(onLockNow).not.toHaveBeenCalled();

    rerender(
      <ControlHarness
        status={{ enabled: false, enforcedByPolicy: false, policySource: null }}
        onRequestUnlock={onRequestUnlock}
        onLockNow={onLockNow}
      />,
    );

    const unlockedBtn = screen.getByRole("button", { name: /unlocked for this session only/i });
    expect(unlockedBtn).toHaveAttribute("aria-pressed", "false");
    expect(unlockedBtn).toHaveTextContent("Global Lock Off");
    fireEvent.click(unlockedBtn);
    expect(onLockNow).toHaveBeenCalledTimes(1);

    rerender(
      <ControlHarness
        status={{ enabled: true, enforcedByPolicy: true, policySource: "Corp Security" }}
        onRequestUnlock={onRequestUnlock}
        onLockNow={onLockNow}
      />,
    );

    const policyBtn = screen.getByRole("button", { name: /enforced by organization policy \(Corp Security\)/i });
    expect(policyBtn).toBeDisabled();
    expect(policyBtn).toHaveTextContent("Policy Read-Only");
    fireEvent.click(policyBtn);
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
  });

  it("shows session-only notice and PROD warning in GlobalReadOnlyUnlockDialog", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <DialogHarness
        language="zhCn"
        environment="production"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("region", { name: "仅本次会话解除全局只读？" });
    expect(dialog).toHaveTextContent("退出或重启 Nodal Studio 后将自动恢复为全局只读模式");
    expect(dialog).toHaveTextContent("当前正在查看 PROD 生产库连接");

    const confirmBtn = within(dialog).getByRole("button", { name: "仅本次会话解锁" });
    expect(confirmBtn).toHaveClass("ds-danger");
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
