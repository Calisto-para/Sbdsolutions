import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../lib/api";

/* The page an emailed project review link opens. No account, no sign-in: the
   signed token in the address is the only credential, it works once, and it
   expires 30 days after the owner sent it. */
const LIMIT = 600;

export default function WriteReview() {
  const { token = "" } = useParams();
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [stars, setStars] = useState(0);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let live = true;
    api(`/reviews/invite/${encodeURIComponent(token)}`)
      .then((result) => {
        if (live) setState(result);
      })
      .catch((err) => {
        if (live) setError(err.message);
      });
    return () => {
      live = false;
    };
  }, [token]);

  const submit = async (event) => {
    event.preventDefault();
    setError("");
    if (!stars) {
      setError("Choose a star rating from 1 to 5.");
      return;
    }
    setBusy(true);
    try {
      const result = await api(`/reviews/invite/${encodeURIComponent(token)}`, {
        method: "POST",
        body: { stars, text },
      });
      setDone(true);
      setState((current) => ({ ...current, ok: false, message: result.message }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="section">
      <div className="container review-page">
        <p className="hm-eyebrow">Your review</p>

        {!state && !error ? <p>Opening your review link…</p> : null}

        {error && !state ? (
          <>
            <h1>This link cannot be used.</h1>
            <p>{error}</p>
            <p>
              Ask SBD Solutions to send a new review link. <Link to="/contact">Contact us</Link>.
            </p>
          </>
        ) : null}

        {state ? (
          <>
            <h1>{done ? "Thank you" : `Review your ${state.serviceLabel}`}</h1>
            <p className="hm-head-lead">
              Hello {state.firstName}. Write a few honest words about the work. Your review is read by SBD
              Solutions before it appears on the website. Only your first name, the service, the month and
              your words are shown.
            </p>

            {done ? (
              <div className="panel">
                <h2>Your review was sent for approval.</h2>
                <p>Nothing else is needed from you. You can close this page.</p>
              </div>
            ) : !state.ok ? (
              <div className="form-alert form-alert--error">{state.message || "This link cannot be used."}</div>
            ) : (
              <form className="review-form panel" onSubmit={submit}>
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

                <label className="review-field">
                  Your review
                  <textarea
                    rows={6}
                    value={text}
                    maxLength={LIMIT}
                    onChange={(event) => setText(event.target.value)}
                    placeholder="What did we build, and how did it go?"
                    required
                  />
                </label>
                <p className="review-char-count">
                  {text.length} of {LIMIT} characters
                </p>

                {error ? <div className="form-alert form-alert--error">{error}</div> : null}

                <button className="btn btn--primary" type="submit" disabled={busy}>
                  {busy ? "Sending…" : "Send my review"}
                </button>
              </form>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
