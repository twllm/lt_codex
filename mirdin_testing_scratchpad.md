# Testing Scratchpad: Network Resilience for Agent Loop

## User Request
**From user:** Write tests for the network resilience of the agent loop of the OpenAI Codex CLI; more specifically, network resilience re the connection to the OpenAI API.

**From user:** Note: use vitest: `import { describe, it, expect, vi } from "vitest";`

**From user:** Background: This project is a coding agent CLI (see the codex-cli subdir).

## System Under Test
- **File location:** `codex-cli/src/utils/agent/agent-loop.ts`
- **Class name:** `AgentLoop`

## Project Context
- This is a terminal-based agentic coding assistant built by OpenAI
- The agent loop is responsible for orchestrating interactions with the OpenAI API
- The project is located in the `codex-cli` subdirectory

## Testing Requirements
**From user:** Use vitest for testing framework
**From user:** Focus on network resilience specifically regarding the connection to the OpenAI API

## Restrictions
**From user:** Do NOT refer back to previous git commits on this branch or to info on other branches in this repo.
**From user:** Do NOT look at this repo on github.
