---
name: worktree-dev
description: 并行开发时按改动边界、构建产物和 Git 基线选择是否隔离工作目录，按需创建项目 worktree 并复用依赖。
---

# Worktree 开发

主工作树路径与实际分支通过 `git worktree list` 确认。
Codex App 使用工作树管理工具返回的目录；CLI 手动工作树放 `.codex/worktree/`（已被 gitignore）。旧 `.cursor/worktree/` 保留兼容，不搬动已有目录。

## 步骤

1. 核对当前分支、`git status` 和任务基线。只读审查、顺序交接、可划清文件边界的并行写入可共用现有检出目录。独立测试作者与审查者各用自己的上下文。主代理统一暂存和提交。
2. 若任务需要不同基线，或并行写入同一文件或同名构建产物，选择顺序交接或隔离目录。采用 git worktree 时，先用 `git worktree list` 和 Codex App 的 `list_attachments` 查找可复用目录；新建用 `create_worktree`，通过 `ref` 指定任务基线，记录返回的绝对路径。CLI 可按以下形式创建。

```bash
git worktree add -b codex/<name> .codex/worktree/<name> <任务基线>
cd .codex/worktree/<name>
```

3. 按根目录 AGENTS.md 分别完成原子和集成检查，遵循独立测试、测试盲审、实现审查与真实运行复核。
4. 用户已授权合并时，回到主树非交互合并；未授权时保留改动供审阅：

```bash
git merge codex/<name> --no-ff -m "merge(codex/<name>): <why>"
```

用户已授权清理时，先核对远端主线、合入情况和工作目录归属，确认没有用户改动或占用，再删除已完成的本地开发分支与工作树。未获授权时保留。

## 共用 node_modules

只在主树安装依赖。仓库内嵌工作树通过 Node 向上查找复用根 `node_modules`；外部托管工作树先核实依赖解析，必要时建立指向主树依赖的本地链接。`.npmrc` 的 `node-linker=hoisted` 不是 npm 自动共享依赖的机制。不要在 worktree 再装一份，不要自动删除已有 `node_modules`。

## Windows 避坑

- `git worktree remove` / `git merge` 可能卡在交互确认。合并加超时；只有用户明确要求清理后才处理删除。托管工作树用 `archive_worktree`；手动目录删除前核实绝对路径及未提交内容，不默认使用 `--force`。
- 不要反复等待挂起的交互命令。
- 文件锁导致物理目录删不掉时，`git worktree prune` 后磁盘残留可等重启再清。
- `docs/` 已是仓库内真实目录，纳入版本控制。不要再按旧 symlink 方案重建或提交删除 `docs`。
