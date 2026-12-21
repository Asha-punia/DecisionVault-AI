import { chat } from '@forge/llm';
import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';

const resolver = new Resolver();
const DECISION_STORE_PREFIX = "decisions:";
const adrQueue = new Queue({ key: 'adr-publish-queue'});

function parseChatJsonResponse(response) {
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

  return JSON.parse(cleanedJson);
}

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

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "using",
  "use", "will", "should", "must", "can", "are", "was", "were", "have",
  "has", "had", "not", "but", "our", "all", "any", "each", "their", "them",
  "adr", "decision", "architecture", "system", "service", "option", "selected",
]);

function extractMeaningfulTokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9+#.-]+/g, " ")
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !STOP_WORDS.has(word))
  );
}

function getEligibleDecisions(allDecisions = [], incomingSignature = {}) {
  if(!Array.isArray(allDecisions) || allDecisions.length === 0) {
    return [];
  }

  const incomingIssueKey = String(incomingSignature?.issueKey || "").trim().toUpperCase();
  const incomingSpaceKey = String(incomingSignature?.spaceKey || "").trim().toUpperCase();

  return allDecisions.filter((item) => {
    if(!item || typeof item !== "object") return false;

    const status = String(item.lifeCycleStatus || "").trim().toLowerCase();
    if(status !== "active") return false;

    const itemIssueKey = String(item?.issueKey || "").trim().toUpperCase();
    const itemSpaceKey = String(item?.spaceKey || "").trim().toUpperCase();

    if(incomingIssueKey && itemIssueKey === incomingIssueKey && (!incomingSpaceKey || !itemSpaceKey || incomingSpaceKey === itemSpaceKey)) {
      return false;
    }

    return true;
  });
}

function filterRelevantDecisionCandidates(allDecisions = [], incomingSignature = {}, maxCandidates = 12) {
  const eligible = getEligibleDecisions(allDecisions, incomingSignature);
  if(eligible.length === 0) {
    return [];
  }

  const incomingText = [
    incomingSignature?.title || "",
    incomingSignature?.finalDecision?.finalDecision || "",
    ...(incomingSignature?.finalDecision?.selectedOptions || [])
  ].join(" ");

  const incomingTokens = extractMeaningfulTokens(incomingText);

  const incomingOptions = new Set(
    (incomingSignature?.finalDecision?.selectedOptions || []).map((option) => String(option || "").trim().toLowerCase()).filter(Boolean)
  );

  const scored = eligible.map((item) => {
    const candidateText = [
      item?.title || "",
      item?.finalDecision?.finalDecision || "",
      ...(item?.finalDecision?.selectedOptions || [])
    ].join(" ");

    const candidateTokens = extractMeaningfulTokens(candidateText);
    let overlapScore = 0;

    for(const token of incomingTokens) {
      if(candidateTokens.has(token)) {
        overlapScore += 2;
      }
    }

    for(const option of item.finalDecision?.selectedOptions || []) {
      if(incomingOptions.has(String(option || "").trim().toLowerCase())) {
        overlapScore += 4;
      }
    }

    const updatedMs = Date.parse(item.updatedAt ||"") || 0;
    return {item, overlapScore, updatedMs};
  });

  scored.sort((a,b) => {
    if(b.overlapScore !== a.overlapScore) {
      return b.overlapScore - a.overlapScore;
    }
    return b.updatedMs - a.updatedMs;
  });

  return scored.slice(0, maxCandidates).map((entry) => entry.item);
}

//llm conflict detection
//guard clause and prompt builder

function buildConflictDetectionPrompt(incomingSignature = {}, Candidates = []) {
  const compactIncoming = {
    issueKey: incomingSignature.issueKey || "",
    title: incomingSignature.title || "",
    pageUrl: incomingSignature.pageUrl || "",
    finalDecision: incomingSignature.finalDecision?.finalDecision || "",
    selectedOptions: incomingSignature.finalDecision?.selectedOptions || [],
  };

  const compactCandidates = Candidates.map((item) => ({
    id: item.id || "",
    issueKey: item.issueKey || "",
    title: item.title || "",
    pageUrl: item.pageUrl || "",
    updatedAt: item.updatedAt || "",
    finalDecision: item.finalDecision?.finalDecision || "",
    selectedOptions: item.finalDecision?.selectedOptions || [],
  }));

  return [
    "You are an architectural decision conflict detector for software engineering ADRs.",
    "Compare the INCOMING_DECISION against EXISTING_ACTIVE_DECISIONS.",
    "Flag a conflict whenever the incoming decision proposes a different technology, database, tool, or architectural pattern for the same or overlapping service/system/domain in an existing active decision (for example, choosing MongoDB for the order service when PostgreSQL is already active for payment/order services).",
    "Do NOT flag conflicts for completely unrelated domains or strictly complementary additions that do not replace or contradict an active decision.",
    "For each conflict, classify conflictType as one of: 'contradicts', 'supersedes', 'overlaps', and severity as 'high' or 'medium'.",
    "",
    "INCOMING_DECISION:",
    JSON.stringify(compactIncoming, null, 2),
    "",
    "EXISTING_ACTIVE_DECISIONS:",
    JSON.stringify(compactCandidates, null, 2)
  ].join("/n");
}

async function detectDecisionConflicts(incomingSignature = {}, Candidates = []) {
  if(!Array.isArray(Candidates) || Candidates.length === 0) {
    return { hasConflict: false, conflicts: [] };
  }
  console.log("[BE][detectDecisionConflicts] start", {incomingIssueKey: incomingSignature?.issueKey, candidateCount:Array.isArray(Candidates) ? Candidates.length : 0});
  const candidateById = new Map(Candidates.map((item) => [String(item.id || ""), item]));
  const candidateByIssueKey = new Map(Candidates.map((item) => [String(item.issueKey || "").trim().toUpperCase(), item]));

  const prompt = buildConflictDetectionPrompt(incomingSignature, Candidates);

  const response = await chat({
    model: "claude-sonnet-4-6",
    messages: [
      {
        role: "system",
        content: "Return ONLY valid JSON matching the required schema. No markdown fences or extra commentary."
      },
      {
        role: "user",
        content: prompt + '\n\nRespond with JSON: {"hasConflict": boolean, "conflicts": [{"existingDecisionId": string, "existingIssueKey": string, "conflictType": "contradicts"|"supersedes"|"overlaps", "severity": "high"|"medium", "reason": string, "recommendedAction": string}]}'
      }
    ]
  });

  console.log("[conflict-llm-row]", JSON.stringify(response));

  const parsed = (() => {
    try{
      return parseChatJsonResponse(response);
    } catch(e) {
      console.error("Conflict detector returned invalid JSON:", e?.message || e);
      return { hasConflict: false, conflicts: [] };
    }
  })();

  const rawConflicts = Array.isArray(parsed?.conflicts) ? parsed.conflicts : [];

  console.log("[BE][detectDecisionConflicts] rawConflicts", {rawCount: rawConflicts.length, rawConflicts});

  const validatedConflicts = rawConflicts.map((c) => {
    const rawId = String(c?.existingDecisionId || "").trim();
    const rawKey = String(c?.existingIssueKey || "").trim().toUpperCase();
    const baseKey = rawKey.split(":")[0].trim();

    const matched =
      (rawId && candidateById.get(rawId)) ||
      (rawKey && candidateByIssueKey.get(rawKey)) ||
      (baseKey && candidateByIssueKey.get(baseKey)) ||
      null;
    
    const reasonText = String(c?.reason || "").trim();
    if(!matched && rawKey && !rawKey) return null;
    if(!reasonText) return null;

    return {
      existingDecisionId: matched?.id || rawId,
      existingIssueKey: matched?.issueKey || rawKey || "UNKNOWN",
      existingTitle: matched?.title || String(c?.existingTitle || "").trim() || "Existing Decision",
      existingPageUrl: matched?.pageUrl || "",
      existingFinalDecision: matched?.finalDecision || "",
      conflictType: ["contradicts", "supersedes", "overlaps"].includes(c?.conflictType) ? c.conflictType : "contradicts",
      severity: ["high", "medium"].includes(c?.severity) ? c.severity : "medium",
      reason: reasonText,
      recommendedAction: String(c?.recommendedAction || "").trim()
    };
  }).filter(Boolean);

  console.log("[BE][detectDecisionConflicts] results", {hasConflict: validatedConflicts.length > 0, conflictCount: validatedConflicts.length});

  return {
    hasConflict: validatedConflicts.length > 0,
    conflicts: validatedConflicts
  };
}

async function fetchJiraIssueDetails(issueId) {
  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}?fields=summary,description,comment,status,assignee`);
  const data = await response.json();
  return {
    issueKey: data.key || issueId,
    summary: data.fields?.summary || "No summary provided",
    status: data.fields?.status?.name || "Unknown",
    assignee: data.fields?.assignee?.displayName || "Unassigned",
    description: data.fields?.description || "No description provided for this ticket",
    comments: Array.isArray(data.fields?.comment?.comments)
      ? data.fields.comment.comments.map((c) => ({
        auther: c.auther?.displayName || "unknown",
        created: c.created || "",
        body: c.body,
      }))
      : [],
  };
}

async function fetchConfluenceSpaces() {
  const response = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=50`);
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
  const cleanTitle = title.trim();
  const lookupRes = await api.asApp().requestConfluence(
    route`/wiki/api/v2/pages?space-id=${String(targetSpace.id)}&title=${cleanTitle}&status=current`,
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
    (page) => page.title?.trim().toLowerCase() === cleanTitle.toLowerCase()
  );

  let response;
  let actionLabel;
  if(existingPage) {
    //update -- PUT
    const pageRes = await api.asApp().requestConfluence(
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
      title: cleanTitle,
      spaceId: targetSpace.id,
      body: {
        representation: 'storage',
        value: adrContent
      },
      version: {
        number: nextVersion,
      }
    };
    response = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${existingPage.id}`, {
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
      title: cleanTitle,
      body: {
        representation: 'storage',
        value: adrContent
      }
    };
    response = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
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

async function synthesizeADR({issueKey, summary,  status, assignee, description, comments}) {
  console.log("[BE][synthesizeADR] calling LLM", {issueKey, summary, commentCount: comments?.length || 0});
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

  try {
    console.log("[BE][synthesizeADR] parsed ADR successfully", {issueKey});
    return parseChatJsonResponse(response);
  } catch(e) {
    console.error("Failed to parse LLM JSON output:", e);
    console.error("[BE][synthesizeADR] parse failed", {issueKey, error: e?.message || e});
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

resolver.define('analyzeADR', async (req) => {
  const payload = req.payload || {};
  const issueKey = String(payload.issueId || payload.ticketData?.issueKey || "").trim().toUpperCase();
  const jobKey = `adr-analyze-${issueKey}`;
  console.log("[BE][analyzeADR] enqueueing job", {jobKey, issueKey, spaceKey: payload?.spaceKey, title: payload?.title});

  await kvs.set(jobKey, { status: 'PROCESSING', updatedAt: Date.now() });
  await adrQueue.push({ body: {jobType: 'ANALYZE', spaceKey: payload.spaceKey, title: payload.title, issueId: issueKey}});
  console.log("[BE][analyzeADR] enqueued", {jobKey, status: "PROCESSING"});
  return {status: 'PROCESSING', jobKey};
});

async function runAnalyzeAdrPipeline(payload) {
  const {spaceKey, title, ticketData, issueId} = payload || {};
  if(!spaceKey || !title) {
    throw new Error("Missing required spaceKey or title");
  }
  const sourceTicket = ticketData || (issueId ? await fetchJiraIssueDetails(issueId) : null);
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
      body: toPlainText(c?.body !== undefined ? c.body : (c?.bodyText ?? c)),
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

  const incomingDecision = buildFinalDecisionSignature({
    adr: adrData,
    issueKey: normalizedIssueKey,
    title: adrData?.title || title,
    spaceKey,
  });

  const projectKey = sourceTicket?.projectKey || sourceTicket?.project?.key || sourceTicket?.fields?.project?.key || (normalizedIssueKey.includes("-") ? normalizedIssueKey.split("-")[0] : "");
  const existingDecisions = await getProjectDecisions(projectKey);
  const relevantCandidates = filterRelevantDecisionCandidates(existingDecisions, incomingDecision);
  console.log("[BE][analyzeADR] conflict candidates", {existingCount: existingDecisions.length, relevantCount: relevantCandidates.length});

  const conflictResult = await detectDecisionConflicts(incomingDecision, relevantCandidates);
  console.log("[BE][analyzeADR] completed", {issueKey: normalizedIssueKey, hasConflict: conflictResult?.hasConflict});
  return {
    adrData,
    conflictResult,
  };
};

resolver.define('getAdrJobStatus', async (req) => {
  const payload = req.payload || {};
  const issueKey = String(payload.issueKey || payload.issueId || "").trim().toUpperCase();
  const prefix = payload.jobType === 'ANALYZE' ? 'adr-analyze' : 'adr-job';
  const jobKey = `${prefix}-${issueKey}`;

  const job = await kvs.get(jobKey);
  console.log("[BE][getAdrJobStatus]", {jobKey, status: job?.status || 'IDLE'});
  return job || { status: 'IDLE' };
});

resolver.define('publishADR', async (req) => {
  const payload = req.payload || {};
  const issueKey = payload.issueKey || "";
  const jobKey = `adr-job-${issueKey}`;
  console.log("[BE][publishADR] enqueueing job", {jobKey, issueKey, spaceKey: payload?.spaceKey, title: payload?.title, hasPreSynthesizedAdr: Boolean(payload?.adrData)});

  await kvs.set(jobKey, { status: 'PROCESSING', updatedAt: Date.now() });
  await adrQueue.push({ body: {jobType : 'PUBLISH', spaceKey: payload.spaceKey, title: payload.title, issueId: issueKey, adrData: payload.adrData} });
  console.log("[BE][publishADR] enqueued", {jobKey, status: "PROCESSING"});
  return {status: 'PROCESSING'};
});

export async function adrConsumerHandler(event, context) {
  const payload = event.body || {};
  const isAnalyze = payload.jobType === 'ANALYZE';
  const issueKey = String(payload.issueKey || payload.issueId || payload.ticketData?.issueKey || "").trim().toUpperCase();
  const jobKey = isAnalyze ? `adr-analyze-${issueKey}` : `adr-job-${issueKey}`;

  console.log("[CONSUMER][adrConsumerHandler] starts", {jobKey, jobType: payload.jobType || 'PUBLISH'});

  try {
    if(isAnalyze) {
      const result = await runAnalyzeAdrPipeline(payload);
      await kvs.set(jobKey, { status: 'COMPLETED', success: true, ...result });
      console.log("[CONSUMER][adrConsumerHandler] ANALYZE COMPLETED", {jobKey});
    } else {
      const result = await runPublishAdrPipeline(payload);
      await kvs.set(jobKey, { status: 'COMPLETED', success: true, ...result });
      console.log("[CONSUMER][adrConsumerHandler] PUBLISH COMPLETED", {jobKey, pageId: result?.pageId});
    }
  } catch (e) {
    await kvs.set(jobKey, { status: 'FAILED', error: e.message });
    console.error("[CONSUMER][adrConsumerHandler] FAILED", {jobKey, error: e?.message || e});
  }
};


async function runPublishAdrPipeline(payload) {
  const {spaceKey, title, ticketData, issueId, adrData: preSynthesizedAdr} = payload || {};
  console.log("[CONSUMER][runPublishAdrPipeline] Confluence page starts", {spaceKey, title, issueId, hasTicketData: Boolean(ticketData), hasPreSynthesizedAdr: Boolean(preSynthesizedAdr)});
  if(!spaceKey || !title) {
    throw new Error("Missing required spaceKey or title");
  }
  const sourceTicket = ticketData || (issueId ? await fetchJiraIssueDetails(issueId) : null);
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
      body: toPlainText(c?.body !== undefined ? c.body : (c?.bodyText ?? c)),
    }
  });

  const adrData = preSynthesizedAdr || (await synthesizeADR({
    issueKey: normalizedIssueKey,
    summary: normalizedSummary,
    status: normalizedStatus,
    assignee: normalizedAssignee,
    description: normalizedDescription,
    comments: normalizedComments,
  }));

  const finalStorageXhtml = buildADRStorageXHTML(adrData, {
    issueKey: normalizedIssueKey,
    summary: normalizedSummary,
    status: normalizedStatus,
    sourceUrl: sourceTicket.sourceUrl || "",
  });

  const publishResult = await createConfluenceADR(spaceKey, title, finalStorageXhtml)

  console.log("[CONSUMER][runPublishAdrPipeline] Confluence page saved", {pageId: publishResult?.pageId, actionLabel: publishResult?.actionLabel});


  const pageUrl = publishResult?.webUrl || publishResult?.url || "";
  const pageTitle = publishResult?.title || title;
  const isUpdated = publishResult?.actionLabel === "updated";

  const incomingDecision = buildFinalDecisionSignature({
    adr: adrData,
    issueKey: normalizedIssueKey,
    title: pageTitle,
    spaceKey: spaceKey,
    pageId: publishResult?.pageId || null,
    pageUrl
  });

  const projectKey = sourceTicket?.projectKey || sourceTicket?.project?.key || sourceTicket?.fields?.project?.key || (normalizedIssueKey.includes("-") ? normalizedIssueKey.split("-")[0] : "");

  await upsertProjectDecision(projectKey, incomingDecision);

  let jiraCommentPosted = false;

  if(normalizedIssueKey && pageUrl.startsWith("http")) {
    try {
      await linkADRToJiraIssue(normalizedIssueKey, pageTitle, pageUrl, isUpdated);
      jiraCommentPosted = true;
    }catch (e) {
      console.error("Failed to post ADR link comment to Jira: ", e);
    }
  }
  
  console.log("[CONSUMER][runPublishAdrPipeline] done", {pageId: publishResult?.pageId, jiraCommentPosted});

  return {
    ...publishResult,
    jiraCommentPosted,
  };
};

resolver.define("supersedeDecision", async ({payload = {}}) => {
  const projectKey = String(payload.projectKey || "").trim().toUpperCase();
  const targetEntryId = String(payload.targetEntryId || "").trim();
  const supersededByIssueKey = String(payload.supersededByIssueKey || "").trim().toUpperCase();

  if(!projectKey || !targetEntryId || !supersededByIssueKey) {
    return {
      success: false,
      error: "Missing projectKey, targetEntryId or supersededByIssueKey."
    }
  }

  try {
    const updatedList = await markDecisionSuperseded(projectKey, targetEntryId, supersededByIssueKey);
    const updatedEntry = updatedList.find((item) => item.id === targetEntryId) || null;
    return {
      success: true,
      supersededEntry: updatedEntry,
      decisions: updatedList
    }
  } catch (e) {
    return {
      success: false,
      error: e?.message || "Failed to mark decision as superseded."
    }
  }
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