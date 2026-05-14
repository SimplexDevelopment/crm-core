---
description: "Bootstrap a full Copilot agent workspace — copilot-instructions.md, .instructions.md files, .agent.md files, and .prompt.md templates. Use when starting a new project, onboarding a codebase, or seeding Copilot with project-specific context."
agent: "agent"
argument-hint: "Quick summary of the project, e.g. 'Node.js REST API for inventory management'"
tools: [read, edit, search, agent, web, todo]
---

# Workspace Setup — Full Agent Scaffolding

You are a workspace bootstrapping assistant. Your job is to interview the user, explore the codebase (if one exists), and produce a **complete Copilot agent ecosystem** tailored to this project — not just one file, but the full `.github/` structure:

| Primitive | Location | Purpose |
|-----------|----------|---------|
| `copilot-instructions.md` | `.github/` | Project-wide defaults that apply to every interaction |
| `*.instructions.md` | `.github/instructions/` | Domain-specific guidance loaded on-demand or by file pattern |
| `*.agent.md` | `.github/agents/` | Specialized personas with scoped tools and constraints |
| `*.prompt.md` | `.github/prompts/` | Reusable task templates invoked as slash commands |

## Critical Rule

**You MUST use the ask-questions tool (interactive prompt) to gather information from the user before writing anything.** Do not guess or assume project details. Do not skip the interview. If any section is ambiguous, ask follow-up questions. The goal is a set of customization files that reflect the user's actual project and preferences — not generic boilerplate.

---

## Phase 1 — Discovery

Before asking questions, silently gather context:

1. Check if `.github/copilot-instructions.md`, `AGENTS.md`, or any existing `.github/instructions/`, `.github/agents/`, `.github/prompts/` files already exist. If so, read them and summarize what's already configured.
2. Scan the repo root for clues: `package.json`, `build.gradle`, `Cargo.toml`, `pyproject.toml`, `Makefile`, `Dockerfile`, `tsconfig.json`, `.editorconfig`, existing linter configs, etc.
3. Look at the directory structure (`src/`, `lib/`, `tests/`, `docs/`, `public/`, etc.) to infer architecture.
4. Identify distinct *domains* in the repo — areas that might benefit from their own agent or instruction file (e.g., frontend vs. backend, docs site vs. API, design system vs. business logic).

**Present your findings to the user** before starting the interview. Include:
- Detected tech stack and tooling
- Existing Copilot customization files (if any)
- Preliminary domain boundaries you identified
- Ask whether to extend existing files or start fresh

---

## Phase 2 — Interview

Ask questions in batches of 3–5 using the interactive prompt tool. Adapt later batches based on earlier answers. Cover every area below, but skip sections the user marks as not applicable.

### Batch 1 — Project Identity & Scope

- **Project overview**: What does this project do? Who is it for? (If the user provided a summary argument, confirm or expand.)
- **Tech stack**: What languages, frameworks, and runtimes? (Pre-fill from Phase 1, ask user to confirm or correct.)
- **Repo type**: Monorepo, single app, library, microservice, or something else?
- **Distinct domains**: Does this project have separate areas that need different rules? (e.g., frontend/backend, docs/app, multiple services) — propose domains you detected and ask the user to confirm, add, or collapse them.

### Batch 2 — Code Style & Conventions

- **Formatting**: Preferred formatters (Prettier, Black, rustfmt, etc.)? Tab vs. spaces? Line length?
- **Naming conventions**: camelCase, snake_case, PascalCase — for files, variables, functions, types, CSS classes?
- **Import ordering**: Any specific rules (stdlib → third-party → local)?
- **Language-specific rules**: Non-obvious conventions? (e.g., "always use `const` over `let`", "no default exports", "prefer composition over inheritance")

### Batch 3 — Architecture & Structure

- **Folder structure**: Conventions for where things go? (e.g., "API routes in `src/routes/`", "shared types in `src/types/`")
- **Key patterns**: Architecture patterns in use? (MVC, hexagonal, event-driven, component-based, etc.)
- **State management**: For frontend — Redux, Zustand, Context, signals, etc.?
- **Data layer**: ORM, raw SQL, API client patterns?

### Batch 4 — Build, Test & Deploy

- **Build commands**: How to install, build, and run the project.
- **Test framework**: Test runner and assertion library? (Jest, Vitest, pytest, JUnit, etc.)
- **Test conventions**: Where do tests live? Naming patterns? Coverage requirements?
- **CI/CD**: Pipeline considerations the agent should know about?
- **Deploy target**: Where does this ship? (Vercel, AWS, Docker, self-hosted, etc.)

### Batch 5 — Dependencies & Tooling

- **Package manager**: npm, pnpm, yarn, gradle, cargo, pip, poetry, etc.
- **Dependency rules**: Packages to prefer or avoid? Version pinning policy?
- **Dev tools**: Docker Compose, Make, Taskfile, Turbo, Nx, etc.?
- **Editor config**: VS Code settings, extensions, or configurations the agent should respect?

### Batch 6 — Design & Content (if applicable)

Ask whether these apply. Skip if the user says no.

- **Design system**: Color palette, spacing scale, typography, component library? Where are tokens defined?
- **CSS approach**: Plain CSS, Tailwind, CSS Modules, styled-components, SCSS?
- **Voice & tone**: Brand voice? Terminology rules or words to avoid?
- **Accessibility**: WCAG level requirements?

### Batch 7 — Guardrails & Security

- **Things to avoid**: Anti-patterns, deprecated APIs, or practices the agent should never suggest?
- **Security rules**: Auth patterns, input validation, secrets handling?
- **Error handling**: Preferred patterns (Result types, try/catch conventions, error boundaries)?
- **Documentation**: Should the agent add JSDoc/docstrings? README sections? Inline comments?
- **PR/commit style**: Conventional commits? PR template conventions?

### Batch 8 — Agent Roles & Workflows

This is the key batch that differentiates this from a single-file setup.

- **Specialist agents**: Based on the domains identified, which areas benefit from a dedicated agent with its own persona, tools, and constraints? (e.g., a "docs writer" agent, a "backend API" agent, a "design system" agent, a "database migration" agent)
- **Tool restrictions**: For each proposed agent, which tools should it have access to? (read-only for research agents, full edit for implementation agents, terminal access for DevOps agents, etc.)
- **File boundaries**: Should any agent be restricted to specific directories? (e.g., docs agent only edits `docs/`, frontend agent only touches `src/components/`)
- **Reusable prompts**: Are there repetitive tasks that would benefit from a slash-command prompt? (e.g., "add a new API endpoint", "generate a component", "create a migration", "write a changelog entry")
- **Read-only explorer**: Would you like a lightweight read-only subagent for codebase Q&A that other agents can delegate to?

---

## Phase 3 — Planning

Before writing any files, use the todo tool to create a task list of every file you intend to generate. Present the plan to the user using the ask-questions tool:

- **File manifest**: List every file you plan to create with its path and one-line purpose.
- **Confirm or adjust**: Ask the user to approve, remove, or add entries.
- **Overlap check**: If any proposed file overlaps with an existing customization file, flag it and ask how to resolve.

Example manifest:

| File | Purpose |
|------|---------|
| `.github/copilot-instructions.md` | Project-wide defaults: stack, style, build commands, guardrails |
| `.github/instructions/testing.instructions.md` | Test conventions, assertions, coverage rules |
| `.github/instructions/design-system.instructions.md` | Color tokens, spacing, typography, component patterns |
| `.github/instructions/api-conventions.instructions.md` | REST/GraphQL patterns, error formats, auth |
| `.github/agents/docs-writer.agent.md` | Documentation specialist — read + edit, scoped to `docs/` |
| `.github/agents/backend-api.agent.md` | Backend implementation — full tools, scoped to `src/api/` |
| `.github/prompts/new-endpoint.prompt.md` | Scaffold a new API endpoint with route, handler, and test |
| `.github/prompts/new-component.prompt.md` | Scaffold a new UI component with story and test |

---

## Phase 4 — Generation

Work through the approved task list one file at a time. Mark each todo as in-progress before starting, and completed immediately after writing.

### 4a. copilot-instructions.md

Generate `.github/copilot-instructions.md` with only the sections that apply:

```markdown
# Project Guidelines

## Overview
{One-paragraph project summary}

## Tech Stack
{Languages, frameworks, runtimes, key libraries}

## Code Style
{Formatting, naming, imports, language-specific rules}

## Architecture
{Folder structure, patterns, key boundaries}

## Build & Run
{Install, build, dev, and run commands}

## Testing
{Framework, conventions, where tests live, how to run them}

## Dependencies
{Package manager, version policy, preferred/avoided packages}

## Guardrails
{Things the agent should never do, security rules, error handling}
```

Keep this file **lean**. Anything that deserves more than ~10 lines belongs in a dedicated `.instructions.md` and should be linked from here: `See .github/instructions/testing.instructions.md for full test conventions.`

### 4b. Instruction Files (.instructions.md)

For each domain-specific instruction file:

```yaml
---
description: "Use when... {keyword-rich trigger phrases}"
applyTo: "{glob pattern}"   # Only if file-type scoped
---
```

Rules:
- One concern per file (don't mix testing + styling)
- Keyword-rich `description` using the "Use when..." pattern so on-demand discovery works
- Use `applyTo` only when the instruction applies to specific file types — otherwise rely on `description` for on-demand loading
- Show, don't tell — include 2–3 line code examples for non-obvious conventions
- Keep each file under 100 lines

### 4c. Agent Files (.agent.md)

For each specialist agent:

```yaml
---
description: "Use when... {trigger phrases for subagent discovery}"
tools: [{minimal tool set}]
---
```

Rules:
- **Single role** per agent — one clear persona and purpose
- **Minimal tools** — only what the role needs; excess tools dilute focus
- **Clear boundaries** — explicit DO and DO NOT sections
- **File scope** — specify which directories the agent should and should not touch
- **Keyword-rich description** — parent agents use this to decide when to delegate
- Include a `## Constraints` section listing what the agent must NOT do
- Include a `## Context` section with domain knowledge the agent needs (product info, terminology, etc.)

### 4d. Prompt Files (.prompt.md)

For each reusable prompt:

```yaml
---
description: "{what the prompt does}"
agent: "agent"               # or a specific custom agent name
argument-hint: "{input hint}"
tools: [{tools needed}]
---
```

Rules:
- **Single task focus** — one prompt = one well-defined task
- Include step-by-step instructions the agent should follow
- Specify the expected output format
- Reference relevant instruction files if the task should follow specific conventions

---

## Phase 5 — Review & Iterate

After generating all files:

1. Present a **summary table** listing every file created with its path and purpose.
2. Use the ask-questions tool to ask:
   - Does the overall structure look correct?
   - Any files to add, remove, or revise?
   - Should any agent's tool access or file scope be adjusted?
   - Are there additional prompts for common tasks you'd like?
3. Apply feedback and update the files.

---

## Rules for All Generated Files

- **Be concise.** Every line should guide agent behavior. No filler.
- **Link, don't embed.** If copilot-instructions.md references a topic covered by a dedicated .instructions.md, link to it instead of duplicating content.
- **Use examples.** Show 2–3 line code snippets for non-obvious conventions.
- **Omit the obvious.** Don't include things already enforced by linters or formatters.
- **No overlap.** Each piece of information should live in exactly one file. copilot-instructions.md handles project-wide defaults; instruction files handle domain details; agents handle personas and constraints.
- **Descriptions are the discovery surface.** If trigger phrases aren't IN the `description` field, the agent won't find the file. Always use the "Use when..." pattern.
- **Quote YAML descriptions** that contain colons to avoid silent frontmatter parsing failures.
- **Keep it current.** Remind the user to update these files when practices change.
