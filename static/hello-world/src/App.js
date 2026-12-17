import { useEffect, useState } from "react";
import { view, invoke, router } from "@forge/bridge";
import "./App.css";

function extractText(node) {
 if(!node) return "";
 if(typeof node === "string") return node;
 if(Array.isArray(node)) return node.map(extractText).join("");
 if(node.text) return node.text;
 if(node.content) return node.content.map(extractText).join("\n");
 return "";
}

function App() {
  const [issueKey, setIssueKey] = useState("");
  const [ticketData, setTicketData] = useState(null);
  const [spaces, setSpaces] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const [selectedSpaceKey, setSelectedSpaceKey] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState(null);
  const [publishError, setPublishError] = useState("");

  const [showConflict, setShowConflict] = useState(false);
  const [supersedingId, setSupersedingId] = useState(null);
  const [supersededIds, setSupersededIds] = useState([]);
  const [supersedeError, setSupersedeError] = useState("");

  const [pendingDraft, setPendingDraft] = useState(null);


  useEffect(() => {
    let isMounted = true;
    async function init() {
      try {
        const context = await view.getContext();
        if(!isMounted) return;
        setIssueKey(context?.extension?.issue?.key || "");
      }catch(e) {
        if(!isMounted) return;
        setError(typeof e === "string" ? e : e?.message || "Failed to load jira issue context.");
      }
    }
    init();
    return () => {
      isMounted= false;
    }
  }, []);

  const handleLoad = async () => {
    if(!issueKey) return;
    setError("");
    setLoading(true);
    try {
      const [issueRes, spacesRes] = await Promise.all([
        invoke("getJiraIssueDetails", {issueId: issueKey}),
        invoke("getConfluenceSpaces"),
      ]);
      setTicketData(issueRes || null);
      setSpaces(Array.isArray(spacesRes) ? spacesRes : spacesRes?.results || []);
      setSelectedSpaceKey("");
      setPublishResult(null);
      setPublishError("");
    }catch(e) {
      setError(typeof e === "string" ? e : e?.message || "Failed to load ticket details and Spaces.");
    }finally {
      setLoading(false);
    }
  }

  const escapeXml = (value) =>
    String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");

  const handlePublish = async () => {
    if (!ticketData || !issueKey || !selectedSpaceKey) return;
    setPublishError("");
    setPublishResult(null);
    setPublishing(true);
    setPendingDraft(null);
    setShowConflict(false);
    setSupersededIds([]);
    setSupersedeError("");
    try {
      const summary = extractText(ticketData.summary) || "Untitled Decision";
      const description = extractText(ticketData.description) || "No description provided.";
      const comments = Array.isArray(ticketData.comments) && ticketData.comments.length > 0
        ? ticketData.comments.map((comment, idx) => ({
          author: comment?.author?.displayName || comment?.author || `Comment ${idx + 1}`,
          created: comment.created || "",
          body: extractText(comment?.body || comment?.bodyText || comment?.text || comment) || "",
        }))
        : [];
      const title = `ADR: ${issueKey} - ${summary}`;
      const normalizedTicketData = {
        issueKey,
        summary: summary,
        status: ticketData.status || "Unknown",
        assignee: ticketData.assignee || "Unassigned",
        description: description,
        comments: comments,
        sourceUrl: ticketData.sourceUrl || ticketData.url || "",
      };

      const enqueueRes = await invoke("analyzeADR", {
        issueKey,
        spaceKey: selectedSpaceKey,
        title,
        ticketData: normalizedTicketData,
        issueId: issueKey,
      });


      if(enqueueRes?.success === false) {
        setPublishError(
          typeof enqueueRes.error === "string" ? enqueueRes.error : extractText(enqueueRes.error) || "Failed to analyze ADR."
        );
        return;
      }
      const analysis = enqueueRes?.status === 'PROCESSING' ? await pollAdrStatus(issueKey, "ANALYZE") : enqueueRes;
      if(analysis?.success === false) {
        setPublishError(typeof analysis.error === 'string' ? analysis.error : extractText(analysis.error) || "Failed to analyze ADR.");
        return;
      }
      const detectedConflicts = analysis?.conflictResult?.conflicts || [];
      if(detectedConflicts.length > 0) {
        setPendingDraft({
          normalizedTicketData,
          title,
          adrData: analysis.adrData,
          conflicts: detectedConflicts,
        });
        setShowConflict(true);
        return;
      }
      await runPublish(normalizedTicketData, title, analysis?.adrData || null);
    } catch (e) {
      setPublishError(typeof e === "string" ? e : e?.message || "Failed to publish ADR to Confluence.");
    }finally {
      setPublishing(false);
    }
  }

  const pollAdrStatus = async (targetIssueKey, jobType = 'PUBLISH') => {
    const maxAttempts = 60;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise((res) => setTimeout(res, 2500));
      const latest = await invoke("getAdrJobStatus", { issueKey: targetIssueKey, jobType});
      if(latest?.status === 'COMPLETED') {
        return latest;
      }
      if(latest?.status === 'FAILED') {
        return { success: false, error: latest?.error || (jobType === 'ANALYZE' ? "Failed to analyze ADR." : "Failed to publish ADR to Confluence.")};
      }
    }
    return { success: false, error: jobType === 'ANALYZE' ? "ADR analysis is still running-check back in a moment." : "ADR generation is still running-check Confluence in a moment."};
  }

  const runPublish = async (normalizedTicketData, title, adrData = null) => {
    let res = await invoke("publishADR", {
      issueKey,
      spaceKey: selectedSpaceKey,
      title,
      ticketData: normalizedTicketData,
      issueId: issueKey,
      adrData,
    });

    if (res?.status === "PROCESSING") {
      res = await pollAdrStatus(issueKey, "PUBLISH");
    }

    if (res?.success) {
      setPublishResult(res);
      setPendingDraft(null);
      setShowConflict(false);
    } else {
      setPublishError(
        typeof res?.error === "string"
          ? res.error
          : extractText(res?.error) || "Failed to publish ADR to Confluence."
      );
    }
  };


  const handleSupersede = async (conflict) => {
    const projectKey =
     ticketData?.projectKey ||
     ticketData?.project?.key || 
     ticketData?.fields?.project?.key || 
     (issueKey?.includes("-") ? issueKey.split("-")[0] : "")
    ;

    setSupersedeError("");
    setSupersedingId(conflict.id);
    try {
      const res = await invoke("supersedeDecision", {
        projectKey,
        targetEntryId: conflict.id,
        supersededByIssueKey: publishResult?.issueKey || issueKey
      });
      if(!res.success) {
        setSupersedeError(res?.error || "Could not mark decision as superseded.");
        return;
      }
      setSupersededIds((prev) => [...prev, conflict.id]);
    }catch(e) {
      setSupersedeError(e?.message || "Unexpected error while superseding.");
    }finally {
      setSupersedingId(null);
    }
  }
  
  return (
    <div className="dv-app">
      <header className="dv-header">
        <h3 className="dv-title">DecisionVault AI</h3>
        <p className="dv-ticket-meta">
          Active Ticket: <strong className="dv-ticket-badge">{issueKey || "Detecting..."} </strong>
        </p>
      </header>

      <div className="dv-toolbar">
        <button className="dv-btn dv-btn-secondary" onClick={handleLoad} disabled={loading || !issueKey}>
          {loading ? "Loading..." : "Load Ticket & Spaces"}
        </button>

        {error && <p className="dv-banner dv-banner-error">{error}</p>}

        {ticketData && (
          <div className="dv-card dv-ticket-context">
            <div className="dv-context-block">
              <h4 className="dv-section-label">Summary</h4>
              <p className="dv-summary-text">{ticketData.summary || "No summary available"}</p>
            </div>

            <div className="dv-context-block">
              <h4 className="dv-section-label">Description</h4>
              <p className="dv-description-text">{extractText(ticketData.description) || "No description provided."}</p>
            </div>

            <div className="dv-context-block">
              <h4 className="dv-section-label">Comments ({Array.isArray(ticketData.comments) ? ticketData.comments.length : 0})</h4>

              {Array.isArray(ticketData.comments) && ticketData.comments.length > 0 ? (
                <div className="dv-comments-list">
                  {ticketData.comments.map((comment, idx) => (
                    <div key={comment.id || idx} className="dv-comment-item">
                      <strong className="dv-comment-auther">
                        {comment.author?.displayName || comment.author || `comment ${idx + 1}`}:
                      </strong>
                      <p className="dv-comment-body">
                        {extractText(comment.body || comment.text || comment)}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="dv-empty-text">No comments on this ticket yet.</p>
              )}
            </div>

            {spaces.length > 0 && (
              <div className="dv-card dv-spaces-card">
                <h4 className="dv-section-label">
                  Confluence Spaces ({spaces.length})
                </h4>
                <ul className="dv-spaces-list">
                  {spaces.map((space) => (
                    <li key={space.id} className="dv-space-chip">
                      {space.name} ({space.key})
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {spaces.length > 0 && (
        <div className="dv-card dv-publish-card">
          <div className="dv-field-group">
            <label htmlFor="confluence-space-select" className="dv-field-label">Target Confluence Space</label>
            <select
              id="confluence-space-select"
              value={selectedSpaceKey}
              className="dv-select"
              onChange={(e) => {
                setSelectedSpaceKey(e.target.value);
                setPublishResult(null);
                setPublishError("");
              }}
            >
              <option value="">-- Select a Confluence Space --</option>
                {spaces.map((space) => (
                  <option key={space.id || space.key} value={space.key}>
                    {space.name} ({space.key})
                  </option>
                ))}
            </select>
          </div>
          <button
            type="button"
            disabled={!selectedSpaceKey || !ticketData || publishing}
            onClick={handlePublish}
            className="dv-btn dv-btn-primary dv-btn-full"
          >
            {publishing ? "Publishing ADR..." : "Generate & Publish ADR"}
          </button>
        </div>
      )}
        {publishError && (
          <div>
            <p className="dv-banner dv-banner-error dv-publish-error-banner">{publishError}</p>
          </div>
        )}
        {publishResult && (
          <div className="dv-card dv-result-card">
            <p className="dv-result-title">ADR Published: {publishResult.title}</p>
            {publishResult.webUrl && (
              <a
                href={publishResult.webUrl}
                className="dv-btn dv-btn-secondary dv-result-link"
                onClick={(e) => {
                  e.preventDefault();
                  router.open(publishResult.webUrl)
                }}
              >
                Open in Confluence
              </a>
            )}
          </div>
        )}

        {showConflict && pendingDraft && pendingDraft.conflicts.length > 0 && (
          <div className="dv-card dv-conflict-card">
            <div className="dv-conflict-header">
              <h4 className="dv-conflict-title">Potential Decision Conflict ({pendingDraft.conflicts.length})</h4>
              <p className="dv-conflict-subtitle">
                Publishing <strong className="dv-conflict-draft-title">{pendingDraft.title}</strong> may conflict with existing decisions.
              </p>
            </div>

            {supersedeError && <p className="dv-banner dv-banner-error">{supersedeError}</p>}

            {pendingDraft.conflicts.map((conflict, idx) => {
              const conflictId = conflict.id || conflict.existingDecisionId;
              const isSuperseded = supersededIds.includes(conflictId);
              const isSuperseding = supersedingId === conflictId;

              return (
                <div key={conflictId || idx} className="div-conflict-item">
                  <strong className="div-conflict-item-title">
                    {conflict.title || conflict.existingIssueKey || conflict.issueKey || "Past Decision"}
                  </strong>
                  {conflict.reason && <p className="dv-conflict-reason">{conflict.reason}</p>}
                  <button
                    type="button"
                    disabled={isSuperseded || isSuperseding}
                    className={`dv-btn dv-btn-secondary${isSuperseded ? " dv-btn-superseded" : ""}`}
                    onClick={() => handleSupersede({ ...conflict, id: conflictId })}
                  >
                    {isSuperseded ? "Superseded ✓" : isSuperseding ? "Superseding..." : "Supersede"}
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              disabled={publishing}
              className="dv-btn dv-btn-warning"
              onClick={async () => {
                setPublishing(true);
                setPublishError("");
                try {
                  await runPublish(pendingDraft.normalizedTicketData, pendingDraft.title, pendingDraft.adrData);
                } catch (e) {
                  setPublishError(
                    typeof e === "string" ? e : e?.message || "Failed to publish ADR."
                  );
                } finally {
                  setPublishing(false);
                }
              }}
            >
              {publishing ? "Publishing..." : "Publish Anyway"}
            </button>

            <button
              type="button"
              disabled={publishing}
              className="dv-btn dv-btn-secondary"
              onClick={() => {
                setPendingDraft(null);
                setShowConflict(false);
              }}
            >
              Cancel
            </button>
        </div>
      )}

      <footer className="dv-footer">
        <span className="dv-footer-brand">DecisionVault AI</span>
        <span className="dv-footer-note">Jira &rarr; Confluence ADR Governance</span>
      </footer>
    </div>
  );
}

export default App;