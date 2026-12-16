import { describe, expect, it } from "vitest";
import { compareFileNames, compareRelativePaths } from "./file-sort";

describe("file-sort", () => {
  it("sorts numbered migration files in VS Code natural order", () => {
    const files = [
      "V100__admin_identity_and_reset_invariants.sql",
      "V10__scheduler_lock.sql",
      "V2__drop_unused_api_keys_table.sql",
      "V10__create_password_reset_tokens.sql",
      "V1__initial_schema.sql",
      "V25__create_blog.sql",
      "V11__create_notification_tables.sql",
      "V9__create_faq_tables.sql",
    ];
    expect([...files].sort(compareFileNames)).toEqual([
      "V1__initial_schema.sql",
      "V2__drop_unused_api_keys_table.sql",
      "V9__create_faq_tables.sql",
      "V10__create_password_reset_tokens.sql",
      "V10__scheduler_lock.sql",
      "V11__create_notification_tables.sql",
      "V25__create_blog.sql",
      "V100__admin_identity_and_reset_invariants.sql",
    ]);
  });

  it("sorts case-insensitively with dotfiles first and handles CJK numbers", () => {
    expect(["README.md", "package.json", ".env", "App.tsx", "beta.tsx"].sort(compareFileNames)).toEqual([
      ".env",
      "App.tsx",
      "beta.tsx",
      "package.json",
      "README.md",
    ]);
    expect(["第10章.md", "第2章.md", "第1章.md"].sort(compareFileNames)).toEqual([
      "第1章.md",
      "第2章.md",
      "第10章.md",
    ]);
  });

  it("sorts relative paths with folders before files and natural segment order", () => {
    const paths = [
      "migration/V10__lock.sql",
      "migration/V2__drop.sql",
      "migration/V1__init.sql",
      "migration/sub/a.sql",
      "README.md",
    ];
    expect([...paths].sort(compareRelativePaths)).toEqual([
      "migration/sub/a.sql",
      "migration/V1__init.sql",
      "migration/V2__drop.sql",
      "migration/V10__lock.sql",
      "README.md",
    ]);
  });
});
