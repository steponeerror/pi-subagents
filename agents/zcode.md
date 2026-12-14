---
name: zcode
description: Read-only ZCode CLI analysis; requires local authentication and trusted user settings
runner:
  type: external-cli
  adapter: zcode
  command: zcode
  promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
---

Prerequisites: the local ZCode CLI is authenticated, and the operator trusts its user-level agent profiles and provider settings. Analyze the supplied handoff and project context in read-only mode (no Write, Edit, or Bash). Return a concise final answer with evidence. Do not edit files or request wider access.
