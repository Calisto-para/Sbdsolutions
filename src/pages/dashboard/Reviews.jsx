import { useEffect, useId, useState } from "react";
import { api } from "../../lib/api";

const LIMIT = 600;
const STATUS_TEXT = {
  pending: "Waiting for SBD Solutions to approve it.",
  approved: "Published on the website.",
  hidden: "Hidden by SBD Solutions. It is not shown on the website.",
};

/* The review card forms: stars 1-5 and a short text, capped at 600 characters.
   One review per customer. Editing sends the review back to approval. */
function ReviewForm({ initial, onSaved, onCancel }) {
  const [stars, setStars] = useState(initial?.stars || 0);
  const [text, setText] = useState(initial?.text || "");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const textId = useId();

  const submit = async (event) => {
    event.preventDefault();
    setError("");
    setNotice("");
    if (!stars) {
      setError("Choose a star rating from 1 to 5.");
      return;
    }
    setBusy(true);
    try {
      const result = await api(initial ? "/reviews/mine" : "/reviews", {
        method: initial ? "PATCH" : "POST",
        body: { stars, text },
      });
      setNotice(result.message);
      if (onSaved) onSaved(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="review-form" onSubmit={submit}>
      <fieldset className="review-stars-field">
        <legend>How many stars?</legend>
        <div className="review-stars-input" role="radiogroup" aria-label="Star rating from 1 to 5">
          {[1, 2, 3, 4, 5].map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={stars === value}
              aria-label={`${value} star${value === 1 ? "" : "s"}`}
              className={value <= stars ? "is-on" : ""}
              onClick={() => setStars(value)}
            >
              ★
            </button>
          ))}
        </div>
        <p className="review-char-count">{stars ? `${stars} of 5 stars` : "No stars chosen yet"}</p>
      </fieldset>

      <div className="field">
        <label htmlFor={textId}>Your review</label>
        <textarea
          id={textId}
          rows={5}
          value={text}
          maxLength={LIMIT}
          onChange={(event) => setText(event.target.value)}
          placeholder="What did you buy, and how did it go?"
          required
        />
        <p className="review-char-count">
          {text.length} of {LIMIT} characters
        </p>
      </div>

      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      <div className="form-actions">
        <button className="btn btn--primary" type="submit" disabled={busy}>
          {busy ? "Saving…" : initial ? "Save changes" : "Send my review"}
        </button>
        {onCancel ? (
          <button type="button" className="btn btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

/* The dashboard card. It only appears for a customer with a verified payment,
   and it says plainly what will be published. */
export function ReviewCard({ onNavigate }) {
  const [state, setState] = useState(null);

  useEffect(() => {
    let live = true;
    api("/reviews/mine")
      .then((data) => {
        if (live) setState(data);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (!state || !state.eligible) return null;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Your review</h2>
        <p>
          {state.review
            ? `You wrote a ${state.review.stars}-star review for ${state.review.serviceLabel}. ${STATUS_TEXT[state.review.status] || ""}`
            : `You bought ${state.serviceLabel}. Tell other businesses how it went. SBD Solutions approves each review before it is shown.`}
        </p>
      </div>
      <div className="dash-actions">
        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={() => onNavigate?.({ tab: "reviews" })}
        >
          {state.review ? "Open my review" : "Write a review"}
        </button>
      </div>
    </section>
  );
}

export default function Reviews({ onNavigate }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);

  const load = () =>
    api("/reviews/mine")
      .then(setState)
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
  }, []);

  if (error) return <div className="form-alert form-alert--error">{error}</div>;
  if (!state) return <div className="dash-loading">Loading your review…</div>;

  if (!state.eligible) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2>Reviews</h2>
          <p>{state.reason}</p>
        </div>
        <div className="dash-actions">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => onNavigate?.({ tab: "subscriptions" })}>
            See plans
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="dash-stack">
      <section className="panel">
        <div className="panel-head">
          <h2>{state.review ? "Your review" : "Write a review"}</h2>
          <p>
            {state.review
              ? `You bought ${state.review.serviceLabel}. ${STATUS_TEXT[state.review.status] || ""} You can edit it once; an edited review goes back to approval.`
              : `You bought ${state.serviceLabel}. Choose 1 to 5 stars and write a short review. SBD Solutions reads it before it appears on the website.`}
          </p>
        </div>

        {state.review && !editing ? (
          <>
            <div className="review-preview">
              <p className="review-meta">
                <strong>{state.review.stars} of 5 stars</strong>
                <span>{state.review.serviceLabel}</span>
                <span>{STATUS_TEXT[state.review.status]}</span>
              </p>
              <p className="review-text">{state.review.text}</p>
            </div>
            <div className="dash-actions">
              <button type="button" className="btn btn--primary btn--sm" onClick={() => setEditing(true)}>
                Edit my review
              </button>
            </div>
          </>
        ) : (
          <ReviewForm
            initial={state.review || null}
            onCancel={state.review ? () => setEditing(false) : undefined}
            onSaved={() => {
              setEditing(false);
              load();
            }}
          />
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>What is shown in public</h2>
        </div>
        <p>
          Your first name, the plan or service you bought, the month and your words. Never your email
          address, phone number, business details or surname. Only reviews approved by SBD Solutions are
          shown, and a published review can be hidden again.
        </p>
      </section>
    </div>
  );
}
