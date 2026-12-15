import { useApprovedReviews } from "../lib/reviews";
import ReviewsSection from "../components/ReviewsSection";

/* The public reviews page. It shows only approved reviews, and the list block
   is absent until at least one review is approved. Structured data is built
   from those same approved reviews, so it can never describe a review the
   visitor cannot see. */
export default function Reviews() {
  const data = useApprovedReviews();
  const hasReviews = Boolean(data?.count);

  const structuredData =
    hasReviews && data
      ? {
          "@context": "https://schema.org",
          "@type": "Organization",
          name: "SBD Solutions",
          aggregateRating: {
            "@type": "AggregateRating",
            ratingValue: data.average,
            reviewCount: data.count,
            bestRating: 5,
            worstRating: 1,
          },
          review: data.reviews.slice(0, 20).map((review) => ({
            "@type": "Review",
            author: { "@type": "Person", name: review.firstName },
            name: `${review.serviceLabel} review`,
            reviewBody: review.text,
            reviewRating: {
              "@type": "Rating",
              ratingValue: review.stars,
              bestRating: 5,
              worstRating: 1,
            },
          })),
        }
      : null;

  return (
    <div className="hm">
      <section className="hm-hero">
        <div className="container">
          <div className="hm-hero-copy">
            <span className="hm-pill">
              <span className="hm-pill-dot" /> Customer reviews
            </span>
            <h1>Reviews from paying customers.</h1>
            <p className="hm-lead">
              Every review on this page comes from a customer who paid SBD Solutions and wrote the review
              themselves. We publish the first name, the plan or service, the month and the words only. No
              email address, phone number or other private detail is shown, and nothing is written or
              changed for a customer.
            </p>
          </div>
        </div>
      </section>

      <section className="hm-section">
        <div className="container">
          {hasReviews ? (
            <ReviewsSection data={data} heading="All approved reviews" />
          ) : (
            <div className="hm-panel-card review-info">
              <h2>No reviews are published yet.</h2>
              <p>
                Reviews appear here after a paying customer writes one and SBD Solutions approves it. We
                do not show test reviews, sample reviews or reviews from anyone who did not pay.
              </p>
            </div>
          )}
        </div>
      </section>

      <section className="hm-section hm-section--tint">
        <div className="container">
          <div className="hm-head">
            <div>
              <h2>How a review gets here</h2>
            </div>
          </div>
          <div className="hm-panel-card review-info">
            <p>
              A customer with a paid plan writes a review in their dashboard. A customer who bought a
              project receives a private link by email once the project is paid and complete. The link
              works once and expires after 30 days, and the customer does not need an account.
            </p>
            <p>
              Each customer may hold one review. They can edit it later, and an edit goes back to approval.
              SBD Solutions reads every review by hand, and can hide a published review if it must.
            </p>
          </div>
        </div>
      </section>

      {structuredData ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
        />
      ) : null}
    </div>
  );
}
