import { chat } from '@forge/llm';
import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';

const resolver = new Resolver();
const DECISION_STORE_PREFIX = "decisions:";

function getDecisionStoreKey(projectKey) {
  const normalized = String(projectKey || "").trim().toUpperCase();
  return `${DECISION_STORE_PREFIX}${normalized}`;
}

function extractProjectAndIssueContext(issue, fallbackIssueKey = "") {
  const issueKey = String(issue?.key || fallbackIssueKey || "").trim().toUpperCase();
  const rawProjectKey = issue?.fields?.project?.key || (issueKey.includes("-") ? issueKey.split("-")[0] : "");
  const projectKey = String(rawProjectKey || "").trim().toUpperCase();
  const projectId = issue?.fields?.project?.id ? String(issue.fields.project.id) : null;
  const issueSummary = String(issue?.fields?.summary || "").trim();
  return {
    projectKey,
    projectId,
    issueKey,
    issueSummary,
  };
}

function buildFinalDecisionSignature({
  adr = {},
  issueKey = "",
  title = "",
  spaceKey = "",
  pageId = null,
  pageUrl = ""
}) {
  const normalizedIssueKey = String(issueKey || "").trim().toUpperCase();
  const normalizedSpaceKey = String(spaceKey || "").trim().toUpperCase();
  const cleanTitle = String(title || "").trim();
  const finalDecision = String(adr?.executiveSummary?.finalDecision || cleanTitle).trim();
  const selectedOptions = Array.isArray(adr?.optionsEvaluated)
    ? adr.optionsEvaluated
      .filter((option) => String(option?.verdict || "").trim().toLowerCase() === "selected")
      .map((option) => String(option?.option || "").trim())
      .filter(Boolean)
    : [];

  return {
    id: `${normalizedIssueKey || "UNKNOWN"}:${normalizedSpaceKey || "DEFAULT"}:${pageId || cleanTitle}`,
    issueKey: normalizedIssueKey,
    title: cleanTitle,
    spaceKey: normalizedSpaceKey,
    pageId: pageId ? String(pageId) : null,
    pageUrl: String(pageUrl || "").trim(),
    lifeCycleStatus: "active", // "active" | "superseded"
    supersededBy: null,
    supersedes: [],
    updatedAt: new Date().toISOString(),
    finalDecision: {
      finalDecision: finalDecision,
      selectedOptions
    }
  };
}

async function getProjectDecisions(projectKey) {
  const normalizedKey = String(projectKey || "").trim().toUpperCase();
  if(!normalizedKey) return [];
  const key = getDecisionStoreKey(normalizedKey);
  const stored = await kvs.get(key);
  return Array.isArray(stored) ? stored : [];
}

async function upsertProjectDecision(projectKey, entry) {
  const normalizedKey = String(projectKey || "").trim().toUpperCase();
  
  if(!normalizedKey || !entry) {
    return [];
  }

  const key = getDecisionStoreKey(normalizedKey);
  const existing = await getProjectDecisions(normalizedKey);

  const matchIndex = existing.findIndex(
    (item) =>
      item.id === entry.id ||
      (item.issueKey && entry.issueKey && item.issueKey === entry.issueKey && (item.spaceKey || "") === (entry.spaceKey || "")) 
  );

  const updatedEntry = {
    ...entry,
    updatedAt: new Date().toISOString()
  };

  let nextList;

  if(matchIndex >= 0) {
    nextList = [...existing];
    nextList[matchIndex] = {
      ...existing[matchIndex],
      ...updatedEntry,
      lifeCycleStatus: updatedEntry.lifeCycleStatus || existing[matchIndex].lifeCycleStatus || "active"
    };
  }else {
    nextList = [...existing, updatedEntry];
  }

  await kvs.set(key, nextList);
  return nextList;
}

async function markDecisionSuperseded(projectKey, targetEntryId, supersededByIssueKey) {
  const normalizedKey = String(projectKey || "").trim().toUpperCase();
  if(!normalizedKey || !targetEntryId) return [];

  const key = getDecisionStoreKey(normalizedKey);
  const existing = await getProjectDecisions(normalizedKey);

  const nextList = existing.map((item) => {
    if(item.id !== targetEntryId) return item;
    return {
      ...item,
      lifeCycleStatus: "superseded",
      supersededBy: String(supersededByIssueKey || "").trim().toUpperCase(),
      updatedAt: new Date().toISOString(),
    };
  });

  await kvs.set(key, nextList);
  return nextList;
}

async function fetchJiraIssueDetails(issueId) {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueId}?fields=summary,description,comment,status,assignee`);
  const data = await response.json();
  return {
    issueKey: data.key || issueId,
    summary: data.fields?.summary || "No summary provided",
    status: data.fields?.status?.name || "Unknown",
    assignee: data.fields?.assignee?.displayName || "Unassigned",
    description: data.fields?.description || "No description provided for this ticket",
    comments: data.fields?.comment?.comments ? data.fields.comment.comments.map(c => c.body) : [],
  };
}

async function fetchConfluenceSpaces() {
  const response = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=50`);
  if(!response.ok) {
    const errorText = await response.text();
    console.error("fetchConfluenceSpaces failed:", response.status, errorText);
    throw new Error(`Confluence Spaces Error (${response.status}): ${errorText}`);
  }
  const data = await response.json();
  const spacesList = Array.isArray(data.results) ? data.results : [];
  return spacesList.map(space => ({
    id: space.id,
    key: space.key,
    name: space.name
  }));
}

async function linkADRToJiraIssue(issueKey, pageTitle, pageUrl, isUpdated) {
  const actionLabel = isUpdated ? "updated" : "published";
  const body = {
    body: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: `DecisionVault AI ${actionLabel} an ADR for this issue: `,
            },
            {
              type: "text",
              text: pageTitle,
              marks: [
                {
                  type: "link",
                  attrs: {
                    href: pageUrl
                  }
                }
              ]
            }
          ]
        }
      ]
    }
  };

  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if(!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to link ADR on Jira issue (${response.status}): ${errorText}`);
  }

  return await response.json();
}

async function createConfluenceADR(spaceKey, title, adrContent) {
  const spaces = await fetchConfluenceSpaces();
  const targetSpace = spaces.find(
    s => s.key?.toLowerCase() === spaceKey?.toLowerCase()
  );
  if(!targetSpace) {
    const available = spaces.map(s => `${s.key} (${s.name})`).join(', ');
    throw new Error(`Confluence space "${spaceKey}" not found. Available spaces: ${available}`);
  }
  const lookupParams = new URLSearchParams({
    "space-id": String(targetSpace.id),
    title: title,
  });
  const lookupRes = await api.asUser().requestConfluence(
    route`/wiki/api/v2/pages?${lookupParams}`,
    {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
    }
  );
  if(!lookupRes.ok) {
    const errorText = await lookupRes.text();
    throw new Error(`Confluence Page Lookup Error (${lookupRes.status}): ${errorText}`);
  }
  const LookupData = await lookupRes.json();
  const existingPage = (LookupData.results || []).find(
    (page) => page.title === title
  );
  let response;
  let actionLabel;
  if(existingPage) {
    //update -- PUT
    const pageRes = await api.asUser().requestConfluence(
      route`/wiki/api/v2/pages/${existingPage.id}`,
      {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
        },
      }
    );
    if(!pageRes.ok) {
      const errorText = await pageRes.text();
      throw new Error(`Confluence Page Fetch Error (${pageRes.status}): ${errorText}`);
    }
    const pageData = await pageRes.json();
    const currVersion = pageData.version?.number ? pageData.version.number : 1;
    const nextVersion = currVersion + 1;
    const updateBodyData = {
      id: existingPage.id,
      status: 'current',
      title: title,
      spaceId: targetSpace.id,
      body: {
        representation: 'storage',
        value: adrContent
      },
      version: {
        number: nextVersion,
      }
    };
    response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${existingPage.id}`, {
      method: 'PUT',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json' 
      },
      body: JSON.stringify(updateBodyData)
    });
    actionLabel = "updated";
  }else {
    //Create -- POST
    const bodyData = {
      spaceId: targetSpace.id,
      status: 'current',
      title: title,
      body: {
        representation: 'storage',
        value: adrContent
      }
    };
    response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json' 
      },
      body: JSON.stringify(bodyData)
    });
    actionLabel = "created";
  }

  if(!response.ok) {
    const errorText = await response.text();
    throw new Error(`Confluence Publish Error (${response.status}): ${errorText}`);
  }
  
  const data = await response.json();
  return {
    success: true,
    pageId: data.id,
    title: data.title,
    actionLabel,
    webUrl: data._links?.base && data._links?.webui ? `${data._links.base}${data._links.webui}` : `Page ${actionLabel} with ID : ${data.id}`
  };
  
}

function toPlainText(input) {
  if(!input) return "";
  if(typeof input === "string") return input.trim();
  if(typeof input === "number" || typeof input === "boolean") return String(input);

  if(Array.isArray(input)) {
    return input.map(toPlainText).filter(Boolean).join("\n").trim();
  }

  if(typeof input === "object") {
    if(typeof input.text === "string") {
      return input.text;
    }
    if(Array.isArray(input.content)) {
      const separator = input.type === "paragraph" || input.type === "heading" ? "\n" : " ";
      return input.content.map(toPlainText).filter(Boolean).join(separator).trim();
    }
  }

  return "";
}

async function synthesizeADR({issueKey, summary, status, assignee, description, comments}) {
  const formattedComments = comments.length > 0
    ? comments.map((c, idx) => `[comment ${idx + 1} by ${c.author} on ${c.created}]: \n${c.body}`).join('\n\n')
    : 'No comments recorded on this ticket.';

  const systemPrompt = `You are a Principal Software Architect synthesizing Jira discussions into compact, high-signal Architecture Decision Records (ADRs) for engineering teams.

  Your job is to extract the true architectural reasoning from the ticket so a teammate opening this document months later immediately understands:
  - What problem was solved and what final decision was made
  - The architecture/design overview (components, databases, APIs, data flow)
  - Every option/technology considered, why the winner was chosen("profit"/value), and why alternatives were rejected (trade-offs)
  - Risks/trade-offs accepted and concrete triggers for when future engineers should revisit this decision

  CRITICAL RULES:
  1. Return ONLY valid raw JSON matching the exact schema below. Do NOT wrap the output in markdown fences(\`\`\`json) or add commentary outside the JSON.
  2. NEVER invent facts, benchmarks, or technologies not supported by the ticket. If a section is not discussed in the ticket or comments, explicitly set its value to "Not discussed in ticket." (or an empty array [] for lists).
  3. Keep prose crisp, concrete, and scannable so the entire ADR can be read in under 2 minutes.

  `;

  const userPrompt = `Synthesize an ADR from this Jira ticket:

  Ticket Key: ${issueKey}
  Title: ${summary}
  Current Status: ${status}
  Assignee: ${assignee || "Unassigned"}
  Description: ${description || "No description provided."}
  Discussion Comments: ${formattedComments}

  Respond ONLY with a JSON object matching this exact schema:
  {
    "decisionStatus": "Proposed | Accepted | Superseded",
    "decisionOwners": ["string"],
    "executiveSummary": {
      "problemAndContext": "2-3 sentences explaining why this ticket exists and the core constraint.",
      "finalDecision": "1-2 clear sentences stating the exact technology, pattern, or architecture chosen."
    },
    "architectureOverview": "Concise explanation of how the chosen design works (components, databases, APIs, data flow) and how it fits the broader project.",
    "optionsEvaluated": [
      {
        "option": "Technology or approach name",
        "verdict": "Selected | Rejected | Deferred",
        "benefits": "Key advantages, performace/cost gains, or business values",
        "tradeoffsAndRejectionReason": "Drawbacks, constraints, or exact reason it was rejected"
      }
    ],
    "rationalAndValue": [
      "Bullet explaining a decisive technical or business reason why the chosen option wins"
    ],
    "risksAndTradeoffs": [
      "Bullet describing a known downside, operational risks, or constraint acceptedby the team"
    ],
    "futureGuidance": {
      "revisitTriggers": [
        "Concrete condition under which future developers should reconsider this decision"
      ],
      "nextStepsAndGuardrails": [
        "Immediate implementation rule or follow-up action for teammates"
      ]
    },
    "discussionTrail": [
      "Key turning point from comments (e.g., who raised a concern and how it was resolved)"
    ]
  },

  `;

  const response = await chat({
    model: "claude-sonnet-4-6",
    max_completion_tokens: 2500,
    messages: [
      {role: "system", content: systemPrompt},
      {role: "user", content: userPrompt},
    ],
  });

  const content =
    typeof response === "string"
      ? response
      : typeof response?.choices === "string"
      ? response.choices
      : Array.isArray(response?.choices)
      ? response.choices[0]?.message?.content ?? response.choices[0]?.text ?? ""
      : response?.content ?? response?.output_text ?? "";

  const rawText = Array.isArray(content)
    ? content
        .filter((block) => block?.type === "text" || typeof block?.text === "string")
        .map((block) => block.text)
        .join("\n")
    : typeof content === "string"
    ? content
    : "";

  const cleanedJson = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .trim();

  try {
    return JSON.parse(cleanedJson);
  }catch(e) {
    console.error("Failed to parse LLM JSON output:", rawText);
    throw new Error("AI synthesis returned invalid JSON format. Please retry.");
  }
}

function escapeXml(value) {
  if(value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderBulletList(items, emptyFallback = "Not discussed in ticket.") {
  if(!Array.isArray(items) || items.length === 0) {
    return `<p><em>${escapeXml(emptyFallback)}</em></p>`;
  }

  const list = items
    .filter(Boolean)
    .map((item) => `<li>${escapeXml(item)}</li>`)
    .join("\n");

  return list ? `<ul>\n${list}\n</ul>` : `<p><em>${escapeXml(emptyFallback)}</em></p>`;
}

function buildADRStorageXHTML(adr, meta = {}) {
  const {
    issueKey = "",
    summary = "",
    status = "",
    sourceUrl = "",
    generatedAt = new Date().toISOString(),
  } = meta;

  const ownersText = Array.isArray(adr.decisionOwners) && adr.decisionOwners.length > 0
    ? adr.decisionOwners.map(escapeXml).join(", ")
    : "Not discussed in ticket.";

  const optionRows = Array.isArray(adr.optionsEvaluated) && adr.optionsEvaluated.length > 0
    ? adr.optionsEvaluated.map((option) => `
      <tr>
        <td><strong>${escapeXml(option.option)}</strong></td>
        <td>${escapeXml(option.verdict)}</td>
        <td>${escapeXml(option.benefits)}</td>
        <td>${escapeXml(option.tradeoffsAndRejectionReason)}</td>
      </tr>
    `).join("\n")
    : `
      <tr>
        <td colspan="4"><em>Not discussed in ticket.</em></td>
      </tr>
    `;

  const sourceLinkHtml = sourceUrl
    ? `<p><strong>Source Jira Issue: </strong><a href="${escapeXml(sourceUrl)}">${escapeXml(issueKey || sourceUrl)}</a></p>`
    : `<p><strong>Source Jira Issue: </strong>${escapeXml(issueKey || "N/A")}</p>`;

  return `
    <p><strong>Status: </strong>${escapeXml(adr.decisionStatus || status || "Proposed")} | <strong>Owners:</strong> ${ownersText} | <strong>Generated:</strong> ${escapeXml(generatedAt)}</p>
    ${sourceLinkHtml}
    <p><strong>Ticket Summary: </strong> ${escapeXml(summary || "N/A")}</p>
    <hr />

    <h2>1. Executive Summary</h2>
    <p><strong>Problem &amp; Context: </strong>${escapeXml(adr.executiveSummary?.problemAndContext || "Not discussed in ticket.")}</p>
    <p><strong>Final Decision: </strong>${escapeXml(adr.executiveSummary?.finalDecision || "Not discussed in ticket.")}</p>

    <h2>2. Architecture Overview</h2>
    <p>${escapeXml(adr.architectureOverview || "Not discussed in ticket.")}</p>

    <h2>3. Options Evaluated &amp; Trade-offs</h2>
    <table>
      <thead>
        <tr>
          <th>Option</th>
          <th>Verdict</th>
          <th>Benefits / Value</th>
          <th>Trade-offs &amp; Rejection Reason</th>
        </tr>
      </thead>
      <tbody>
        ${optionRows}
      </tbody>
    </table>

    <h2>4. Rationale &amp; Value</h2>
    ${renderBulletList(adr.rationaleAndValue)}

    <h2>5. Risks &amp; Accepted Trade-offs</h2>
    ${renderBulletList(adr.risksAndTradeoffs)}

    <h2>6. Future Guidance</h2>
    <p><strong>Revisit Triggers: </strong></p>
    ${renderBulletList(adr.futureGuidance?.revisitTriggers, "No explicit revisit triggers stated.")}
    <p><strong>Next Steps &amp; Guardrails: </strong></p>
    ${renderBulletList(adr.futureGuidance?.nextStepsAndGuardrails, "No explicit follow-up actions stated.")}

    <h2>7. Discussion Trail</h2>
    ${renderBulletList(adr.discussionTrail, "No key discussion turning points recorded.")}
  `.trim();
}


// Door 1: Custom UI Issue Panel Resolvers

resolver.define('getJiraIssueDetails', async (req) => {
  const issueId = req.payload.issueId;
  if(!issueId) {
    throw new Error('Missing issueId in payload');
  }
  return await fetchJiraIssueDetails(issueId);
});

resolver.define('getConfluenceSpaces', async (req) => {
  return await fetchConfluenceSpaces();
});

resolver.define('publishADR', async (req) => {
  const {spaceKey, title, ticketData, issueId} = req.payload || {};
  if(!spaceKey || !title) {
    throw new Error("Missing required spaceKey or title");
  }
  const sourceTicket = ticketData || (issueId ? fetchJiraIssueDetails(issueId) : null);
  if(!sourceTicket) {
    throw new Error("Missing ticketData or issueId");
  }

  const normalizedIssueKey = sourceTicket.issueKey || issueId || "";
  const normalizedSummary = toPlainText(sourceTicket.summary) || "No summary provided";
  const normalizedStatus = toPlainText(sourceTicket.status) || "Unknown";
  const normalizedAssignee = toPlainText(sourceTicket.assignee) || "Unassigned";
  const normalizedDescription = toPlainText(sourceTicket.description) || "No description provided for this ticket";
  const rawComments = Array.isArray(sourceTicket.comments) ? sourceTicket.comments : [];
  const normalizedComments = rawComments.map((c, idx) => {
    if(typeof c === "string") {
      return {auther: `Commenter ${idx + 1}`, created: "", body: toPlainText(c)};
    }
    return {
      auther: toPlainText(c?.auther) || `Commenter ${idx + 1}`,
      created: toPlainText(c?.created) || "",
      body: toPlainText(c?.body),
    }
  });

  const adrData = await synthesizeADR({
    issueKey: normalizedIssueKey,
    summary: normalizedSummary,
    status: normalizedStatus,
    assignee: normalizedAssignee,
    description: normalizedDescription,
    comments: normalizedComments,
  });

  const finalStorageXhtml = buildADRStorageXHTML(adrData, {
    issueKey: normalizedIssueKey,
    summary: normalizedSummary,
    status: normalizedStatus,
    sourceUrl: sourceTicket.sourceUrl || "",
  });

  const publishResult = await createConfluenceADR(spaceKey, title, finalStorageXhtml)

  const pageUrl = publishResult?.webUrl || publishResult?.url || "";
  const pageTitle = publishResult?.title || title;
  const isUpdated = publishResult?.actionLabel === "updated";
  let jiraCommentPosted = false;

  if(normalizedIssueKey && pageUrl.startsWith("http")) {
    try {
      await linkADRToJiraIssue(normalizedIssueKey, pageTitle, pageUrl, isUpdated);
      jiraCommentPosted = true;
    }catch (e) {
      console.error("Failed to post ADR link comment to Jira: ", e);
    }
  }
  return {
    ...publishResult,
    jiraCommentPosted
  };
});

export const handler = resolver.getDefinitions();

//Door 2: Direct Rovo Agent Action Handlers


export async function getJiraIssueDetails(payload, context) {
  const issueId = payload.issueId || payload.issueKey || context?.extension?.issue?.key;
  return await fetchJiraIssueDetails(issueId);
}

export async function getConfluenceSpaces(payload, context) {
  return await fetchConfluenceSpaces();
}

export async function publishADR(payload, context) {
  const {spaceKey, title, adrContent} = payload;
  return await createConfluenceADR(spaceKey, title, adrContent);
}