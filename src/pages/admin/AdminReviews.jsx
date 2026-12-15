import { useEffect, useState } from "react";
import { api } from "../../lib/api";

const when = (value) => (value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");

const Stars = ({ value }) => (
  <span className="review-stars" aria-label={`${value} out of 5 stars`}>
    {[1, 2, 3, 4, 5].map((position) => (
      <span key={position} className={position <= value ? "is-on" : ""} aria-hidden="true">
        ★
      </span>
    ))}
  </span>
);

function ReviewItem({ review, onApprove, onHide, busy }) {
  return (
    <li className="review-card">
      <div className="review-admin-head">
        <div>
          <strong>{review.fullName}</strong>
          <span className="admin-stat-note">{review.serviceLabel}</span>
        </div>
        <Stars value={review.stars} />
      </div>
      <p className="review-text">{review.text}</p>
      <p className="review-meta">
        <span>Written {when(review.reviewedAt)}</span>
        <span>{review.source === "email_link" ? "Emailed project link" : "Customer dashboard"}</span>
        {review.approvedAt ? <span>Approved {when(review.approvedAt)}</span> : null}
      </p>
      <div className="dash-actions">
        {review.status !== "approved" ? (
          <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => onApprove(review.id)}>
            Approve
          </button>
        ) : null}
        {review.status !== "hidden" ? (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => onHide(review.id)}>
            Hide
          </button>
        ) : null}
      </div>
    </li>
  );
}

/* Reviews approved by hand. Pending first, then published, then hidden. */
export default function AdminReviews() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () =>
    api("/admin/reviews")
      .then(setData)
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
  }, []);

  const act = async (id, action) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api(`/admin/reviews/${id}/${action}`, { method: "POST" });
      setNotice(result.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="dash-loading">Loading reviews…</div>;

  return (
    <div className="dash-stack">
      {error ? <div className="form-alert form-alert--error">{error}</div> : null}
      {notice ? <div className="form-alert form-alert--ok">{notice}</div> : null}

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Waiting for approval</h2>
            <p>Nothing here is on the website yet. Approve a review to publish it, or hide it to leave it out.</p>
          </div>
          <span className="admin-pill admin-pill--admin">{data.pending.length} pending</span>
        </div>
        {data.pending.length ? (
          <ul className="review-admin-list">
            {data.pending.map((review) => (
              <ReviewItem
                key={review.id}
                review={review}
                busy={busy}
                onApprove={(id) => act(id, "approve")}
                onHide={(id) => act(id, "hide")}
              />
            ))}
          </ul>
        ) : (
          <div className="empty">No reviews are waiting for approval.</div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head panel-head--row">
          <div>
            <h2>Published reviews</h2>
            <p>These reviews are shown on the home page and the reviews page.</p>
          </div>
          <span className="admin-pill">{data.published.length} published</span>
        </div>
        {data.published.length ? (
          <ul className="review-admin-list">
            {data.published.map((review) => (
              <ReviewItem
                key={review.id}
                review={review}
                busy={busy}
                onApprove={(id) => act(id, "approve")}
                onHide={(id) => act(id, "hide")}
              />
            ))}
          </ul>
        ) : (
          <div className="empty">No review is published yet.</div>
        )}
      </section>

      {data.hidden.length ? (
        <section className="panel">
          <div className="panel-head">
            <h2>Hidden reviews</h2>
            <p>Hidden reviews are not shown on the website. Approve one to publish it again.</p>
          </div>
          <ul className="review-admin-list">
            {data.hidden.map((review) => (
              <ReviewItem
                key={review.id}
                review={review}
                busy={busy}
                onApprove={(id) => act(id, "approve")}
                onHide={(id) => act(id, "hide")}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel-head">
          <h2>Sending a review link to a project customer</h2>
          <p>
            Open Project enquiries, choose a project marked Paid and Completed, then press “Email review
            link”. The customer gets one link, needs no account, and has 30 days to use it. The link works
            once.
          </p>
        </div>
      </section>
    </div>
  );
}
