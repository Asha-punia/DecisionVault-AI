# DecisionVault AI

> **Turn scattered Jira discussions into structured, conflict-checked Architecture Decision Records (ADRs) in Confluence — via a native Jira panel or Rovo Agent.**

Built for **Codegeist 2026** (*"Build with context. Ship with confidence."*)  
**Category:** Apps for Software Teams · **Bonus Prize:** Best Agents – Rovo/Assignable agents

* **App ID:** `bbf5a374-6df5-4c6f-bb2f-1f13aac8fd3e`
* *Installation link is provided in the Devpost submission for Codegeist 2026 judging (public release after Feb 15, 2027).*
* **Demo Video (YouTube):** [Watch Demo Video](https://youtu.be/FwAeShtDI-c)

---

## The Problem
Engineering teams make critical architectural decisions every day inside Jira ticket comments. Weeks later, those decisions are buried in threads, forgotten during planning, or accidentally contradicted by new tickets.

## The Solution
**DecisionVault AI** is an Atlassian Forge app built on a dual-module architecture that works in two seamless ways:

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

## Category & Bonus Prize Fit
* **Apps for Software Teams:** Eliminates lost architecture context by turning scattered Jira ticket discussions into structured, searchable Confluence ADRs with automated conflict detection and supersede workflows.
* **Best Agents – Rovo/Assignable agents:** Integrates a native `rovo:agent` (**DecisionVault Architect**) powered by `rovo:action` modules so teams can query existing decisions, check for conflicts, and publish ADRs directly from Rovo Chat.

---

## Key Features
* **Context-Aware ADR Generation:** Converts Jira discussions into structured ADRs (Context, Decision, Alternatives/Rejected Options, Risks, Consequences).
* **Cross-Ticket Conflict Detection:** Automatically flags contradictions against previously stored decisions in Forge KVS (e.g., proposing MongoDB when an active decision mandates PostgreSQL 16).
* **Interactive Supersede Workflow:** Safely manage evolving architecture decisions directly from Jira without leaving your ticket.
* **Conversational Rovo Integration:** Ask `DecisionVault Architect` about any ticket's history or publish an ADR straight from chat.
* **Async Background Pipeline:** Designed to avoid execution timeout limits when processing fresh Jira tickets and publishing to Confluence.

---

## Tech Stack
* **Platform:** Atlassian Forge (`manifest.yml`, Jira Issue Panel, Rovo Agent & Actions)
* **Backend:** Node.js (Forge Resolvers, Async/Background processing, Jira & Confluence REST APIs)
* **Frontend:** React (JSX) + Custom Atlassian-native CSS
* **Persistence:** Forge Key-Value Store (KVS)
* **AI / LLM:** LLM-powered ADR synthesis and conflict reasoning

---

## Getting Started (For Judges)

### Option 1: One-Click Installation (Recommended)
1. Open the **Installation Link (Production)** listed at the top of this README (requires an Atlassian Cloud site with **both Jira and Confluence**).
2. Select your Atlassian site and approve the requested permissions.
3. Open any Jira ticket with technical discussion comments and click **DecisionVault AI** in the issue panel, or open **Rovo → Agents → DecisionVault Architect**.

### Testing Instructions (End-to-End Flow)
1. **Generate & Publish an ADR:** Open a Jira issue (e.g., `DVD-1`), add comments containing a technical decision (e.g., choosing PostgreSQL 16), open the **DecisionVault AI** issue panel, and click to generate and publish the ADR to Confluence.
2. **Verify Conflict Detection & Supersede:** Open a second Jira issue (e.g., `DVD-2`) with comments proposing a conflicting choice (e.g., MongoDB), run generation, and verify the conflict warning card appears with the **Supersede** workflow.
3. **Test the Rovo Agent:** Open **Rovo → Agents → DecisionVault Architect** and ask it about a ticket's architectural decision, rejected options, or ask it to publish an ADR directly to Confluence.

### Option 2: Run Locally with Forge CLI
```bash
# 1. Install root dependencies
npm install

# 2. Build the frontend React app
cd static/hello-world
npm install
npm run build
cd ../..

# 3. Deploy and install to your dev/production site
forge deploy -e production
forge install --environment production
