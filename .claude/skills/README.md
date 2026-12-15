<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Claude Code skill stubs

The skills of this repository live in `.agents/skills/<name>/`, the location of the [Agent Skills](https://agentskills.io) standard that most coding agents read.

Claude Code reads skills only from `.claude/skills/` so far ([anthropics/claude-code#31005](https://github.com/anthropics/claude-code/issues/31005), [anthropics/claude-code#16345](https://github.com/anthropics/claude-code/issues/16345)). Each directory here therefore holds a stub: the frontmatter of the real skill, so Claude Code knows when to load it, and one line that points to the real file.

* Change a skill only in `.agents/skills/<name>/`. When its `name` or `description` changes, copy the frontmatter into its stub in the same commit.
* Once Claude Code reads `.agents/skills/`, delete this directory.
