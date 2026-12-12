/* End-to-end regression test for the flows that were broken:
     1. a new customer's payment can be verified by an operator, exactly once,
        and the plan/credits activate;
     2. a Website AI Chatbot custom request captures the employee count, the
        operator's offer carries the agreed allowance, and after payment the
        allowance is applied to the account and enforced on staff seats;
     3. re-verifying an already-paid invoice reports success without granting
        anything twice.

   It boots the real server against a throwaway embedded Postgres, so it needs
   no external services. Run with:  node scripts/test-custom-requests.mjs
   Exit code 0 means every check passed. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.TEST_PORT || 3321);
const BASE = `http://127.0.0.1:${PORT}/api`;
const DB_DIR = path.resolve(`.data/test-custom-requests-${Date.now()}`);
const ADMIN = { email: "admin@sbd.test", password: "AdminPass123!" };

let failures = 0;
const pass = (label) => console.log(`  ✓ ${label}`);
const fail = (label, detail) => {
  failures += 1;
  console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
};
const check = (label, condition, detail = "") => (condition ? pass(label) : fail(label, detail));

async function call(pathname, { method = "GET", body, cookie } = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  const setCookie = response.headers.get("set-cookie") || "";
  const session = setCookie.split(";")[0] || "";
  return { status: response.status, data, session, cookie: session || cookie || "" };
}

function startServer() {
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      PGLITE_DIR: DB_DIR,
      NODE_ENV: "development",
      WEBSITE_SYNC_SCHEDULER: "false",
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
      PAYMENT_BANK_NAME: "Test Bank",
      PAYMENT_ACCOUNT_NAME: "SBD Solutions",
      PAYMENT_ACCOUNT_NUMBER: "0123456789",
      // Keep the test offline and deterministic: no provider, no mail.
      FLUTTERWAVE_SECRET_KEY: "",
      PAYSTACK_SECRET_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function waitForServer(log, timeoutMs = 120000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.error(log.join(""));
  return false;
}

async function registerCustomer(suffix) {
  const email = `customer-${suffix}@example.com`;
  const created = await call("/auth/register", {
    method: "POST",
    body: {
      fullName: `Customer ${suffix}`,
      businessName: `Business ${suffix}`,
      email,
      phone: "08012345678",
      country: "NG",
      password: "Passw0rd!23",
      confirmPassword: "Passw0rd!23",
    },
  });
  const token = String(created.data.previewUrl || "").split("token=")[1] || "";
  const verified = await call("/auth/verify-email", { method: "POST", body: { token } });
  return { email, cookie: verified.cookie || created.cookie, id: verified.data.user?.id };
}

async function main() {
  fs.mkdirSync(path.dirname(DB_DIR), { recursive: true });
  const { child, log } = startServer();
  try {
    if (!(await waitForServer(log))) {
      fail("server started");
      return;
    }
    pass("server started");

    /* /health answers before the schema is ready. Wait for dbReady first:
       hammering the auth routes during the migration would spend the auth
       rate limit and make the later sign-in attempts fail. */
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 120000) {
      try {
        const probe = await fetch(`${BASE}/health`);
        const state = await probe.json();
        if (state.dbReady) break;
      } catch {
        /* not ready */
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    let admin = await call("/auth/login", { method: "POST", body: ADMIN });
    for (let attempt = 0; admin.status === 503 && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      admin = await call("/auth/login", { method: "POST", body: ADMIN });
    }
    check("operator signed in", admin.status === 200, `HTTP ${admin.status}`);
    if (admin.status !== 200) return;

    /* ---------- 1. New customer, operator verifies the payment ---------- */
    console.log("\n1. New customer payment verified by an operator");
    const customer = await registerCustomer("new");
    const created = await call("/subscriptions", {
      method: "POST",
      body: { planId: "professional", country: "NG" },
      cookie: customer.cookie,
    });
    check("invoice created for a brand-new account", created.status === 201, `HTTP ${created.status}`);
    const paymentId = created.data.payment?.id;

    const verified = await call(`/admin/payments/${paymentId}/verify`, {
      method: "POST",
      cookie: admin.cookie,
    });
    check("operator verify responds success (no misleading error)", verified.status === 200 && verified.data.ok === true, `HTTP ${verified.status} ${JSON.stringify(verified.data)}`);

    let summary = await call("/subscriptions", { cookie: customer.cookie });
    check("customer is on the paid plan", summary.data.planId === "professional", summary.data.planId);
    check("subscription is active and AI enabled", summary.data.active === true && summary.data.aiEnabled === true);
    check("monthly credits available once", Number(summary.data.usage.monthlyCreditsRemaining) === 10000, String(summary.data.usage.monthlyCreditsRemaining));

    const again = await call(`/admin/payments/${paymentId}/verify`, {
      method: "POST",
      cookie: admin.cookie,
    });
    check("re-verifying reports success", again.status === 200 && again.data.ok === true, `HTTP ${again.status}`);
    check(
      "re-verifying re-applies nothing when the invoice already landed",
      again.data.repaired !== true && again.data.alreadyVerified !== false,
      JSON.stringify(again.data)
    );
    summary = await call("/subscriptions", { cookie: customer.cookie });
    check("no duplicate credits after re-verify", Number(summary.data.usage.monthlyCreditsRemaining) === 10000, String(summary.data.usage.monthlyCreditsRemaining));

    /* Genuine failures must say what actually went wrong. */
    const badId = await call(`/admin/payments/not-a-uuid/verify`, { method: "POST", cookie: admin.cookie });
    check("an invalid payment id is a clear 400, not a generic 500", badId.status === 400 && Boolean(badId.data.error), `HTTP ${badId.status} ${badId.data.error}`);

    const rejectTarget = await call("/subscriptions", {
      method: "POST",
      body: { planId: "business", country: "NG" },
      cookie: customer.cookie,
    });
    const rejectId = rejectTarget.data.payment?.id;
    await call(`/admin/payments/${rejectId}/reject`, { method: "POST", cookie: admin.cookie, body: { reason: "Transfer not received" } });
    const rejected = await call(`/admin/payments/${rejectId}/verify`, { method: "POST", cookie: admin.cookie });
    check("a rejected payment refuses with its real reason", rejected.status === 400 && /rejected/i.test(rejected.data.error || ""), `HTTP ${rejected.status} ${rejected.data.error}`);

    /* ---------- 2. Custom request with employees ---------- */
    console.log("\n2. Website AI Chatbot custom request with employee count");
    /* The form requires the team size for a chatbot request, but the API keeps
       it optional so an older client is never rejected; the request simply
       carries no allowance until the operator states one. */
    const legacy = await call("/custom-requests", {
      method: "POST",
      cookie: customer.cookie,
      body: {
        kind: "subscription",
        product: "Website chatbot",
        title: "Chatbot without a stated team size",
        email: customer.email,
        requirements: "We need a website chatbot for our support team.",
      },
    });
    check("a request without a team size is still accepted (older clients)", legacy.status === 201, `HTTP ${legacy.status} ${legacy.data.error}`);

    const invalidCount = await call("/custom-requests", {
      method: "POST",
      cookie: customer.cookie,
      body: {
        kind: "subscription",
        product: "Website chatbot",
        title: "Chatbot with an impossible team size",
        email: customer.email,
        employeeCount: 0,
        requirements: "We need a website chatbot for our support team.",
      },
    });
    check("an invalid team size is refused with a clear message", invalidCount.status === 400 && /employee/i.test(invalidCount.data.error || ""), `HTTP ${invalidCount.status} ${invalidCount.data.error}`);

    const request = await call("/custom-requests", {
      method: "POST",
      cookie: customer.cookie,
      body: {
        kind: "subscription",
        product: "Website chatbot",
        title: "Chatbot for our 12-person support team",
        email: customer.email,
        requirements: "We need a website chatbot our 12 support staff can take over from.",
        websites: 2,
        employeeCount: 12,
      },
    });
    check("request with 12 employees is accepted", request.status === 201, `HTTP ${request.status}`);
    const requestId = request.data.request?.id;

    const adminView = await call(`/admin/custom-requests/${requestId}`, { cookie: admin.cookie });
    check("operator sees the submitted employee count", Number(adminView.data.request?.employeeCount) === 12, String(adminView.data.request?.employeeCount));

    const offer = await call(`/admin/custom-requests/${requestId}/offers`, {
      method: "POST",
      cookie: admin.cookie,
      body: {
        name: "Support Team Plan",
        description: "12 seats, two websites",
        price: 120,
        currency: "USD",
        billingPeriod: "monthly",
        credits: 40000,
        websiteLimit: 2,
        assistantLimit: 2,
        includedFeatures: "Website chatbot, 12 support seats, 40,000 credits",
        expiresInDays: 14,
        send: true,
      },
    });
    check("offer sent", offer.status === 201, `HTTP ${offer.status}`);
    const offerId = offer.data.offer?.id;

    const detail = await call(`/admin/custom-requests/${requestId}`, { cookie: admin.cookie });
    const sentOffer = (detail.data.offers || []).find((row) => row.id === offerId);
    check("offer carries the agreed employee allowance", Number(sentOffer?.staffAllowance) === 12, String(sentOffer?.staffAllowance));

    const customerList = await call("/custom-requests", { cookie: customer.cookie });
    const shownOffer = (customerList.data.requests || []).find((row) => row.id === requestId)?.offers?.find((row) => row.id === offerId);
    check("customer sees the employee allowance on the offer", Number(shownOffer?.staffAllowance) === 12, String(shownOffer?.staffAllowance));

    const accepted = await call(`/custom-requests/${requestId}/offers/${offerId}/respond`, {
      method: "POST",
      cookie: customer.cookie,
      body: { action: "accept" },
    });
    check("customer accepted the offer", accepted.status === 200, `HTTP ${accepted.status}`);
    const customPaymentId = accepted.data.payment?.id;

    /* ---------- 3. Operator verifies the custom invoice ---------- */
    console.log("\n3. Custom offer activation and allowance enforcement");
    const customVerify = await call(`/admin/payments/${customPaymentId}/verify`, {
      method: "POST",
      cookie: admin.cookie,
    });
    check("custom payment verified", customVerify.status === 200 && customVerify.data.ok === true, `HTTP ${customVerify.status} ${JSON.stringify(customVerify.data)}`);

    summary = await call("/subscriptions", { cookie: customer.cookie });
    /* A standard plan and a custom agreement run side by side: the paid
       Professional plan stays the plan in force, the agreement is reported as
       active, its 12 seats add to the plan's 10, and its 40,000 credits are
       granted into the extra-credit bucket so they survive a plan change. */
    check(
      "the live custom agreement is listed on the account",
      (summary.data.usage.agreements || []).some((row) => row.id === offerId && row.staff === 12),
      JSON.stringify(summary.data.usage.agreements || [])
    );
    check("standard plan is still the plan in force", summary.data.planId === "professional", summary.data.planId);
    check("agreement seats add to the plan's 10", Number(summary.data.usage.staffLimit) === 22, String(summary.data.usage.staffLimit));
    check("agreement credits granted once", Number(summary.data.usage.purchasedCreditsRemaining) === 40000, String(summary.data.usage.purchasedCreditsRemaining));
    check("the plan's own credits are unchanged", Number(summary.data.usage.monthlyCreditsRemaining) === 10000, String(summary.data.usage.monthlyCreditsRemaining));
    check("activation date recorded", Boolean(summary.data.startedAt));

    const approved = await call("/custom-requests", { cookie: customer.cookie });
    check("request is approved for the customer", approved.data.requests?.find((row) => row.id === requestId)?.status === "approved");

    /* 22 seats = the agreement's 12 plus the Professional plan's 10. */
    for (let index = 1; index <= 22; index += 1) {
      const invite = await call("/staff/invite", {
        method: "POST",
        cookie: customer.cookie,
        body: { email: `seat${index}@example.com`, fullName: `Seat ${index}`, role: "agent" },
      });
      check(`seat ${index} of 22 allowed`, invite.status === 201, `HTTP ${invite.status} ${invite.data.error || ""}`);
    }
    const beyond = await call("/staff/invite", {
      method: "POST",
      cookie: customer.cookie,
      body: { email: "seat23@example.com", fullName: "Seat 23", role: "agent" },
    });
    check("allowance is enforced by the system", beyond.status >= 400 && /support staff/i.test(beyond.data.error || ""), `HTTP ${beyond.status} ${beyond.data.error}`);

    /* ---------- 4. Isolation ---------- */
    console.log("\n4. Customer isolation");
    const other = await registerCustomer("other");
    const otherView = await call(`/custom-requests`, { cookie: other.cookie });
    check("another business sees no requests", (otherView.data.requests || []).length === 0);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      fs.rmSync(DB_DIR, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

main()
  .then(() => {
    if (failures) {
      console.error(`\n${failures} check(s) failed.`);
      process.exit(1);
    }
    console.log("\nAll checks passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
