/**
 * SubmissionPage — Change Rehearsal submission flow (B02) +
 *                  Rehearsal progress experience wiring (B03) +
 *                  Behavioral Diff navigation wiring (B04).
 *
 * Responsibilities:
 *  - Collect repository, branch, and requirement from the developer.
 *  - POST /api/rehearsals via startRehearsal().
 *  - Hand off to RehearsalProgressView once a run_id is obtained.
 *  - Transition to BehavioralDiffView when the user opens the diff.
 *  - Preserve all submission context (intent, repo, refs) throughout.
 */
import { useState } from "react";
import { isLiveEngine, startRehearsal } from "../services/api";
import { RehearsalProgressView } from "./RehearsalProgressView";
import { BehavioralDiffView } from "./BehavioralDiffView";

const REPO_URL = "https://github.com/bhaveshlakhmani25-ui/CHANGE---REHEARSAL";

/** Two overprinted squares: baseline (blue) and candidate (pink). */
const Mark = () => (
  <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
    <rect x="2" y="2" width="20" height="20" className="mark-a" />
    <rect x="10" y="10" width="20" height="20" className="mark-b" />
  </svg>
);

const Topbar = ({ children }: { children?: React.ReactNode }) => (
  <header className="topbar">
    <a className="wordmark" href="/">
      <Mark />
      <span>Change Rehearsal</span>
    </a>
    {children}
  </header>
);

const VERDICTS = [
  { cls: "verdict-preserved", name: "Preserved", body: "Both builds behave the same. Nothing to review." },
  { cls: "verdict-intentional", name: "Intentional change", body: "Behavior moved, and your stated intent says it should." },
  { cls: "verdict-regression", name: "Regression", body: "Behavior moved and nothing you asked for explains it." },
  { cls: "verdict-potential", name: "Potentially affected", body: "The change touches this path, but no scenario proved it." },
  { cls: "verdict-not-exercised", name: "Not exercised", body: "No scenario reached it. Coverage gap, said out loud." },
];

const STEPS = [
  ["Say what you meant", "Write the intent behind the change in plain words."],
  ["Rehearse both builds", "The same user journeys run on baseline and candidate."],
  ["Read the behavioral diff", "Every protected behavior gets a verdict and a confidence."],
  ["Replay the journey", "Step through the run and see exactly where the takes split."],
  ["Keep the evidence", "Export a JSON capsule a reviewer can check without rerunning."],
];

// ---------------------------------------------------------------------------
// Submission form
// ---------------------------------------------------------------------------

export const SubmissionPage = () => {
  const [intent, setIntent] = useState("");
  const [repo, setRepo] = useState("ShopFlow");
  const [changeSource, setChangeSource] = useState("feature/product-cache");
  const [baseBranch, setBaseBranch] = useState("main");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Once a run is started we store the run_id and the submitted requirement
  // so the progress view can display the developer's original intent.
  const [activeRun, setActiveRun] = useState<{
    runId: string;
    requirement: string;
  } | null>(null);

  // When the user opens the behavioral diff from the progress view.
  const [showDiff, setShowDiff] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!intent.trim()) return;

    setIsSubmitting(true);
    setError(null);

    try {
      const response = await startRehearsal({
        repo_path: repo,
        base_ref: baseBranch,
        candidate_ref: changeSource,
        requirement: intent,
      });

      // Preserve the developer's requirement text alongside the run_id so
      // RehearsalProgressView can display it throughout the lifecycle.
      setActiveRun({ runId: response.run_id, requirement: intent });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : "An unexpected error occurred during submission.";
      setError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetry = () => {
    setError(null);
  };

  const handleNewRehearsal = () => {
    setActiveRun(null);
    setShowDiff(false);
    setIntent("");
    setError(null);
  };

  const handleOpenDiff = () => {
    setShowDiff(true);
  };

  const isFormValid =
    intent.trim().length > 0 &&
    repo.trim().length > 0 &&
    baseBranch.trim().length > 0;

  const fillDemoIntent = () =>
    setIntent("Add caching to Product API to improve response time.");

  // -------------------------------------------------------------------------
  // Rehearsal flow — progress, then behavioral diff
  // -------------------------------------------------------------------------

  if (activeRun) {
    return (
      <div className="app-shell">
        <Topbar>
          <span className="topbar-note">
            {isLiveEngine ? "Live engine · real ShopFlow builds" : "Demo engine · simulated ShopFlow run"}
          </span>
        </Topbar>
        <main className="app-main">
          {showDiff ? (
            <BehavioralDiffView
              runId={activeRun.runId}
              requirement={activeRun.requirement}
              onNewRehearsal={handleNewRehearsal}
            />
          ) : (
            <RehearsalProgressView
              runId={activeRun.runId}
              requirement={activeRun.requirement}
              onNewRehearsal={handleNewRehearsal}
              onOpenDiff={handleOpenDiff}
            />
          )}
        </main>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // Landing + submission form
  // -------------------------------------------------------------------------

  return (
    <div className="landing">
      <Topbar>
        <nav className="topbar-nav" aria-label="Primary">
          <a href="#how">How it works</a>
          <a href="#verdicts">Verdicts</a>
          <a href={REPO_URL} target="_blank" rel="noreferrer">GitHub</a>
          <a className="topbar-cta" href="#rehearsal-form">Run the demo</a>
        </nav>
      </Topbar>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <h1 className="hero-title">
              Don&rsquo;t just review the diff. <mark>Rehearse</mark> the behavior.
            </h1>
            <p className="hero-lede">
              Change Rehearsal runs the same user journeys on your base branch and on your
              change, then tells you what actually behaves differently, step by step.
            </p>
            <div className="hero-ctas">
              <a className="btn btn-primary btn-lg" href="#rehearsal-form">Start a rehearsal</a>
              <a className="btn btn-ghost btn-lg" href="#how">How it works</a>
            </div>
          </div>

          <figure className="takes" aria-label="Example: the same journey step on two builds">
            <div className="take take-baseline">
              <div className="take-head">
                <span>Baseline</span>
                <code>main</code>
              </div>
              <div className="take-step">Step 03 · Read inventory</div>
              <code className="take-call">GET /products/product-99</code>
              <pre className="take-payload">{`{ "name": "Widget",\n  "stock": `}<b>1</b>{` }`}</pre>
            </div>
            <div className="take take-candidate">
              <div className="take-head">
                <span>Candidate</span>
                <code>feature/product-cache</code>
              </div>
              <div className="take-step">Step 03 · Read inventory</div>
              <code className="take-call">GET /products/product-99</code>
              <pre className="take-payload">{`{ "name": "Widget",\n  "stock": `}<b>3</b>{` }`}</pre>
              <div className="stamp stamp-regression" aria-hidden="true">Regression</div>
            </div>
            <figcaption>
              Same journey, two builds. The new cache never invalidates on write, so checkout
              sells stock that is gone.
            </figcaption>
          </figure>
        </section>

        <section className="contrast" aria-label="Diff review compared with behavioral rehearsal">
          <div className="contrast-col">
            <h2>A code diff tells you</h2>
            <pre className="contrast-code"><span className="del">-  cache.ttl = 0</span>{"\n"}<span className="add">+  cache.ttl = 300</span></pre>
          </div>
          <div className="contrast-arrow" aria-hidden="true">
            <svg viewBox="0 0 48 24"><path d="M0 12h40M30 2l12 10-12 10" /></svg>
          </div>
          <div className="contrast-col contrast-col-loud">
            <h2>A rehearsal tells you</h2>
            <p>
              After an inventory update, <strong>Read Inventory</strong> returns stale stock.
              Checkout is exposed. Invalidate the cache on write.
            </p>
          </div>
        </section>

        <section className="how" id="how">
          <h2 className="section-title">How a rehearsal runs</h2>
          <ol className="steps">
            {STEPS.map(([title, body]) => (
              <li key={title} className="step">
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="verdicts" id="verdicts">
          <h2 className="section-title">Every behavior gets one of five verdicts</h2>
          <ul className="verdict-grid">
            {VERDICTS.map((v) => (
              <li key={v.name} className="verdict-card">
                <span className={`diff-verdict-badge ${v.cls}`}>{v.name}</span>
                <p>{v.body}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="run" id="rehearsal-form">
          <div className="run-copy">
            <h2 className="section-title">Run a rehearsal</h2>
            <p>
              {isLiveEngine
                ? "Connected to a live engine: both branches of the ShopFlow demo repo are checked out, started and compared for real."
                : "This deployment uses a simulated engine with the ShopFlow demo repository. Run the engine locally to rehearse real builds."}
            </p>
            <button type="button" className="btn btn-ghost" onClick={fillDemoIntent}>
              Use the demo intent
            </button>
          </div>

          <div className="submission-form-container">
            {error && (
              <div className="error-banner" role="alert">
                <div>
                  <strong>Submission failed</strong>
                  <div>{error}</div>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleRetry}>
                  Retry
                </button>
              </div>
            )}

            <form onSubmit={handleSubmit} className="premium-form">
              <div className="form-group intent-field">
                <label htmlFor="intent">What were you trying to change?</label>
                <span className="description" id="intent-help">
                  The requirement or intent behind your code change. Verdicts are judged against it.
                </span>
                <textarea
                  id="intent"
                  aria-describedby="intent-help"
                  value={intent}
                  onChange={(e) => setIntent(e.target.value)}
                  placeholder="e.g. Add caching to Product API to improve response time."
                />
              </div>

              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="repo">Repository</label>
                  <input
                    type="text"
                    id="repo"
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="changeSource">Change Source (candidate branch)</label>
                  <select
                    id="changeSource"
                    value={changeSource}
                    onChange={(e) => setChangeSource(e.target.value)}
                  >
                    <option value="feature/product-cache">
                      feature/product-cache — adds a product cache
                    </option>
                    <option value="refactor/route-helpers">
                      refactor/route-helpers — no behavior change
                    </option>
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor="baseBranch">Base Branch</label>
                  <input
                    type="text"
                    id="baseBranch"
                    value={baseBranch}
                    onChange={(e) => setBaseBranch(e.target.value)}
                  />
                </div>
              </div>

              <div className="actions">
                <button
                  type="submit"
                  className="btn btn-primary btn-lg submit-btn"
                  disabled={!isFormValid || isSubmitting}
                >
                  {isSubmitting ? (
                    <>
                      <span className="spinner" aria-hidden="true" />
                      Starting…
                    </>
                  ) : (
                    "Start Rehearsal"
                  )}
                </button>
                {!intent.trim() && (
                  <span className="actions-hint">Describe the change to enable the run.</span>
                )}
              </div>
            </form>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="footer-brand">
          <Mark />
          <p>
            <strong>Change Rehearsal</strong> — built for the IBM Bob hackathon by Bhavesh,
            Reuben and Tashvi.
          </p>
        </div>
        <nav className="footer-links" aria-label="Footer">
          <a href={REPO_URL} target="_blank" rel="noreferrer">Source on GitHub</a>
          <a href={`${REPO_URL}#readme`} target="_blank" rel="noreferrer">README</a>
          <a href="#rehearsal-form">Run the demo</a>
        </nav>
      </footer>
    </div>
  );
};
