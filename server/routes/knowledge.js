import express from "express";
import multer from "multer";
import { z } from "zod";
import { query, one } from "../db.js";
import { requireOwnerAuth } from "../auth.js";
import { buildSystemPrompt, complete, recordAiCost } from "../ai.js";
import {
  addTokenUsage,
  requireActiveAiAccount,
} from "../plans.js";
import { guardWritesOnActiveAccount } from "../access.js";
import {
  extractDocument,
  isSupportedDocument,
  MAX_DOCUMENT_BYTES,
} from "../extract.js";
import {
  businessApi,
  documentApi,
  faqApi,
  loadKnowledgeBase,
  offeringApi,
} from "../knowledge.js";
import {
  ensureSettings,
  isSyncRunning,
  pageApi,
  retryPage,
  runApi,
  runWebsiteSync,
  saveSettings,
  settingsApi,
  suggestedWebsiteUrl,
} from "../website-sync.js";

/* The customer's own knowledge base: business information, products and
   services, FAQs and uploaded documents. Everything on this router is scoped to
   the signed-in customer's user id, so one business can never read or change
   another business's information. */

const router = express.Router();
router.use(requireOwnerAuth);
/* An expired account cannot publish knowledge, add documents or run a website
   sync. Reading the knowledge base stays available. */
router.use(guardWritesOnActiveAccount);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES } });

const text = (max, message) => z.string().trim().max(max, message).optional().default("");

const businessShape = {
  name: text(160),
  description: text(3000),
  industry: text(120),
  website: text(300),
  supportEmail: text(254),
  phone: text(40),
  whatsapp: text(40),
  address: text(400),
  openingHours: text(600),
  socialLinks: text(600),
  additionalInstructions: text(4000),
  paymentMethods: text(600),
  deliveryInfo: text(800),
};

const offeringShape = {
  type: z.enum(["product", "service"]).optional().default("product"),
  name: z.string().trim().min(1, "Give the product or service a name.").max(160),
  description: z.string().trim().max(2000).optional().default(""),
  price: z.string().trim().max(120).optional().default(""),
  options: z.string().trim().max(1200).optional().default(""),
};

const faqShape = {
  question: z.string().trim().min(3, "Write the question.").max(400),
  answer: z.string().trim().min(1, "Write the answer.").max(6000),
};

const asBusiness = (body) => ({
  name: body.name,
  description: body.description,
  industry: body.industry,
  website: body.website,
  support_email: body.supportEmail,
  phone: body.phone,
  whatsapp: body.whatsapp,
  address: body.address,
  opening_hours: body.openingHours,
  social_links: body.socialLinks,
  additional_instructions: body.additionalInstructions,
  payment_methods: body.paymentMethods,
  delivery_info: body.deliveryInfo,
});

async function saveBusiness(userId, body) {
  const row = asBusiness(body);
  return one(
    `insert into businesses
       (user_id, name, description, industry, website, support_email, phone, whatsapp, address,
        opening_hours, social_links, additional_instructions, payment_methods, delivery_info)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (user_id) do update
       set name = excluded.name,
           description = excluded.description,
           industry = excluded.industry,
           website = excluded.website,
           support_email = excluded.support_email,
           phone = excluded.phone,
           whatsapp = excluded.whatsapp,
           address = excluded.address,
           opening_hours = excluded.opening_hours,
           social_links = excluded.social_links,
           additional_instructions = excluded.additional_instructions,
           payment_methods = excluded.payment_methods,
           delivery_info = excluded.delivery_info,
           updated_at = now()
     returning *`,
    [
      userId,
      row.name,
      row.description,
      row.industry,
      row.website,
      row.support_email,
      row.phone,
      row.whatsapp,
      row.address,
      row.opening_hours,
      row.social_links,
      row.additional_instructions,
      row.payment_methods,
      row.delivery_info,
    ]
  );
}

async function ownedAssistant(userId, assistantId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(assistantId || ""))) return null;
  return one("select * from assistants where id = $1 and user_id = $2", [assistantId, userId]);
}

router.get("/", requireOwnerAuth, async (req, res, next) => {
  try {
    /* Website pages have their own dashboard section and are not listed as
       uploaded documents. */
    const base = await loadKnowledgeBase(req.user.id, { question: "", includeWebsite: false });
    const business = base.business
      ? businessApi(base.business)
      : businessApi({});
    res.json({
      business,
      offerings: base.offerings.map(offeringApi),
      faqs: base.faqs.map(faqApi),
      documents: base.documents.map((row) => documentApi(row)),
      stats: {
        offerings: base.offerings.length,
        faqs: base.faqs.length,
        documents: base.documents.length,
        documentCharacters: base.documents.reduce((total, row) => total + String(row.content || "").length, 0),
        publishedAt: business.publishedAt,
        websitePages: base.website?.pages || 0,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.put("/business", requireOwnerAuth, async (req, res, next) => {
  try {
    const body = z.object(businessShape).parse(req.body);
    const row = await saveBusiness(req.user.id, body);
    res.json({ business: businessApi(row), message: "Business information saved." });
  } catch (error) {
    next(error);
  }
});

/* Saving is what the assistant reads, so "publish" only records that the owner
   has reviewed and released these changes. It never hides information the
   assistant already uses. */
router.post("/publish", requireOwnerAuth, async (req, res, next) => {
  try {
    const existing = await one("select * from businesses where user_id = $1", [req.user.id]);
    const parsed = z.object(businessShape).partial().parse(req.body || {});
    let row = existing;
    if (Object.keys(parsed).length) {
      row = await saveBusiness(req.user.id, z.object(businessShape).parse({ ...businessApi(existing), ...parsed }));
    }
    if (!row) {
      row = await saveBusiness(req.user.id, z.object(businessShape).parse({}));
    }
    row = await one(
      "update businesses set published_at = now(), updated_at = now() where user_id = $1 returning *",
      [req.user.id]
    );
    res.json({
      business: businessApi(row),
      message: "Your knowledge base is live. Every chat uses it immediately, including conversations already in progress.",
    });
  } catch (error) {
    next(error);
  }
});

/* ---------- products and services ---------- */

router.post("/offerings", requireOwnerAuth, async (req, res, next) => {
  try {
    const body = z.object(offeringShape).parse(req.body);
    const row = await one(
      `insert into business_offerings (user_id, type, name, description, price, options)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [req.user.id, body.type, body.name, body.description, body.price, body.options]
    );
    res.status(201).json({ offering: offeringApi(row), message: "Saved." });
  } catch (error) {
    next(error);
  }
});

router.patch("/offerings/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    const existing = await one("select * from business_offerings where id = $1 and user_id = $2", [
      req.params.id,
      req.user.id,
    ]);
    if (!existing) return res.status(404).json({ error: "That product or service was not found." });
    const body = z.object(offeringShape).parse({ ...offeringApi(existing), ...req.body });
    const row = await one(
      `update business_offerings
          set type = $3, name = $4, description = $5, price = $6, options = $7, updated_at = now()
        where id = $1 and user_id = $2
        returning *`,
      [req.params.id, req.user.id, body.type, body.name, body.description, body.price, body.options]
    );
    res.json({ offering: offeringApi(row), message: "Updated." });
  } catch (error) {
    next(error);
  }
});

router.delete("/offerings/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    await query("delete from business_offerings where id = $1 and user_id = $2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* ---------- FAQs ---------- */

router.post("/faqs", requireOwnerAuth, async (req, res, next) => {
  try {
    const body = z.object(faqShape).parse(req.body);
    const row = await one(
      `insert into knowledge_items (user_id, assistant_id, kind, title, content)
       values ($1, null, 'faq', $2, $3) returning *`,
      [req.user.id, body.question, body.answer]
    );
    res.status(201).json({ faq: faqApi(row), message: "FAQ added." });
  } catch (error) {
    next(error);
  }
});

router.patch("/faqs/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    const existing = await one(
      "select * from knowledge_items where id = $1 and user_id = $2 and kind = 'faq' and assistant_id is null",
      [req.params.id, req.user.id]
    );
    if (!existing) return res.status(404).json({ error: "That FAQ was not found." });
    const body = z.object(faqShape).parse({ question: existing.title, answer: existing.content, ...req.body });
    const row = await one(
      `update knowledge_items set title = $3, content = $4, updated_at = now()
        where id = $1 and user_id = $2 returning *`,
      [req.params.id, req.user.id, body.question, body.answer]
    );
    res.json({ faq: faqApi(row), message: "FAQ updated." });
  } catch (error) {
    next(error);
  }
});

router.delete("/faqs/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    await query(
      "delete from knowledge_items where id = $1 and user_id = $2 and kind = 'faq' and assistant_id is null",
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* ---------- documents ---------- */

router.get("/documents/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    const row = await one(
      "select * from knowledge_items where id = $1 and user_id = $2 and kind = 'document'",
      [req.params.id, req.user.id]
    );
    if (!row) return res.status(404).json({ error: "That document was not found." });
    res.json({ document: documentApi(row, { includeText: true }) });
  } catch (error) {
    next(error);
  }
});

router.post("/documents", requireOwnerAuth, upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Choose a PDF, DOCX or TXT file to upload." });

    const filename = req.file.originalname || "document";
    if (!isSupportedDocument(filename, req.file.mimetype)) {
      return res.status(400).json({ error: "Only PDF, DOCX and TXT files can be uploaded.", code: "UNSUPPORTED_DOCUMENT" });
    }

    const { kind, text: extracted } = await extractDocument(req.file.buffer, filename, req.file.mimetype);

    /* A very long document is stored in full up to a generous cap; retrieval
       selects the relevant passages, so length does not crowd the assistant. */
    const content = extracted.slice(0, 200000);
    const title = String(req.body.title || "").trim().slice(0, 160) || filename.replace(/\.[^.]+$/, "");

    const row = await one(
      `insert into knowledge_items (user_id, assistant_id, kind, title, content, source_name, mime, size_bytes)
       values ($1, null, 'document', $2, $3, $4, $5, $6) returning *`,
      [req.user.id, title, content, filename, kind === "pdf" ? "application/pdf" : req.file.mimetype || kind, req.file.size || 0]
    );

    res.status(201).json({
      document: documentApi(row),
      characters: content.length,
      message: `${filename} saved — ${content.length.toLocaleString("en-GB")} characters of text are now searchable by your assistant.`,
    });
  } catch (error) {
    if (["UNSUPPORTED_DOCUMENT", "DOCUMENT_LOCKED", "DOCUMENT_UNREADABLE", "DOCUMENT_NO_TEXT"].includes(error?.code)) {
      return res.status(422).json({ error: error.message, code: error.code });
    }
    next(error);
  }
});

router.delete("/documents/:id", requireOwnerAuth, async (req, res, next) => {
  try {
    await query(
      "delete from knowledge_items where id = $1 and user_id = $2 and kind = 'document' and assistant_id is null",
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

/* ---------- automatic website knowledge synchronisation ---------- */

/* Everything the Website sync tab needs: the current schedule, the pages that
   were discovered, recent runs and any price conflicts that need a decision. */
router.get("/website", requireOwnerAuth, async (req, res, next) => {
  try {
    const settings = await ensureSettings(req.user.id);
    let siteOrigin = "";
    try {
      siteOrigin = settings?.website_url ? new URL(settings.website_url).origin : "";
    } catch {
      siteOrigin = "";
    }
    const [pages, runs, conflicts, statusCounts] = await Promise.all([
      query(
        `select * from website_pages
          where user_id = $1 and ($2 = '' or site_origin = $2 or site_origin = '')
          order by case status when 'failed' then 0 when 'indexed' then 1 when 'updated' then 2 when 'unchanged' then 3 else 4 end,
                   path asc
          limit 300`,
        [req.user.id, siteOrigin]
      ),
      query("select * from website_sync_runs where user_id = $1 order by started_at desc limit 8", [req.user.id]),
      query(
        "select id, offering_id, message, detected_at from website_sync_conflicts where user_id = $1 and resolved_at is null order by detected_at desc",
        [req.user.id]
      ),
      query(
        "select status, count(*)::int as total from website_pages where user_id = $1 and ($2 = '' or site_origin = $2 or site_origin = '') group by status",
        [req.user.id, siteOrigin]
      ),
    ]);

    const counts = Object.fromEntries(statusCounts.map((row) => [row.status, Number(row.total)]));
    res.json({
      settings: settingsApi(settings),
      suggestedUrl: settings?.website_url ? "" : await suggestedWebsiteUrl(req.user.id),
      pages: pages.map((row) => pageApi(row)),
      runs: runs.map(runApi),
      conflicts,
      stats: {
        indexed: (counts.indexed || 0) + (counts.updated || 0) + (counts.unchanged || 0),
        failed: counts.failed || 0,
        removed: counts.removed || 0,
        discovered: pages.length,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.put("/website", requireOwnerAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        websiteUrl: z.string().trim().max(300).optional().default(""),
        enabled: z.boolean().optional().default(true),
        intervalHours: z.coerce.number().min(6).max(168).optional().default(24),
      })
      .parse(req.body);
    const row = await saveSettings(req.user.id, body);
    res.json({
      settings: settingsApi(row),
      message: row.enabled && row.website_url
        ? "Synchronisation is on. The scheduler crawls the website automatically and the assistant uses the new knowledge immediately."
        : "Synchronisation is paused. Existing website knowledge stays available to the assistant.",
    });
  } catch (error) {
    if (error?.code === "INVALID_URL" || error?.code === "BLOCKED_HOST") {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    next(error);
  }
});

/* Starting a run returns immediately: a real site can take a minute to read,
   and the dashboard polls for progress instead of holding an HTTP request open
   until a proxy times it out. */
router.post("/website/sync", requireOwnerAuth, async (req, res, next) => {
  try {
    if (isSyncRunning(req.user.id)) {
      return res.status(409).json({ error: "A synchronisation is already running.", code: "SYNC_RUNNING" });
    }
    const settings = await ensureSettings(req.user.id);
    if (!settings?.website_url) {
      return res.status(400).json({ error: "Add the website address to synchronise first.", code: "NO_WEBSITE" });
    }
    runWebsiteSync(req.user.id, { trigger: "manual" }).catch((error) => {
      console.error(`[website-sync] manual run for ${req.user.id} failed: ${error.message}`);
    });
    res.status(202).json({ started: true, message: "Reading the website now. This page updates as pages are indexed." });
  } catch (error) {
    next(error);
  }
});

router.post("/website/pages/:id/retry", requireOwnerAuth, async (req, res, next) => {
  try {
    const page = await retryPage(req.user.id, req.params.id);
    res.json({ page, message: `${page.title} was read again and indexed.` });
  } catch (error) {
    if (error?.status === 404) return res.status(404).json({ error: error.message });
    if (error?.code === "BLOCKED_HOST" || error?.code === "OFF_SITE") {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    next(error);
  }
});

router.post("/website/conflicts/:id/resolve", requireOwnerAuth, async (req, res, next) => {
  try {
    const row = await one(
      "update website_sync_conflicts set resolved_at = now() where id = $1 and user_id = $2 returning id",
      [req.params.id, req.user.id]
    );
    if (!row) return res.status(404).json({ error: "That conflict was not found." });
    res.json({ ok: true, message: "Marked as reviewed." });
  } catch (error) {
    next(error);
  }
});

/* ---------- test the assistant before publishing ---------- */

router.post("/test", requireOwnerAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        assistantId: z.string().uuid().optional(),
        question: z.string().trim().min(2, "Type a question first.").max(600),
        /* Preview what the assistant would read without calling the model or
           spending credits — used by the synchronisation checks. */
        dryRun: z.boolean().optional().default(false),
      })
      .parse(req.body);

    let assistant = null;
    if (body.assistantId) {
      assistant = await ownedAssistant(req.user.id, body.assistantId);
    } else {
      assistant = await one(
        "select * from assistants where user_id = $1 order by created_at asc limit 1",
        [req.user.id]
      );
    }
    if (!assistant) {
      return res.status(400).json({
        error: "Create an AI assistant first, then you can test it against your knowledge base.",
        code: "NO_ASSISTANT",
      });
    }

    /* A dry run is a read-only preview of the knowledge that would be used.
       It calls no model and costs nothing, so it is not gated by the billing
       check — the account owner is inspecting their own knowledge base. */
    if (body.dryRun) {
      const preview = await loadKnowledgeBase(req.user.id, {
        assistantId: assistant.id,
        question: body.question,
      });
      return res.json({
        dryRun: true,
        sources: preview.sources,
        grounded: preview.sources.length > 0,
        website: preview.website,
        characters: preview.knowledge.reduce((total, item) => total + String(item.content || "").length, 0),
      });
    }

    try {
      await requireActiveAiAccount(req.user.id);
    } catch (accountError) {
      return res.status(accountError.status || 503).json({ error: accountError.message, code: accountError.code });
    }

    const context = await loadKnowledgeBase(req.user.id, {
      assistantId: assistant.id,
      question: body.question,
    });

    const system = buildSystemPrompt({
      assistant,
      business: context.business,
      knowledge: context.knowledge,
      businessContext: context.businessContext,
      website: context.website,
    });

    const result = await complete({ system, messages: [{ role: "user", content: body.question }] });

    await addTokenUsage(req.user.id, 3);
    await recordAiCost(req.user.id, result.usage, { source: "knowledge-test" });

    res.json({
      answer: result.text,
      sources: context.sources,
      grounded: context.sources.length > 0,
      note: context.sources.length
        ? "This answer was generated from the information you have saved."
        : "No business information is saved yet, so the assistant had nothing to answer from. Add business information, products or FAQs and test again.",
    });
  } catch (error) {
    next(error);
  }
});

export default router;
