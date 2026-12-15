/* Customer reviews.

   Phase A (this process, throwaway PGlite database) checks the rules:
     - only a customer with a verified paid payment may review;
     - one review per customer, enforced by the database;
     - a review stays pending until an operator approves it;
     - a hidden review is not public;
     - editing sends an approved review back to pending;
     - the emailed project link works once and expires;
     - the admin alert is written for a new review.

   Phase B (real server, same database) checks the HTTP paths and sessions:
     unpaid refused, paid allowed, no duplicate, pending stays private, approve
     publishes, hide removes, validation and the public submit rate limit.

   Real email delivery is not claimed here: no mail provider is configured, so
   the test confirms the invite row, the token and the admin alert instead.
*/
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dbDir = `/tmp/sbd-reviews-test-${Date.now()}`;
process.env.PGLITE_DIR = dbDir;
process.env.NODE_ENV = "development";
process.env.SESSION_SECRET = "reviews-test-secret-0123456789abcdef";
process.env.APP_URL = "http://127.0.0.1:3193";
process.env.ADMIN_EMAILS = "";
process.env.PROJECT_ENQUIRY_EMAIL = "";
process.env.BREVO_API_KEY = "";
process.env.BRAVO_API_KEY = "";
process.env.RESEND_API_KEY = "";
process.env.SMTP_HOST = "";
process.env.WEBSITE_SYNC_SCHEDULER = "false";

let failures = 0;
const check = (label, condition, detail = "") => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
};

const { one, query, closeDb } = await import("../server/db.js");
const reviews = await import("../server/reviews.js");

const schema = fs.readFileSync("server/schema.sql", "utf8");
for (const statement of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
  await query(statement);
}

const stamp = Date.now();
const mkUser = async (name, email, role = "client") =>
  one(
    `insert into users (full_name, email, password_hash, role, email_verified_at)
     values ($1, $2, 'x', $3, now()) returning *`,
    [name, email, role]
  );

const admin = await mkUser("Owner Admin", `owner-${stamp}@example.com`, "admin");
const paid = await mkUser("Amara Okafor", `amara-${stamp}@example.com`);
const unpaid = await mkUser("Bode Adeyemi", `bode-${stamp}@example.com`);

await one(
  `insert into payments (user_id, plan_id, amount, currency, status, method, verified_at)
   values ($1, 'professional', 35, 'USD', 'paid', 'offline', now())`,
  [paid.id]
);

const mkProject = async (name, email, { paid: isPaid, complete }) =>
  one(
    `insert into project_enquiries
       (full_name, email, phone, service, currency, description, status, payment_status)
     values ($1, $2, '08000000000', 'business-website', 'USD', 'A business website build.', $3, $4)
     returning *`,
    [name, email, complete ? "Completed" : "Approved", isPaid ? "Paid" : "Unpaid"]
  );

const projectReady = await mkProject("Chidi Nwosu", `chidi-${stamp}@example.com`, {
  paid: true,
  complete: true,
});
const projectUnpaid = await mkProject("Dayo Balogun", `dayo-${stamp}@example.com`, {
  paid: false,
  complete: true,
});

/* ---------- Phase A: the rules ---------- */

try {
  const refused = await reviews
    .saveCustomerReview(unpaid, { stars: 5, text: "A review from someone who never paid." })
    .then(() => null)
    .catch((error) => error);
  check(
    "an account that never paid cannot review",
    refused?.status === 403 && refused?.code === "REVIEW_NOT_ELIGIBLE",
    `${refused?.status || "allowed"}`
  );

  const created = await reviews.saveCustomerReview(paid, {
    stars: 5,
    text: "They built our company website and it was ready on the agreed date.",
  });
  check("a paid customer can review", created.review?.status === "pending", created.review?.status);

  const publicBefore = await reviews.publicReviews();
  check("a pending review is not public", publicBefore.count === 0, `count=${publicBefore.count}`);

  const duplicate = await one(
    `insert into reviews (user_id, customer_name, customer_email, service_label, stars, body, status)
     values ($1, 'Amara Okafor', 'amara@example.com', 'Professional plan', 4, 'A second review.', 'pending')`,
    [paid.id]
  )
    .then(() => null)
    .catch((error) => error);
  check(
    "the database refuses a second review for the same account",
    Boolean(duplicate) && /duplicate|unique/i.test(String(duplicate.message)),
    duplicate ? duplicate.message.slice(0, 60) : "insert allowed"
  );

  const edit = await reviews.saveCustomerReview(paid, {
    stars: 5,
    text: "They built our company website and it was ready on the agreed date. Recommended.",
  });
  const rowsForCustomer = await query("select id from reviews where user_id = $1", [paid.id]);
  check(
    "editing keeps one review and returns it to pending",
    edit.created === false && edit.review.status === "pending" && rowsForCustomer.length === 1,
    `rows=${rowsForCustomer.length} status=${edit.review.status}`
  );

  const approved = await reviews.setReviewStatus(created.review.id, "approved", admin.id);
  check("an operator can approve a review", approved.status === "approved", approved.status);

  const publicAfter = await reviews.publicReviews();
  const shown = publicAfter.reviews[0] || {};
  check("an approved review is public", publicAfter.count === 1 && publicAfter.average === 5, `count=${publicAfter.count} avg=${publicAfter.average}`);
  check(
    "the public review shows the first name only",
    shown.firstName === "Amara" && !JSON.stringify(shown).includes("example.com") && !JSON.stringify(shown).includes("Okafor"),
    JSON.stringify(shown)
  );
  check(
    "the public review shows the plan and the month",
    Boolean(shown.serviceLabel) && Boolean(shown.month),
    `${shown.serviceLabel} / ${shown.month}`
  );

  const edited = await reviews.saveCustomerReview(paid, {
    stars: 4,
    text: "They built our company website and it was ready on time. Editing this to add a note.",
  });
  const publicAfterEdit = await reviews.publicReviews();
  check(
    "editing an approved review takes it off the site until approved again",
    edited.review.status === "pending" && publicAfterEdit.count === 0,
    `status=${edited.review.status} count=${publicAfterEdit.count}`
  );

  await reviews.setReviewStatus(created.review.id, "approved", admin.id);
  await reviews.setReviewStatus(created.review.id, "hidden", admin.id);
  const publicAfterHide = await reviews.publicReviews();
  check("a hidden review is not public", publicAfterHide.count === 0, `count=${publicAfterHide.count}`);

  const alert = await one(
    "select title from notifications where user_id = $1 and dedupe_key = $2",
    [admin.id, `admin-event:review:${created.review.id}`]
  );
  check("the admin alert fires for a new review", Boolean(alert), alert ? alert.title : "no notification");

  const unpaidInvite = await reviews
    .createProjectReviewInvite(projectUnpaid.id, admin)
    .then(() => null)
    .catch((error) => error);
  check(
    "a project that is not paid cannot get a review link",
    Boolean(unpaidInvite) && /Paid/i.test(unpaidInvite.message),
    unpaidInvite?.message || "allowed"
  );

  const invite = await reviews.createProjectReviewInvite(projectReady.id, admin);
  const inviteRows = await query("select id, used_at, expires_at from review_invites where project_enquiry_id = $1", [
    projectReady.id,
  ]);
  check(
    "the operator button creates a review link that expires in 30 days",
    inviteRows.length === 1 &&
      new Date(inviteRows[0].expires_at).getTime() - Date.now() > 29 * 24 * 60 * 60 * 1000,
    `${inviteRows.length} invite(s)`
  );

  /* The emailed token is not returned by the button, by design. A second link
     is made the same way the button makes it, so the token rules can be used. */
  const { token, hash } = reviews.makeInviteToken();
  await one(
    `insert into review_invites (project_enquiry_id, token_hash, expires_at, sent_to, sent_at, created_by)
     values ($1, $2, $3, $4, now(), $5)`,
    [projectReady.id, hash, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), "chidi@example.com", admin.id]
  );

  const inviteState = await reviews.inviteStatus(token);
  check(
    "the emailed link opens the review form without an account",
    inviteState.ok && inviteState.firstName === "Chidi" && Boolean(inviteState.serviceLabel),
    `${inviteState.ok} ${inviteState.firstName}`
  );

  const forged = await reviews.inviteStatus(`${token.split(".")[0]}.${"0".repeat(64)}`).catch((error) => error);
  check("a token with a wrong signature is refused", forged?.code === "INVITE_INVALID", forged?.code || "accepted");

  const inviteSubmit = await reviews.submitInviteReview(token, {
    stars: 5,
    text: "The website is fast and the handover was clear.",
  });
  check("the emailed link stores a pending review", inviteSubmit.ok === true);

  const usedRow = await one("select status from reviews where project_enquiry_id = $1", [projectReady.id]);
  check("the project review waits for approval", usedRow?.status === "pending", usedRow?.status);

  const secondUse = await reviews
    .submitInviteReview(token, { stars: 4, text: "Trying to use the same link twice." })
    .then(() => null)
    .catch((error) => error);
  check("the emailed link works only once", secondUse?.code === "INVITE_CLOSED", secondUse?.code || "accepted twice");

  const expired = reviews.makeInviteToken();
  await one(
    `insert into review_invites (project_enquiry_id, token_hash, expires_at, sent_to, sent_at, created_by)
     values ($1, $2, $3, $4, now(), $5)`,
    [
      projectUnpaid.id,
      expired.hash,
      new Date(Date.now() - 60 * 1000).toISOString(),
      "dayo@example.com",
      admin.id,
    ]
  );
  const expiredSubmit = await reviews
    .submitInviteReview(expired.token, { stars: 5, text: "This link expired before it was used." })
    .catch((error) => error);
  check(
    "an expired link is refused",
    expiredSubmit?.code === "INVITE_CLOSED" && /expired/i.test(expiredSubmit.message),
    expiredSubmit?.message || "accepted"
  );
} catch (error) {
  console.log("FAIL rules harness —", error.stack || error.message);
  failures += 1;
}

/* ---------- Phase B: HTTP paths ---------- */

const bcrypt = (await import("bcryptjs")).default;
const password = "Str0ngPass!23";
const passwordHash = await bcrypt.hash(password, 10);
await one(
  `insert into users (full_name, email, password_hash, role, email_verified_at)
   values ('Paid Customer Two', $1, $2, 'client', now())
   on conflict (email) do nothing`,
  [`paid2-${stamp}@example.com`, passwordHash]
);
const paid2 = await one("select * from users where email = $1", [`paid2-${stamp}@example.com`]);
await one(
  `insert into payments (user_id, plan_id, amount, currency, status, method, verified_at)
   values ($1, 'starter', 15, 'USD', 'paid', 'offline', now())`,
  [paid2.id]
);
const noPayUser = await one(
  `insert into users (full_name, email, password_hash, role, email_verified_at)
   values ('Never Paid', $1, $2, 'client', now())
   on conflict (email) do nothing
   returning *`,
  [`never-${stamp}@example.com`, passwordHash]
);
const inviteProject = await mkProject("Tunde Ojo", `tunde-${stamp}@example.com`, {
  paid: true,
  complete: true,
});
const httpInvite = reviews.makeInviteToken();
await one(
  `insert into review_invites (project_enquiry_id, token_hash, expires_at, sent_to, sent_at)
   values ($1, $2, $3, $4, now())`,
  [
    inviteProject.id,
    httpInvite.hash,
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    inviteProject.email,
  ]
);

await closeDb();

const base = "http://127.0.0.1:3193";
const child = spawn(process.execPath, ["server/index.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PGLITE_DIR: dbDir,
    PORT: "3193",
    NODE_ENV: "development",
    ADMIN_EMAIL: `owner-boot-${stamp}@example.com`,
    ADMIN_PASSWORD: password,
    ADMIN_EMAILS: `owner-boot-${stamp}@example.com`,
  },
  stdio: "ignore",
});

const session = () => {
  let cookie = "";
  return async (url, options = {}) => {
    const res = await fetch(base + url, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
        ...(options.headers || {}),
      },
    });
    const set = res.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
    const text = await res.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
    return { status: res.status, body };
  };
};

try {
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      const body = await probe.json();
      if (body.dbReady) {
        ready = true;
        break;
      }
    } catch {
      /* starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  check("the server starts and reports a ready database", ready);
  if (!ready) throw new Error("server did not become ready");

  const guest = session();
  const anonymous = await guest("/api/reviews");
  check("the public review list answers", anonymous.status === 200 && Array.isArray(anonymous.body.reviews), `HTTP ${anonymous.status}`);
  check(
    "nothing is public while every review is pending or hidden",
    anonymous.body.count === 0,
    `count=${anonymous.body.count}`
  );

  const signedOut = await guest("/api/reviews", { method: "POST", body: JSON.stringify({ stars: 5, text: "No session here." }) });
  check("a review needs a signed-in customer", signedOut.status === 401, `HTTP ${signedOut.status}`);

  const unpaidSession = session();
  await unpaidSession("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `never-${stamp}@example.com`, password }),
  });
  const unpaidPost = await unpaidSession("/api/reviews", {
    method: "POST",
    body: JSON.stringify({ stars: 5, text: "I never paid for anything here." }),
  });
  check("an unpaid account is refused over HTTP", unpaidPost.status === 403, `HTTP ${unpaidPost.status}`);

  const payer = session();
  await payer("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `paid2-${stamp}@example.com`, password }),
  });
  const payerMine = await payer("/api/reviews/mine");
  check(
    "a paid customer sees the review form",
    payerMine.status === 200 && payerMine.body.eligible === true,
    `${payerMine.body.eligible} ${payerMine.body.serviceLabel || ""}`
  );

  const badStars = await payer("/api/reviews", {
    method: "POST",
    body: JSON.stringify({ stars: 6, text: "Six stars is not allowed." }),
  });
  check("stars must be between 1 and 5", badStars.status === 400, `HTTP ${badStars.status}`);

  const longText = "x".repeat(601);
  const tooLong = await payer("/api/reviews", { method: "POST", body: JSON.stringify({ stars: 5, text: longText }) });
  check("the review text is capped", tooLong.status === 400, `HTTP ${tooLong.status}`);

  const firstPost = await payer("/api/reviews", {
    method: "POST",
    body: JSON.stringify({ stars: 5, text: "The chatbot answers our customers well." }),
  });
  check("a paid customer can submit a review", firstPost.status === 201, `HTTP ${firstPost.status}`);

  const editPost = await payer("/api/reviews/mine", {
    method: "PATCH",
    body: JSON.stringify({ stars: 4, text: "The chatbot answers our customers well after a small fix." }),
  });
  check("editing the review saves instead of adding another", editPost.status === 200, `HTTP ${editPost.status}`);

  const stillHidden = await session()("/api/reviews");
  check("a pending review stays off the public list", stillHidden.body.count === 0, `count=${stillHidden.body.count}`);

  const adminSession = session();
  const login = await adminSession("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: `owner-boot-${stamp}@example.com`, password }),
  });
  check("the operator can sign in", login.status === 200, `HTTP ${login.status}`);

  const adminList = await adminSession("/api/admin/reviews");
  check(
    "the admin screen lists the pending review first",
    adminList.status === 200 && adminList.body.pending.length >= 1,
    `pending=${adminList.body.pending?.length}`
  );

  const reviewId = adminList.body.pending[0].id;
  const approve = await adminSession(`/api/admin/reviews/${reviewId}/approve`, { method: "POST" });
  check("approve publishes the review", approve.status === 200 && approve.body.review.status === "approved", `HTTP ${approve.status}`);

  const nowPublic = await session()("/api/reviews");
  check(
    "the approved review is public with only safe fields",
    nowPublic.body.count >= 1 &&
      nowPublic.body.reviews.every(
        (item) => !("email" in item) && !("phone" in item) && !("fullName" in item) && Boolean(item.firstName)
      ),
    `count=${nowPublic.body.count}`
  );

  const hide = await adminSession(`/api/admin/reviews/${reviewId}/hide`, { method: "POST" });
  const afterHide = await session()("/api/reviews");
  check(
    "hide takes it off the public list",
    hide.status === 200 && afterHide.body.count === 0,
    `HTTP ${hide.status} count=${afterHide.body.count}`
  );

  const bell = await adminSession("/api/admin/notifications");
  check(
    "the admin bell shows the new review alert",
    bell.status === 200 && (bell.body.notifications || bell.body.items || []).some((item) => /review/i.test(item.title || "")),
    `HTTP ${bell.status}`
  );

  const invitePage = await session()(`/api/reviews/invite/${encodeURIComponent(httpInvite.token)}`);
  check(
    "the emailed link opens without signing in",
    invitePage.status === 200 && invitePage.body.ok === true,
    `HTTP ${invitePage.status}`
  );

  const invitePost = await session()(`/api/reviews/invite/${encodeURIComponent(httpInvite.token)}`, {
    method: "POST",
    body: JSON.stringify({ stars: 5, text: "The build was on time and well explained." }),
  });
  check("the emailed link submits a review", invitePost.status === 201, `HTTP ${invitePost.status}`);

  const inviteSecond = await session()(`/api/reviews/invite/${encodeURIComponent(httpInvite.token)}`, {
    method: "POST",
    body: JSON.stringify({ stars: 4, text: "Trying the same link a second time." }),
  });
  check("the emailed link is refused a second time", inviteSecond.status === 410, `HTTP ${inviteSecond.status}`);

  const badInvite = await session()("/api/reviews/invite/not-a-real-token");
  check("a guessed link is refused", badInvite.status === 404, `HTTP ${badInvite.status}`);

  const flood = session();
  let lastStatus = 0;
  for (let i = 0; i < 21; i += 1) {
    const attempt = await flood("/api/reviews/invite/not-a-real-token", {
      method: "POST",
      body: JSON.stringify({ stars: 5, text: "Rate limit probe." }),
    });
    lastStatus = attempt.status;
  }
  check("the public submit path is rate limited", lastStatus === 429, `last HTTP ${lastStatus}`);
} catch (error) {
  console.log("FAIL HTTP harness —", error.message);
  failures += 1;
} finally {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 4000))]);
}

console.log(failures === 0 ? "ALL REVIEW CHECKS PASSED" : `${failures} REVIEW FAILURE(S)`);
fs.rmSync(dbDir, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
