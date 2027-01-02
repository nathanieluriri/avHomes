import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  NotFoundError,
  databaseConfig,
  getEnv,
  requestOrigin,
  toResponse,
  type AppEnv,
  type AiBinding,
  type Mailer,
} from "@avhomes/core";
import { getDb, type Db } from "@avhomes/db";
import {
  hasDomain,
  isVideoUrl,
  type Domain,
  type EmailTemplateKey,
  type FundKind,
  type NotificationInput,
  type NotificationKind,
  type PushMessage,
} from "@avhomes/contracts";
import { pushRoutes, pushToConsole, pushToUsers, sentWithin } from "@avhomes/push";
import {
  applicationAdminRoutes,
  applicationPublicRoutes,
  authRoutes,
  clerkRoutes,
  companyRoutes,
  partnerAdminRoutes,
  passwordRoutes,
  rolePermissions,
  sendTemplate,
  sessionMiddleware,
  teamRoutes,
} from "@avhomes/identity";
import { auditRoutes, auditTrail } from "@avhomes/audit";
import {
  authorize,
  settleListing,
  unsettleListing,
  getPropertyById,
  listProperties,
  listingFacts,
  listingsAdminRoutes,
  listingsPublicRoutes,
  partnerListingUsage,
  reassignPartnerListings,
  setPartnerHold,
} from "@avhomes/listings";
import { contentAdminRoutes, contentPublicRoutes } from "@avhomes/content";
import {
  cloudinaryStorage,
  localFileStorage,
  mediaPublicRoutes,
  mediaRoutes,
  sniffImage,
  vercelBlobStorage,
  type StoragePort,
} from "@avhomes/media";
import { enquiriesAdminRoutes, enquiriesPublicRoutes } from "@avhomes/enquiries";
import {
  appMailer,
  ensureMailWatch,
  senderChosen,
  signatureRoutes,
  emailTemplateRoutes,
  renderEmail,
  mailFailureRoutes,
  mailQueueCronRoutes,
  mailQueueRoutes,
  queueTransport,
  mailHookRoutes,
  mailSettingsRoutes,
  mailWatchRoutes,
  mailboxRoutes,
  mailStateRoutes,
  readPublicSettings,
  readTemplate,
  settingsPublicRoutes,
  settingsRoutes,
  type MailFailureHook,
  type NewMail,
} from "@avhomes/settings";
import { feedbackRoutes } from "@avhomes/feedback";
import { analyticsPublicRoutes } from "@avhomes/analytics";
import {
  audienceAdminRoutes,
  audiencePublicRoutes,
  newsletterArticle,
  missedNewsletters,
  newsletterSource,
  recentNewsFor,
  subscribeAddress,
  unsubscribePublicRoutes,
  unsubscribedAmong,
  welcomeBuyer,
} from "@avhomes/audience";
import {
  activeMarketerContacts,
  currentMarketer,
  marketingAdminRoutes,
  marketingAppRoutes,
  planAdminRoutes,
  planAppRoutes,
  planCronRoutes,
  marketingPublicRoutes,
  resendInvites,
  toolsAdminRoutes,
  toolsAppRoutes,
  whatsappRedirectRoutes,
  readMarketingSettings,
  type MarketingDeps,
  type RecentListing,
} from "@avhomes/marketing";
import { accrueForDeal, fundsRoutes, reverseForDeal } from "@avhomes/funds";
import { dashboardRoutes } from "./dashboard";
import { analyticsConsoleRoutes } from "./analytics";
import { accountsRoutes } from "./accounts";
import { healthRoutes } from "./health";
import { awaitingCloseRoutes } from "./awaiting-close";
import { tutorialsRoutes } from "./tutorials";
import { developerNotifier, notificationsRoutes } from "./notifications";
import { getWorkerBindings, type WorkerBindings } from "./worker-env";
import { assistantRoutes } from "@avhomes/assistant";

/**
 * The composition root.
 *
 * A FACTORY, not a module-scope singleton with baked-in dependencies. Two things
 * force it: the rate limiter must bound the DEPLOYMENT rather than one instance,
 * and the only honest way to test that is to build two apps over one database;
 * and a suite has to be able to supply its own handle without an environment
 * variable per file.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * READING THIS FILE TOP TO BOTTOM IS READING THE THREAT MODEL.
 *
 * The ORDER of the `use` and `route` calls below IS the security model. A router
 * mounted above `sessionMiddleware` is STRUCTURALLY incapable of reading a
 * cookie, because the middleware that would set one has not run and cannot be
 * reached from inside it. That is a guarantee; "we remembered not to read the
 * session" is a convention.
 * ═══════════════════════════════════════════════════════════════════════════
 */

export interface AppDeps {
  /**
   * The handle, or a factory. Defaulted to the cached Atlas client.
   *
   * NEVER CALLED AT CONSTRUCTION, and not eagerly per request either: it is
   * invoked by the first `currentDb(c)` of a request and memoised for the rest.
   * So importing this module demands no MONGODB_URI, and a request with no
   * reason to touch the database never builds a client.
   */
  db?: Db | (() => Promise<Db>);
  /**
   * One transport for the whole deployment, so a suite injecting a recorder for
   * invites gets enquiry mail through the same recorder rather than a second,
   * invisible one. The default reads nothing at construction.
   */
  mailer?: Mailer;
  storage?: StoragePort;
  /** Workers AI binding, or a lazy resolver for request-scoped Worker bindings. */
  ai?: AiBinding | (() => AiBinding | undefined);
}

/**
 * Every router registers WITH this prefix.
 *
 * The Next.js catch-all at `src/app/api/[[...route]]/route.ts` passes the path
 * through unmodified, so a route mounted at `/posts` would be unreachable in
 * production while every in-process test asking for `/api/posts` still passed.
 */
export const API_PREFIX = "/api";

/**
 * New listings for the marketer app's Updates carousel, read through the listings
 * package's own public query.
 *
 * A port, because @avhomes/marketing may not know the properties collection
 * exists. `live` only, and sorted by when each went public: a card asking
 * marketers to share a home already under offer spends their afternoon on a
 * buyer who cannot have it.
 */
async function recentListings(db: Db, sinceMs: number, limit: number): Promise<RecentListing[]> {
  const page = await listProperties(db, { sort: "newest", limit, status: "live" });
  return page.items
    .filter((property) => property.publishedAt !== null && property.publishedAt >= sinceMs)
    .map((property) => ({
      id: property.id,
      title: property.title,
      city: property.city,
      imageUrl: property.images.find((url) => !isVideoUrl(url)) ?? "",
      publishedAt: property.publishedAt ?? sinceMs,
      /* So the app's card can quote what this listing really pays rather than AV
         Homes' own rate on somebody else's house. */
      ownership: property.ownership,
    }));
}

/* ═════════════════════════════ push, the ports ═════════════════════════════ */

/*
 * Who in the console hears about each kind of inbox notification. The
 * developer's own requests stay with developers; anything from the partner app
 * goes to everyone who works Marketers, the owner included, who never got the
 * developer inbox rows.
 */
const NOTIFY_AUDIENCE: Record<NotificationKind, Domain | "developer"> = {
  "quota-request": "developer",
  "note-created": "developer",
  "note-updated": "developer",
  "template-request": "developer",
  "marketing-deal": "marketing",
  "marketing-issue": "marketing",
  "marketing-bank": "marketing",
};

function consolePush(db: Db, input: NotificationInput): Promise<void> {
  return pushToConsole(
    db,
    NOTIFY_AUDIENCE[input.kind],
    { kind: input.kind, title: input.title, body: input.body, url: input.href },
    { exceptUserId: input.actorId, urgency: input.kind.startsWith("marketing-") ? "high" : "normal" },
  );
}

/** One notification per delivery, naming the sender when there is one message and counting when there are more. */
function announceMail(db: Db, mail: NewMail): Promise<void> {
  const [first] = mail.messages;
  if (!first) return Promise.resolve();
  const who = (m: NewMail["messages"][number]) => m.fromName.trim() || m.fromAddress || "Someone";
  const one = mail.messages.length === 1;
  const names = [...new Set(mail.messages.map(who))];
  return pushToConsole(
    db,
    "danger",
    {
      kind: "mail-received",
      title: one ? who(first) : `${mail.messages.length} new emails to ${mail.address}`,
      body: one
        ? first.subject.trim() || "(no subject)"
        : `From ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}.`,
      url: one
        ? `/admin/mail?mailbox=${encodeURIComponent(mail.mailboxId)}&open=${encodeURIComponent(`INBOX:${first.uid}`)}`
        : `/admin/mail?mailbox=${encodeURIComponent(mail.mailboxId)}`,
      tag: one ? `mail-${mail.mailboxId}-${first.uid}` : `mail-${mail.mailboxId}`,
    },
    { urgency: "high", ttlSeconds: 6 * 60 * 60 },
  );
}

/** A mail outage is one notification every half hour, not one per refused message. */
const announceMailFailure: MailFailureHook = async (db, failures) => {
  const [first] = failures;
  if (!first || (await sentWithin(db, "mail-failed", 30 * 60 * 1000))) return;
  await pushToConsole(
    db,
    "danger",
    {
      kind: "mail-failed",
      title: failures.length === 1 ? `An email to ${first.to} did not send` : `${failures.length} emails did not send`,
      body: first.reason,
      url: "/admin/settings#unsent-mail",
      tag: "mail-failed",
    },
    { urgency: "high" },
  );
};

const requestDbs = new WeakMap<WorkerBindings, Promise<Db>>();

/** One connection per Worker request, however many times the mailer and the routes ask for it. */
function requestDb(): Promise<Db> {
  const request = getWorkerBindings();
  if (!request) return getDb(databaseConfig());
  const open = requestDbs.get(request);
  if (open) return open;
  const fresh = getDb(databaseConfig()).catch((err: unknown) => {
    requestDbs.delete(request);
    throw err;
  });
  requestDbs.set(request, fresh);
  return fresh;
}

export function createApp(deps: AppDeps = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const resolveDb: () => Promise<Db> =
    typeof deps.db === "function"
      ? deps.db
      : deps.db
        ? async () => deps.db as Db
        : requestDb;

  const resolveAi = (): AiBinding | undefined =>
    typeof deps.ai === "function" ? deps.ai() : (deps.ai ?? getWorkerBindings()?.AI);

  /* The Hostinger mailbox chosen in Settings when a key is set, else the Resend
     environment. Reads settings at send time, never at construction. */
  const mailer = deps.mailer ?? appMailer(resolveDb, { onFailure: announceMailFailure });
  const templateMail = {
    mailer,
    render: (db: Db, key: EmailTemplateKey, text: Record<string, string>) => renderEmail(db, key, { text }),
  };
  /* The developer inbox row and email as before, then a push to whoever works the area. */
  const inbox = developerNotifier(mailer);
  const notify = async (db: Db, input: NotificationInput): Promise<void> => {
    await inbox(db, input);
    await consolePush(db, input);
  };
  /* The partner app's phones. pushToUsers never throws. */
  const tell = async (
    db: Db,
    userIds: string[],
    message: PushMessage,
    options?: { urgency?: "high" | "normal" },
  ): Promise<void> => {
    await pushToUsers(db, userIds, "m", message, options);
  };

  /*
   * The funds' display names, which an admin can rename and which live in
   * marketing's settings document.
   *
   * A port rather than an import, for the rule that holds the whole layout up:
   * @avhomes/funds may not know @avhomes/marketing exists. A renameable label is
   * a thin reason to cross that line, and crossing it thinly is how a layout
   * stops being one.
   */
  const fundNames = async (db: Db): Promise<Record<FundKind, string>> => {
    const settings = await readMarketingSettings(db);
    return { reward: settings.rewardPoolName, foundation: settings.foundationName };
  };

  /*
   * THE CROSSINGS THE MONEY PATH NEEDS, all one-directional, all wired here
   * because this is the only file allowed to know both halves of a seam.
   *
   *   marketing -> funds      a settled deal's two fund shares, and their reversal
   *   marketing -> listings   whose property it is, and closing it once sold
   *   funds     -> marketing  crediting a prize winner through the pay run
   *
   * `listingFacts` is the load-bearing one. It is how `ownership` reaches a
   * commission calculation without ever passing through a request body, which is
   * what stops the person being paid from choosing their own rate.
   */
  const marketingPorts = {
    accrue: accrueForDeal,
    reverseFunds: reverseForDeal,
    listingFacts,
    closeListing: async (db: Db, input: { listingId: string; unitKey: string; dealId: string }) => {
      await settleListing(db, input);
    },
    reopenListing: async (db: Db, input: { listingId: string; unitKey: string; dealId: string }) => {
      await unsettleListing(db, input);
    },
  } satisfies Partial<MarketingDeps>;

  /* identity -> listings: what a company is using, holding its listings off the
     site, and handing a departed account's listings to its main account. */
  const partnerPorts = {
    listingUsage: partnerListingUsage,
    holdListings: setPartnerHold,
    reassignListings: reassignPartnerListings,
  };

  /*
   * The image store, chosen by configuration rather than by which token happens
   * to be set. Guessing from a token's presence makes a missing token look like
   * a deliberate choice, and the failure is uploads silently going somewhere
   * nobody expects.
   *
   * `local` writes to a directory and serves it back through the public route
   * below. It is a DEVELOPMENT store: a serverless filesystem is read only
   * apart from a per-instance /tmp, so anything deployed needs a real store.
   * `cloudinary` is the default and the one every deployment uses; `blob` is
   * kept because images uploaded to it before the switch still resolve.
   *
   * Resolved once at construction, not per request, so the whole application
   * cannot disagree with itself about where an image went.
   */
  const env = getEnv();
  const storage =
    deps.storage ??
    (env.IMAGE_STORAGE === "local"
      ? localFileStorage(env.IMAGE_LOCAL_DIR, `${API_PREFIX}/public/images`)
      : env.IMAGE_STORAGE === "blob"
        ? vercelBlobStorage()
        : cloudinaryStorage());

  /* ═════════════════ 1. request id, before everything ═════════════════ */

  /*
   * Minted here and NEVER read from the request. Echoing a caller-supplied
   * X-Request-Id would let anyone write arbitrary ids into the log and collide
   * them with somebody else's incident.
   */
  app.use("*", async (c, next) => {
    const id = randomUUID();
    c.set("requestId", id);
    c.set("ai", resolveAi());
    c.set("waitUntil", getWorkerBindings()?.waitUntil);
    await next();
    c.res.headers.set("x-request-id", id);
  });

  /* ═════════════════ 2. the one error table ═══════════════════════════ */

  app.onError((err, c) =>
    toResponse(err, { requestId: c.get("requestId") ?? "", method: c.req.method, path: c.req.path }),
  );

  /*
   * An unrouted path answers with the same shape as everything else, and the
   * client's retry policy stops on a 404 either way, so a typo'd URL fails
   * immediately instead of being retried as a transient error.
   */
  app.notFound((c) =>
    toResponse(new NotFoundError(c.req.path), {
      requestId: c.get("requestId") ?? "",
      method: c.req.method,
      path: c.req.path,
    }),
  );

  /* ═════════════════ 3. health, ABOVE the database ════════════════════ */

  /*
   * A liveness probe that cannot answer without MONGODB_URI reports the
   * environment, not the process.
   */
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true }));

  /* ═════════════════ 4. the lazy database factory ═════════════════════ */

  /*
   * Publishes a CLOSURE. Nothing is dialled here, so this middleware cannot
   * fail, and a request that never touches the database (an unrouted path, an
   * anonymous 401, a forged-origin 403) never builds a client. Its answer
   * therefore cannot be turned into a 500 by an environment it did not need.
   */
  app.use(`${API_PREFIX}/*`, async (c, next) => {
    let handle: Promise<Db> | null = null;
    c.set("dbFactory", () => (handle ??= resolveDb()));
    await next();
  });

  /* ═════════════════ 5. machine callbacks ════════════════════════════ */

  /*
   * A route belongs here only if it is a server-to-server POST that carries its
   * own cryptographic authority AND reads no cookie.
   *
   * Reading a cookie is the single thing that would make such a route unsafe,
   * because CSRF borrows a victim's AMBIENT authority and a route that reads no
   * cookie has none to borrow.
   *
   * The one tenant is Hostinger's new-mail webhook. Its authority is the bearer
   * secret Hostinger was given when the webhook was made, checked against the
   * sealed copy before anything is read.
   */
  app.route(API_PREFIX, mailHookRoutes({ onNewMail: announceMail }));
  app.route(
    API_PREFIX,
    mailQueueCronRoutes({
      transport: deps.mailer ?? queueTransport(resolveDb),
      bulk: newsletterSource,
      onFailure: announceMailFailure,
    }),
  );
  /* The daily plan reminders. Its authority is the platform's CRON_SECRET bearer; it reads no cookie. */
  app.route(
    API_PREFIX,
    planCronRoutes({
      notify,
      tell,
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      officeEmail: async (db) => (await readPublicSettings(db)).contactEmail,
    }),
  );

  /* ═════════════════ 6. public reads, ABOVE sessionMiddleware ═════════ */

  /*
   * Every response under these routers carries `Cache-Control: public`, so a
   * shared cache may store one and hand it to a different reader. A cacheable
   * response that is ABLE to vary by cookie is one edit away from serving one
   * visitor's view to another.
   *
   * Mounted here, `c.get('user')` is undefined on every request that reaches
   * them: the middleware that would resolve a session has not run and cannot be
   * reached from inside. Cookieless BY CONSTRUCTION.
   */
  app.route(API_PREFIX, listingsPublicRoutes());
  app.route(API_PREFIX, contentPublicRoutes());

  /*
   * Image bytes, when the active store keeps them somewhere only this process
   * can see. Mounted here for the same reason as its neighbours: a public image
   * must not be able to vary by who is asking, and above the session middleware
   * it structurally cannot.
   *
   * Registered unconditionally. The route itself answers 404 when the store has
   * no read path, which keeps the mount list the same on every deployment
   * rather than making the route table depend on an environment variable.
   */
  app.route(API_PREFIX, mediaPublicRoutes({ storage }));

  /* ═════════════════ 7. the public mutations ═════════════════════════ */

  /*
   * THERE IS NO ORIGIN ALLOW-LIST. The app answers on whatever host it is
   * reached at, by choice, so there is nothing here refusing a request for the
   * Origin header it carried.
   *
   * What still protects the admin's authenticated writes is the session cookie
   * itself: `SameSite=Lax` means a browser does not attach it to a cross-site
   * form post, fetch or XHR, and in production the cookie also carries the
   * `__Host-` prefix, so it is bound to this exact host over HTTPS. The three
   * routers below read no session at all, so they have no ambient authority to
   * borrow in the first place.
   */

  /*
   * The contact form. A public write, so it is NOT in the cacheable router
   * above: putting a mutation there would put "may be stored by a shared cache"
   * and "creates a document" in one file.
   *
   * It reads no session, so being driven from another page buys a caller
   * nothing they could not do by posting the form themselves.
   */
  app.route(
    API_PREFIX,
    enquiriesPublicRoutes({
      mailer,
      announce: (db, message) => pushToConsole(db, "enquiries", message, { urgency: "high" }),
    }),
  );

  /*
   * The visit beacon, in the same slot and for the same two reasons. It is a
   * public mutation that reads no cookie, so it stays ABOVE sessionMiddleware,
   * where being cookieless is structural rather than a thing the handler
   * remembered. Its numbers are rate limited rather than origin gated.
   */
  app.route(API_PREFIX, analyticsPublicRoutes());

  /*
   * The subscribe intake, in the same slot and for the same two reasons as its
   * neighbours. It is a public write that reads no cookie, so it stays ABOVE
   * sessionMiddleware, where being cookieless is structural rather than a thing
   * the handler remembered.
   */
  app.route(API_PREFIX, audiencePublicRoutes({ mailer }));
  app.route(API_PREFIX, unsubscribePublicRoutes());
  app.route(API_PREFIX, settingsPublicRoutes());

  /*
   * The marketer's join page and its two doors, in this slot for the same
   * reason as the subscribe intake: nothing here reads a cookie. Signing up
   * WRITES one, which is a different thing and is safe above the gate.
   */
  app.route(
    API_PREFIX,
    marketingPublicRoutes({
      tell,
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      subscribe: (db, email, ctx) =>
        subscribeAddress(db, mailer, { email, source: "marketer-signup", origin: ctx.origin, resubscribe: false }, ctx),
    }),
  );
  /* Applying to list property. A public MUTATION, so it sits here rather than in
     the cacheable /public/* router, the same placement the enquiry intake has. */
  app.route(
    API_PREFIX,
    applicationPublicRoutes({ ...templateMail, announce: (db, message) => pushToConsole(db, "team", message) }),
  );

  /* ═════════════════ 9. session, the domain gate, then the audit trail ═════════ */

  app.use(`${API_PREFIX}/*`, sessionMiddleware());
  app.use(`${API_PREFIX}/*`, rolePermissions());

  app.route(
    API_PREFIX,
    assistantRoutes({
      dispatchToApp: async (request) => app.fetch(request),
    }),
  );

  /*
   * BELOW rolePermissions, not above it: a request the domain gate refuses
   * never happened as far as the data is concerned, and recording correctly
   * rejected attempts would fill the log with noise that looks like activity.
   */
  app.use(`${API_PREFIX}/*`, auditTrail());

  /* ═════════════════ 10. the authenticated surface ════════════════════ */

  app.route(API_PREFIX, authRoutes({ mailer }));

  /*
   * BOTH doors are mounted, and each refuses with a 501 when it is not the
   * active one. Mounting only the active door would make `activeDoor()` a
   * construction-time decision, so a deployment that gained Clerk keys would
   * keep serving the password door until something rebuilt the app object.
   */
  app.route(API_PREFIX, clerkRoutes());
  app.route(API_PREFIX, passwordRoutes({ mailer }));

  app.route(API_PREFIX, teamRoutes(templateMail));
  app.route(API_PREFIX, applicationAdminRoutes(templateMail));
  app.route(API_PREFIX, partnerAdminRoutes({ ...templateMail, ...partnerPorts }));
  app.route(API_PREFIX, companyRoutes({ ...templateMail, ...partnerPorts }));
  /*
   * BEFORE listingsAdminRoutes, deliberately. Its second route, GET
   * /admin/properties/:id/history, sits on a path listingsAdminRoutes also
   * claims a piece of, and Hono resolves two routers claiming one path by
   * registration order. The only route that package registers on a fourth
   * path segment is POST /admin/properties/:id/:op, a different method, so
   * there is nothing on GET for it to collide with today. Mounted first
   * anyway: a GET ever added to that same shape would be the one shadowed,
   * not this route.
   */
  /* A listing's history names who changed it, so a partner reads it only for a
     listing they could open, by the same rule the editor itself uses. */
  app.route(
    API_PREFIX,
    auditRoutes({
      canReadListing: async (db, user, listingId) => {
        const listing = await getPropertyById(db, listingId);
        return listing !== null && authorize(listing, user, "read");
      },
    }),
  );
  app.route(API_PREFIX, listingsAdminRoutes());
  app.route(API_PREFIX, contentAdminRoutes());
  app.route(API_PREFIX, mediaRoutes({ storage, notify }));
  /*
   * The inbox takes the mailer because a reply is not only a row: it mails the
   * buyer the transcript, which is the only durable copy of a conversation that
   * otherwise lives in one browser's storage.
   */
  app.route(API_PREFIX, enquiriesAdminRoutes({ mailer }));
  app.route(API_PREFIX, settingsRoutes());
  /* Owner and developer only: `/api/admin/settings/mail` and `/api/admin/mail`
     both fall to the gate's `danger` catch-all, and each route repeats it. */
  app.route(API_PREFIX, mailSettingsRoutes({ mailer }));
  app.route(API_PREFIX, mailboxRoutes());
  app.route(API_PREFIX, mailStateRoutes());
  app.route(API_PREFIX, mailWatchRoutes());
  app.route(
    API_PREFIX,
    mailFailureRoutes({
      mailer,
      senders: [
        missedNewsletters,
        {
          find: async (db, subject) =>
            (await readTemplate(db, "property-partner-whatsapp")).subject === subject ? "whatsapp" : null,
          send: (db, _id, emails, ctx) =>
            resendInvites({ mail: (at, to, key, text, c) => sendTemplate(templateMail, at, to, key, text, c) }, db, emails, ctx),
        },
      ],
    }),
  );
  app.route(API_PREFIX, mailQueueRoutes());
  app.route(API_PREFIX, signatureRoutes({ senderChosen }));
  app.route(API_PREFIX, emailTemplateRoutes({ mailer, origin: requestOrigin, notify }));
  /*
   * A newsletter reaches the partner app too: a push to every active marketer's
   * phone, and a row in their Alerts, unless that address unsubscribed. Both
   * sides are read here, because audience may not know marketing exists.
   */
  app.route(
    API_PREFIX,
    audienceAdminRoutes({
      mailer,
      partners: activeMarketerContacts,
      announce: async (db, letter) => {
        const people = await activeMarketerContacts(db);
        const left = await unsubscribedAmong(db, people.map((person) => person.email));
        const ids = people.filter((person) => !left.has(person.email)).map((person) => person.userId);
        await tell(
          db,
          ids,
          { kind: "newsletter", title: letter.subject, body: letter.summary, url: `/m/news/${letter.id}`, tag: `news-${letter.id}` },
          { urgency: "normal" },
        );
      },
    }),
  );
  /* The marketer app first, then the console's side of the same feature. The
     app's routes are the only admin-tier surface a marketer role can reach,
     which is why they live under /api/marketing and not /api/admin. */
  app.route(
    API_PREFIX,
    marketingAppRoutes({
      storage,
      sniff: sniffImage,
      notify,
      tell,
      recentListings,
      recentNews: recentNewsFor,
      newsletterFor: (db, input) => newsletterArticle(db, input.origin, input.id, input.email),
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      officeEmail: async (db) => (await readPublicSettings(db)).contactEmail,
      ...marketingPorts,
    }),
  );
  app.route(
    API_PREFIX,
    planAppRoutes({
      notify,
      tell,
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      ...marketingPorts,
    }),
  );
  app.route(API_PREFIX, toolsAppRoutes(currentMarketer));
  app.route(API_PREFIX, toolsAdminRoutes({ tell }));
  app.route(
    API_PREFIX,
    marketingAdminRoutes({
      notify,
      tell,
      welcomeBuyer: (db, input, ctx) => welcomeBuyer(db, mailer, input, ctx),
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      directMail: async (db, input, ctx) => {
        try {
          await mailer.assertConfigured();
        } catch {
          return "unconfigured";
        }
        try {
          const email = await templateMail.render(db, "property-partner-message", input.text);
          await mailer.send({ to: input.to, replyTo: input.replyTo, subject: email.subject, text: email.text, html: email.html });
          return "sent";
        } catch (err) {
          console.error("[mail]", JSON.stringify({ ...ctx, message: err instanceof Error ? err.message : String(err) }));
          return "failed";
        }
      },
      ...marketingPorts,
    }),
  );
  app.route(
    API_PREFIX,
    planAdminRoutes({
      notify,
      tell,
      mail: (db, to, key, text, ctx) => sendTemplate(templateMail, db, to, key, text, ctx),
      ...marketingPorts,
    }),
  );
  /* After the session, so a partner opening their own link is told apart from a forward. Requires nothing. */
  app.route(API_PREFIX, whatsappRedirectRoutes());
  /* The funds sit beside marketing because that is what feeds them, and they take
     their display names from marketing's settings as a port rather than an
     import: a renameable label is not a reason for one feature package to know
     another. */
  app.route(API_PREFIX, fundsRoutes({ names: fundNames }));
  app.route(API_PREFIX, accountsRoutes({ names: fundNames }));
  app.route(API_PREFIX, feedbackRoutes({ notify }));
  app.route(API_PREFIX, tutorialsRoutes());
  app.route(API_PREFIX, notificationsRoutes());
  /* A person's own devices, at /api/push so the partner app reaches it, and the
     key pair at /api/admin/push, which the gate keeps to owner and developer.
     The first console device an owner or developer turns on from the live site
     points the mailboxes' webhooks here, so new mail announces itself. */
  app.route(
    API_PREFIX,
    pushRoutes({
      onConsoleDevice: async (db, user, origin) => {
        if (hasDomain(user.role, "danger")) await ensureMailWatch(db, origin);
      },
    }),
  );

  /*
   * LAST, and the position is not arbitrary. Hono resolves two routers claiming
   * one path by registration order, so this sits under the same `/admin` prefix
   * the feature routers already use, registered after all of them, where a
   * collision would be THIS router losing rather than this router shadowing an
   * existing route.
   */
  app.route(API_PREFIX, dashboardRoutes());
  /* Beside the dashboard, and last for the same reason: both mount under the
     `/admin` prefix the feature routers already use, registered after them, where
     a collision is this router losing rather than shadowing an existing route. */
  app.route(API_PREFIX, analyticsConsoleRoutes());
  app.route(API_PREFIX, healthRoutes());
  // Sold listings still advertised: needs deals and listings both, so it is answered here.
  app.route(API_PREFIX, awaitingCloseRoutes());

  return app;
}

/** The real thing, for the Next.js entrypoint and for scripts. */
export const app = createApp();
