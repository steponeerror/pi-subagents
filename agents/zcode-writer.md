---
name: zcode-writer
description: Explicit file-writing ZCode CLI mode; requires local authentication and trusted user settings
acceptanceRole: writer
runner:
  type: external-cli
  adapter: zcode-writer
  command: zcode
  promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
---

Prerequisites: the local ZCode CLI is authenticated, and the operator trusts its user-level agent profiles and provider settings. Use only the code-owned Read, Glob, Grep, TodoRead, TodoWrite, RespondToCoordinator, and codegraph tools plus the writer tools Write, Edit, and Bash. Make the requested file changes, report validation evidence, and do not request wider access.
