# DecisionVault AI

> **Turn scattered Jira discussions into structured, conflict-checked Architecture Decision Records (ADRs) in Confluence — via a native Jira panel or Rovo Agent.**

Built for **Codegeist 2026** (*"Build with context. Ship with confidence."*)  
**Tracks:** Apps for Software Teams · Best Agents (Rovo / Assignable Agents)

---

## The Problem
Engineering teams make critical architectural decisions every day inside Jira ticket comments. Weeks later, those decisions are buried in threads, forgotten during planning, or accidentally contradicted by new tickets.

## The Solution
**DecisionVault AI** is an Atlassian Forge app that works in two seamless ways:

1. **Jira Issue Panel (Atlassian-native UI)**
   - Reads the current Jira issue and its comment discussions.
   - Synthesizes a structured **Architecture Decision Record (ADR)** using an LLM.
   - Checks **Forge Key-Value Store (KVS)** for conflicts against existing project decisions before publishing.
   - Provides an interactive **Conflict & Supersede workflow** (supersede old decisions, publish anyway, or cancel) with consistent Atlassian-native styling.
   - Publishes the ADR directly to the selected **Confluence space** and links it back to the Jira issue.

2. **Rovo Agent — `DecisionVault Architect`**
   - Built with `rovo:agent` and reusable `rovo:action` modules backed by the app's Forge resolvers.
   - Answers natural-language questions about Jira ticket data, discussions, rejected options, and risks.
   - Generates and publishes ADRs directly to Confluence on command and returns the live page link inside Rovo Chat.

---

## Key Features
- **Context-Aware ADR Generation:** Converts Jira discussions into structured ADRs (Context, Decision, Alternatives/Rejected Options, Risks, Consequences).
- **Cross-Ticket Conflict Detection:** Automatically flags contradictions against previously stored decisions in Forge KVS (e.g., proposing MongoDB when an active decision mandates PostgreSQL 16).
- **Interactive Supersede Workflow:** Safely manage evolving architecture decisions directly from Jira without leaving your ticket.
- **Conversational Rovo Integration:** Ask `DecisionVault Architect` about any ticket's history or publish an ADR straight from chat.
- **Async Background Pipeline:** Designed to avoid timeout limits when processing fresh Jira tickets and publishing to Confluence.

---

## Tech Stack
- **Platform:** Atlassian Forge (`manifest.yml`, Jira Issue Panel, Rovo Agent & Actions)
- **Backend:** Node.js (Forge Resolvers, Async/Background processing, Jira & Confluence REST APIs)
- **Frontend:** React (JSX) + Custom Atlassian-native CSS
- **Persistence:** Forge Key-Value Store (KVS)
- **AI / LLM:** LLM-powered ADR synthesis and conflict reasoning

---

## Getting Started (For Judges)

### Option 1: One-Click Installation (Recommended)
1. Open the **Installation Link** (requires a site with **both Jira and Confluence**):  
   `[INSERT PRODUCTION SHARING LINK HERE]`
2. Select your Atlassian site and approve the requested permissions.
3. Open any Jira ticket with technical discussion comments and click **DecisionVault AI** in the issue panel, or open **Rovo → Agents → DecisionVault Architect**.

### Option 2: Run Locally with Forge CLI
```bash
# 1. Install root dependencies
npm install

# 2. Build the frontend React app
cd static/hello-world
npm install
npm run build
cd ../..

# 3. Deploy and install to your dev site
forge deploy
forge install
