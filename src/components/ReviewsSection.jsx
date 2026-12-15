import { Link } from "react-router-dom";
import { useApprovedReviews } from "../lib/reviews";

/* Stars exactly as the customer chose them. No rating exists that the customer
   did not pick, so an empty value is never drawn. */
export function Stars({ value, label = true }) {
  const stars = Math.max(0, Math.min(5, Number(value) || 0));
  return (
    <span className="review-stars" aria-label={label ? `${stars} out of 5 stars` : undefined}>
      {[1, 2, 3, 4, 5].map((position) => (
        <span key={position} className={position <= stars ? "is-on" : ""} aria-hidden="true">
          ★
        </span>
      ))}
    </span>
  );
}

/* The public review cards. Only approved reviews arrive from the server, and
   only the first name, the plan or service, the month and the words are shown.
   With nothing approved the whole block renders nothing at all. */
export default function ReviewsSection({ data, showLink = false, heading = "What our customers say" }) {
  /* The page can pass the reviews it already loaded; the hook is still called
     every time so the hook order never changes. */
  const loaded = useApprovedReviews();
  const approved = data || loaded;
  if (!approved || !approved.count) return null;

  return (
    <div className="reviews">
      <div className="hm-head">
        <div>
          <p className="hm-eyebrow">Customer reviews</p>
          <h2>{heading}</h2>
        </div>
        <div className="reviews-score">
          <strong>{approved.average.toFixed(1)}</strong>
          <span className="reviews-score-stars">
            <Stars value={Math.round(approved.average)} label={false} />
          </span>
          {/* The review count is hidden on purpose for now so visitors do not
              see how few reviews there are. Show it again later by adding
              back the reviews-score-count span with approved.count here. */}
        </div>
      </div>

      <ul className="reviews-grid">
        {approved.reviews.map((review) => (
          <li className="review-card" key={review.id}>
            <Stars value={review.stars} />
            <p className="review-text">{review.text}</p>
            <p className="review-meta">
              <strong>{review.firstName}</strong>
              <span>{review.serviceLabel}</span>
              <span>{review.month}</span>
            </p>
          </li>
        ))}
      </ul>

      {showLink ? (
        <p className="reviews-more">
          <Link className="hm-link" to="/reviews">
            Read all customer reviews
          </Link>
        </p>
      ) : null}
    </div>
  );
}
