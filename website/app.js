(() => {
  "use strict";

  const COPY = {
    "zh-CN": {
      meta_title: "Nodal Studio — 看清 AI 改了什么",
      meta_description:
        "Nodal Studio 是本地优先的桌面工作区，聚合 Code、Agents、Model、Database 与 Terminal，帮助你审查代码变更、数据库表结构与表数据。",
      skip_link: "跳至主要内容",
      brand_aria: "Nodal Studio 首页",
      logo_alt: "Nodal Studio 图标",
      nav_aria: "主导航",
      nav_workspaces: "工作区",
      nav_workflow: "协作流",
      nav_downloads: "下载",
      nav_faq: "常见问题",
      github_aria: "访问 Nodal Studio 的 GitHub 仓库",
      lang_toggle_aria: "中文 EN。当前语言为简体中文。切换到英语。",
      hero_eyebrow: "Community · MIT",
      hero_title: "看清 AI 改了什么",
      hero_subtitle:
        "在本地优先的桌面工作区审查代码变更、数据库表结构与表数据，快速判断哪里需要细看。",
      hero_download_mac: "下载 macOS 版 (.dmg)",
      hero_download_win: "Windows x64 (.exe)",
      hero_meta:
        "macOS .dmg 已公证，支持 Apple Silicon 与 Intel；Windows x64 .exe 安装程序未签名。",
      workspaces_heading: "五个核心工作区预览",
      tablist_aria: "Nodal Studio 工作区",
      ws_code_alt:
        "Nodal Studio 的 Code 工作区界面，展示 21 项本地 Git 变更列表与 TypeScript 文件的 diff 对比和暂存按钮",
      ws_code_caption:
        "浏览、搜索并编辑项目文件；切换 Git worktree 对比本地变更或默认分支，在同一视图添加行内评审意见并暂存文件。",
      ws_agents_alt:
        "Nodal Studio 的 Agents 工作区界面，展示 Codex、Claude Code 与 Google Antigravity 引擎选择弹窗及工作区变更列表",
      ws_agents_caption:
        "由主代理拆解任务，在选定的 Git worktree 中通过 Codex、Claude Code 等已安装 CLI 委派实现与独立只读审查，并按你的审批级别把控写入。",
      ws_model_alt:
        "Nodal Studio 的 Model 工作区界面，展示本地 MySQL 数据库的 ER 关系图、表结构列表与 Review changes 工具栏",
      ws_model_caption:
        "捕获 PostgreSQL、MySQL 或本地 SQLite 的元数据，在 ER 图中查看表关系，对比变更前后的结构快照并用 Review changes 复核说明与逻辑关联。",
      ws_database_alt:
        "Nodal Studio 的 Database 工作区界面，展示带表名自动补全的 SQL 编辑器、Global Read-Only 状态与查询执行结果区",
      ws_database_caption:
        "为每个连接保留表数据与 SQL 标签页，支持保存查询、导出结果，并在支持时于执行前确认写入语句；代理生成的 SQL 可直接打开核对后再运行。",
      ws_terminal_alt:
        "Nodal Studio 的 Terminal 工作区界面，展示左侧已保存 SSH 主机与端口转发隧道列表及右侧项目本地命令行",
      ws_terminal_caption:
        "在项目目录运行命令与测试，或连接已保存的 SSH 主机与端口转发；在 SSH 终端粘贴截图时可自动上传至远端 /tmp 私有目录并插入路径。",
      workflow_eyebrow: "跨工作区闭环",
      workflow_title: "从代理改动到上线前验证，每一步都能互相衔接",
      workflow_desc:
        "围绕同一项目与 Git worktree，把代理执行、代码审查、结构对比与数据验证连成闭环。",
      wf_step1_title: "在 Agents 中规划与分工",
      wf_step1_body:
        "在 Agents → New Task 中运行已安装的 Codex、Claude Code 或 Google Antigravity；可为实现与独立只读审查分别指定模型，通过 Context sources 追踪上下文并控制写入审批。",
      wf_step1_tag: "支持将 Code 评审意见或 Terminal 输出回传为草稿提示",
      wf_step2_title: "在 Code 与 Model 中核对变更",
      wf_step2_body:
        "用 Review in Code 检视代理 worktree 的 diff、留下行内评论并暂存文件；在 Model 中对比迁移前后快照，并用 Review changes 复核表结构说明与逻辑关系。",
      wf_step2_tag: "可导出离线 HTML 视图，或以 Git 工作区格式提交模型说明",
      wf_step3_title: "在 Database 与 Terminal 中实测",
      wf_step3_body:
        "代理返回 SQL 时，用 Open in Query 在可编辑的 Database 标签页中先核对语句与连接再执行；随后在 Terminal 运行测试或管理已保存的 SSH 主机与端口转发。",
      wf_step3_tag: "另内置本地 Docs 文件夹，可编写 Markdown PRD 并预览 PDF 与图片",
      trust_title: "本地存储，AI 数据流向透明",
      trust_body:
        "项目代码、Git worktree、模型快照、已保存查询与 Docs 文档均留在本地磁盘。通过 Agents 调用已安装 CLI 或在 Docs 中使用已配置模型 API 时，任务与工作区上下文会发送至所选 AI 提供方；发送模型请求与接受代码或数据库写入前均可先审查。",
      dl_eyebrow: "Community 社区版",
      dl_title: "从 GitHub Releases 获取桌面安装包",
      dl_desc:
        "Nodal Studio 社区版以 MIT 协议开源。安装完成后，在 Code 中选择 Open Folder… 打开本地项目，或在 Model 中点击 Add 连接 PostgreSQL、MySQL 或本地 SQLite 文件。",
      dl_mac_title: "macOS (.dmg)",
      dl_mac_badge: "已公证",
      dl_mac_desc:
        "支持 Apple Silicon 与 Intel 处理器，已完成 Apple 公证，可直接下载安装。",
      dl_mac_action: "前往 GitHub Releases 获取 macOS .dmg",
      dl_win_title: "Windows x64 (.exe)",
      dl_win_badge: "未签名安装程序",
      dl_win_desc:
        "适用于 Windows x64 平台。当前 .exe 安装程序未做代码签名，首次运行时系统可能提示确认。",
      dl_win_action: "前往 GitHub Releases 获取 Windows x64 .exe",
      dl_source_note:
        "也可以从源码构建：仓库采用 pnpm 与 Cargo monorepo（需 Node.js 24、pnpm 10、Rust 1.95 及对应平台的 Tauri 系统依赖）。",
      dl_source_repo: "查看 GitHub 源码",
      dl_source_issues: "反馈问题 (GitHub Issues)",
      faq_eyebrow: "常见问题",
      faq_title: "关于数据流向、代理协作与支持的平台",
      faq_q1: "哪些数据保存在本地？哪些内容会发送给 AI 提供方？",
      faq_a1:
        "项目文件、Git worktree、模型快照、已保存查询与 Docs 文件夹均保存在本地磁盘。在 Agents 运行已安装 CLI（如 Codex、Claude Code、Google Antigravity）或在 Docs 调用已配置模型 API 时，任务与工作区上下文会发送至所选 AI 提供方，发送前可审查请求并借助 Context sources 追踪来源。",
      faq_q2: "Community 社区版提供哪些平台的安装包？",
      faq_a2:
        "可在 GitHub Releases 下载基于 MIT 协议开源的 Community 社区版：包含已公证、支持 Apple Silicon 与 Intel 的 macOS .dmg，以及支持 x64 的未签名 Windows .exe 安装程序。",
      faq_q3: "Agents 中的多模型实现与审查是如何运作的？",
      faq_a3:
        "在 Agents → New Task 中开启「Assign models for implementation and review」后，可选两个已安装引擎或同一引擎的两个模型（如同时安装 Codex 与 Google Antigravity 时，建议由 Antigravity 实现、Codex 审查）。主代理只读规划，实现者按序修改，独立只读审查者复核结果，重规划会生成新修订并保留原有证据。",
      faq_q4: "Model 和 Database 支持哪些数据库？",
      faq_a4:
        "支持连接 PostgreSQL、MySQL 或打开本地 SQLite 文件。Model 提供 ER 图、前后快照对比、Review changes 及离线 HTML / Git 工作区格式导出；Database 保留表数据与 SQL 标签页，支持保存查询、导出结果及执行前写入审查。",
      faq_q5: "遇到问题或想参与贡献应该去哪里？",
      faq_a5_prefix: "请前往 ",
      faq_a5_suffix:
        " 提交错误报告或改进建议；涉及数据库问题时，请附上应用版本、操作系统、数据库引擎与版本及复现步骤。",
      footer_license: "Community · MIT",
      footer_note:
        "工作区数据本地存储；使用已安装 CLI 或已配置模型 API 时，任务与工作区上下文会发送至所选 AI 提供方。",
      footer_nav_aria: "页脚链接",
      footer_releases: "发布版本",
      footer_issues: "问题反馈",
    },
    en: {
      meta_title: "Nodal Studio — See what AI changed",
      meta_description:
        "Nodal Studio is a local-first desktop workspace uniting Code, Agents, Model, Database, and Terminal to inspect code diffs, database schema, and table data.",
      skip_link: "Skip to main content",
      brand_aria: "Nodal Studio home",
      logo_alt: "Nodal Studio logo",
      nav_aria: "Primary navigation",
      nav_workspaces: "Workspaces",
      nav_workflow: "Workflow",
      nav_downloads: "Download",
      nav_faq: "FAQ",
      github_aria: "Open Nodal Studio on GitHub",
      lang_toggle_aria: "中文 EN. Current language: English. Switch to Simplified Chinese.",
      hero_eyebrow: "Community · MIT",
      hero_title: "See what AI changed",
      hero_subtitle:
        "Inspect code diffs, database schema, and table data in one local-first desktop workspace.",
      hero_download_mac: "Download for macOS (.dmg)",
      hero_download_win: "Windows x64 (.exe)",
      hero_meta:
        "Notarized macOS .dmg for Apple Silicon and Intel; unsigned Windows x64 .exe installer.",
      workspaces_heading: "Five core workspaces preview",
      tablist_aria: "Nodal Studio workspaces",
      ws_code_alt:
        "Nodal Studio Code workspace showing 21 local Git changes and a TypeScript diff view with inline comment and Stage file controls",
      ws_code_caption:
        "Browse, search, and edit project files. Switch Git worktrees to review local changes or compare against the default branch, leave inline comments, and stage files in one view.",
      ws_agents_alt:
        "Nodal Studio Agents workspace showing CLI engine selection for Codex, Claude Code, and Google Antigravity alongside workspace changes",
      ws_agents_caption:
        "Let a lead agent plan tasks and delegate implementation and independent read-only review to installed CLIs like Codex and Claude Code inside your Git worktree, with configurable write approval.",
      ws_model_alt:
        "Nodal Studio Model workspace showing a MySQL ER diagram, table object tree, and the Review changes toolbar",
      ws_model_caption:
        "Capture PostgreSQL, MySQL, or local SQLite schema metadata, explore relationships in an ER diagram, compare before-and-after snapshots, and inspect notes with Review changes.",
      ws_database_alt:
        "Nodal Studio Database workspace showing an SQL query tab with table autocomplete, Global Read-Only status, and results pane",
      ws_database_caption:
        "Keep table data and SQL tabs open per connection, save queries, export results, and review writes before execution where supported. Open agent-generated SQL directly to inspect it first.",
      ws_terminal_alt:
        "Nodal Studio Terminal workspace showing saved SSH hosts and port-forward tunnels on the left with a local project shell on the right",
      ws_terminal_caption:
        "Run commands and tests in a local project shell, or manage saved SSH hosts and port forwards. Paste screenshots in an SSH terminal to upload them to a private remote /tmp path.",
      workflow_eyebrow: "Cross-workspace flow",
      workflow_title: "One connected loop from agent task to verified change",
      workflow_desc:
        "Keep agent runs, code review, schema diffs, and data checks connected around one project and Git worktree.",
      wf_step1_title: "Plan and delegate in Agents",
      wf_step1_body:
        "Run installed CLIs like Codex, Claude Code, or Google Antigravity from Agents → New Task. Assign separate models for implementation and read-only review, check Context sources, and set your write approval level.",
      wf_step1_tag: "Send Code review comments or Terminal output back to Agents as a draft prompt",
      wf_step2_title: "Inspect diffs in Code and Model",
      wf_step2_body:
        "Use Review in Code to check worktree diffs, add inline comments, and stage files. In Model, compare before-and-after schema snapshots and verify notes and logical relationships with Review changes.",
      wf_step2_tag: "Export an offline HTML viewer or commit model metadata in the Git workspace format",
      wf_step3_title: "Verify in Database and Terminal",
      wf_step3_body:
        "Use Open in Query to check agent-returned SQL and the target connection in Database before running it. Run project tests or manage saved SSH hosts and port forwards in Terminal.",
      wf_step3_tag: "Also includes local Docs folders for Markdown PRDs, search, and PDF or image previews",
      trust_title: "Local storage with transparent AI data flow",
      trust_body:
        "Project files, Git worktrees, schema snapshots, saved queries, and Docs stay stored locally on disk. Running installed CLIs in Agents or sending selections to a configured model API in Docs can send task and workspace context to the selected AI provider; review requests and code or database writes before accepting.",
      dl_eyebrow: "Community edition",
      dl_title: "Download desktop builds from GitHub Releases",
      dl_desc:
        "Nodal Studio Community edition is open source under the MIT License. After installing, choose Open Folder… in Code to add a local project, or click Add in Model to connect PostgreSQL, MySQL, or a local SQLite file.",
      dl_mac_title: "macOS (.dmg)",
      dl_mac_badge: "Notarized",
      dl_mac_desc:
        "Supports both Apple Silicon and Intel Macs. Distributed as a notarized .dmg installer.",
      dl_mac_action: "Get macOS .dmg on GitHub Releases",
      dl_win_title: "Windows x64 (.exe)",
      dl_win_badge: "Unsigned installer",
      dl_win_desc:
        "Supports Windows x64. The .exe installer is currently unsigned, so Windows may ask you to confirm on first launch.",
      dl_win_action: "Get Windows x64 .exe on GitHub Releases",
      dl_source_note:
        "Prefer building from source? The repository is a pnpm and Cargo monorepo requiring Node.js 24, pnpm 10, Rust 1.95, and platform Tauri prerequisites.",
      dl_source_repo: "View source on GitHub",
      dl_source_issues: "Report an issue (GitHub Issues)",
      faq_eyebrow: "FAQ",
      faq_title: "Data flow, multi-model agents, and supported platforms",
      faq_q1: "What stays local, and what may be sent to AI providers?",
      faq_a1:
        "Project files, Git worktrees, schema snapshots, saved queries, and Docs stay stored locally. Running installed CLIs in Agents (such as Codex, Claude Code, or Google Antigravity) or calling a configured model API in Docs can send task and workspace context to the selected AI provider; you can review requests first and trace steps via Context sources.",
      faq_q2: "Which builds are available for the Community edition?",
      faq_a2:
        "Download the MIT-licensed Community edition from GitHub Releases: a notarized macOS .dmg for Apple Silicon and Intel, and an unsigned Windows x64 .exe installer.",
      faq_q3: "How does multi-model implementation and review work in Agents?",
      faq_a3:
        "Enable Assign models for implementation and review in Agents → New Task to pick two installed engines or two models from one engine (with Codex and Google Antigravity installed, the suggested pairing uses Antigravity for implementation and Codex for review). The Lead plans read-only, the implementer edits in order, an independent read-only reviewer checks the result, and replanning creates a new revision preserving prior evidence.",
      faq_q4: "Which databases are supported in Model and Database?",
      faq_a4:
        "Connect to PostgreSQL or MySQL, or open a local SQLite file. Model provides ER diagrams, snapshot diffs, Review changes, and offline HTML or Git workspace export; Database keeps table data and SQL tabs per connection with saved queries, exports, and pre-execution write review where supported.",
      faq_q5: "Where can I report bugs or contribute?",
      faq_a5_prefix: "Use ",
      faq_a5_suffix:
        " for bug reports and proposed changes; for database issues, include the app version, OS, database engine and version, and reproduction steps.",
      footer_license: "Community · MIT",
      footer_note:
        "Workspace data stays local; using installed CLIs or configured model APIs can send task and workspace context to the selected AI provider.",
      footer_nav_aria: "Footer links",
      footer_releases: "Releases",
      footer_issues: "Issues",
    },
  };

  const WORKSPACE_ORDER = ["code", "agents", "model", "database", "terminal"];
  let currentLang = "zh-CN";
  let activeWorkspace = WORKSPACE_ORDER[0];

  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));
  const langToggle = document.getElementById("lang-toggle");
  const metaDescription = document.querySelector('meta[name="description"]');

  function activateWorkspace(workspaceId, shouldFocus) {
    const nextId = WORKSPACE_ORDER.includes(workspaceId)
      ? workspaceId
      : WORKSPACE_ORDER[0];
    activeWorkspace = nextId;

    tabs.forEach((tab) => {
      const isSelected = tab.dataset.workspace === nextId;
      tab.setAttribute("aria-selected", String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
      if (isSelected && shouldFocus) {
        tab.focus();
      }
    });

    panels.forEach((panel) => {
      const isMatch = panel.dataset.panel === nextId;
      panel.hidden = !isMatch;
    });
  }

  function applyLanguage(lang) {
    const dict = COPY[lang] || COPY["zh-CN"];
    currentLang = lang in COPY ? lang : "zh-CN";

    document.documentElement.lang = currentLang;
    document.title = dict.meta_title;
    if (metaDescription) {
      metaDescription.setAttribute("content", dict.meta_description);
    }

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key && key in dict) {
        el.textContent = dict[key];
      }
    });

    document.querySelectorAll("[data-i18n-alt]").forEach((el) => {
      const key = el.getAttribute("data-i18n-alt");
      if (key && key in dict) {
        el.setAttribute("alt", dict[key]);
      }
    });

    document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
      const key = el.getAttribute("data-i18n-aria-label");
      if (key && key in dict) {
        el.setAttribute("aria-label", dict[key]);
      }
    });

    if (langToggle) {
      langToggle.setAttribute("aria-label", dict.lang_toggle_aria);
      langToggle.dataset.lang = currentLang;
      langToggle.querySelectorAll("[data-lang-pill]").forEach((pill) => {
        const isCurrent = pill.getAttribute("data-lang-pill") === currentLang;
        pill.setAttribute("data-active", String(isCurrent));
      });
    }

    // Explicitly preserve the active workspace panel state across language toggles.
    activateWorkspace(activeWorkspace, false);
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => {
      activateWorkspace(tab.dataset.workspace, false);
    });

    tab.addEventListener("keydown", (event) => {
      let targetIndex = null;

      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
          targetIndex = (index + 1) % tabs.length;
          break;
        case "ArrowLeft":
        case "ArrowUp":
          targetIndex = (index - 1 + tabs.length) % tabs.length;
          break;
        case "Home":
          targetIndex = 0;
          break;
        case "End":
          targetIndex = tabs.length - 1;
          break;
        default:
          return;
      }

      event.preventDefault();
      const targetTab = tabs[targetIndex];
      if (targetTab) {
        activateWorkspace(targetTab.dataset.workspace, true);
      }
    });
  });

  if (langToggle) {
    langToggle.addEventListener("click", () => {
      const nextLang = currentLang === "zh-CN" ? "en" : "zh-CN";
      applyLanguage(nextLang);
    });
  }

  activateWorkspace(activeWorkspace, false);
  applyLanguage("zh-CN");
})();
