=======
AVHomes
=======

Real estate site, API and admin console for AVHomes, built on Next.js 16 over
MongoDB and deployed to Vercel as a single project.

Getting started
===============

.. code-block:: bash

   npm install
   cp .env.example .env.local     # fill in MONGODB_URI and SESSION_SECRET,
                                  # and set IMAGE_STORAGE=local for uploads
   npm run db:migrate
   npm run db:bootstrap-owner -- --email you@example.com --name "Your Name" --password "twelve chars min" --apply
   npm run dev

Visit http://localhost:3000 for the site and http://localhost:3000/admin for the
console.

The site renders with **no environment at all**: every read falls back to the
bundled fixtures in ``src/lib/demo-data.ts`` and says so in the log. That is what
makes ``npm run build`` a release gate that tests the code rather than the
environment.

Layout
======

One Next.js application, one Vercel project, one origin. The API is mounted at
``/api`` inside it, so the site, the console and the API share a cookie and there
is no CORS surface anywhere.

.. code-block:: text

   src/app/(site)/     the marketing site        /, /listings, /posts, /contact
   src/app/admin/      the console               /admin/*
   src/app/api/        the API entrypoint        /api/*
   packages/           the API itself

The API lives in npm workspaces under ``packages/``, in five tiers. The direction
is one way and it is the whole design:

.. code-block:: text

                packages/api          the ONLY package allowed to know
               /    |    |    \       both halves of any seam
       listings  content  media  enquiries    never import each other
               \    |    |    /
                   identity                   guards everyone attaches
                      |
                 core  +  db
                      |
                 contracts                    imports nothing; browser safe

============================  ================================================
Package                       Holds
============================  ================================================
``@avhomes/contracts``        Types, the role matrix, document validation,
                              money. The only package the browser compiles.
``@avhomes/core``             The error table, request parsing, keyset paging,
                              ids, environment, the mail port.
``@avhomes/db``               The cached MongoDB client, collection names, the
                              migration runner.
``@avhomes/identity``         Users, sessions, invites, partner companies, the
                              two auth doors and the domain gate.
``@avhomes/listings``         Properties, testimonials, site counters.
``@avhomes/content``          Posts, revisions, categories.
``@avhomes/media``            The image library and its storage port
                              (Cloudinary, Vercel Blob, or a local folder).
``@avhomes/enquiries``        Contact intake and the inbox.
``@avhomes/funds``            The two pots that belong to nobody: a community fund
                              and a quarterly prize. Append only, like the ledger.
``@avhomes/audit``            The audit middleware, its collection and reader.
``@avhomes/api``              ``createApp()``: the composition root.
============================  ================================================

Four rules hold that shape:

1. ``contracts`` imports nothing from another package. A server import there
   would ship the MongoDB driver to a phone.
2. Feature packages never import each other. Every crossing is a **port** with a
   loud default that throws, injected at ``packages/api``.
3. The composition root is a factory, not a module-level singleton, so a test can
   build two apps over one database.
4. The Next.js app imports exactly two packages: ``@avhomes/api`` on the server
   and ``@avhomes/contracts`` in the browser.

Mount order is the security model
=================================

Reading ``packages/api/src/app.ts`` top to bottom is reading the threat model.
A router mounted above ``sessionMiddleware`` is *structurally* incapable of
reading a cookie, because the middleware that would set one has not run and
cannot be reached from inside it. That is a guarantee. "We remembered not to read
the session" is a convention.

.. code-block:: text

    1. request id            minted here, never read from the request
    2. the error table       one implementation, every route answers through it
    3. GET /api/health       ABOVE the db factory: liveness must not need a URI
    4. lazy db factory       publishes a closure; nothing is dialled
   ------------------------------------------------------------------
    5. (machine callbacks)   the slot is empty on purpose
   ------------------------------------------------------------------
    6. GET /api/public/*     ABOVE sessionMiddleware. Cache-Control: public,
                             and cookieless BY CONSTRUCTION
   ------------------------------------------------------------------
    7. POST /api/enquiries   a public MUTATION, deliberately not cacheable
    8. sessionMiddleware     resolves the cookie to a user or null
    9. rolePermissions       the domain gate over URL prefixes
   10. auditTrail            BELOW the gate: a refused request changed nothing
                             and is not activity worth recording
   ------------------------------------------------------------------
   11. auth, team, listings, content, media, enquiries, dashboard

Authentication
==============

Two doors, and **exactly one is open at a time**. An always-live password
endpoint alongside single sign-on would be a standing bypass of whatever MFA the
provider enforces.

``GET /api/auth/door`` answers which one, at runtime. The Clerk door opens only
when ``CLERK_SECRET_KEY`` **and** ``NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`` are set
**and** the request did not arrive on a ``*.vercel.app`` alias, because a
production Clerk key refuses to load on a deploy alias and the symptom is a
blank screen.
Otherwise the password door is live. Either way, membership is invite only and
one ``admit()`` decides it.

The way back in when the last owner is locked out is
``npm run db:bootstrap-owner``. That is why the password door has no reset flow.

Partner companies
=================

A partner is a company outside AV Homes that lists its own property. Its
accounts share its listings, photographs and numbers, scoped by the
company's id, never by who created a row. The main account adds and removes
staff; AV Homes approves the company, sets its limits (listings not yet
approved, live listings, staff seats) and can suspend it, which signs every
account out and holds its listings off the public site. Partner accounts are
managed on their company's page under Partners, never on the Team screen. The
migrations run against production in order, ``0016`` then ``0017``, before the
code is live: the audit middleware logs a failed insert rather than failing the
request, so a partner action taken before ``0017`` widens the audit validator
succeeds and leaves no row behind it.

Environment
===========

``.env*`` is gitignored, so this table is the reference rather than a checked-in
example file. Nothing here is read at import or at construction: every value
defaults to empty and is checked at the point of use, so the build runs with none
of it and a missing capability answers 501 naming the variable to set.

==================================  ==========  =============================================
Variable                            Needed for  Notes
==================================  ==========  =============================================
``MONGODB_URI``                     storage     Atlas connection string. Network access must
                                                allow ``0.0.0.0/0``: serverless functions have
                                                no stable egress IP, so security rests on
                                                SCRAM and TLS.
``MONGODB_DB``                      storage     Defaults to ``avhomes``.
``SESSION_SECRET``                  sessions    At least 32 characters, refused rather than
                                                padded. ``openssl rand -base64 32``
``CLERK_SECRET_KEY``                SSO         Both, on a custom domain, switch the admin to
``NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY``           Clerk. Otherwise the password door is live.
``CLOUDINARY_URL``                  uploads     cloudinary://<key>:<secret>@<cloud_name>, one
                                                string from the Cloudinary dashboard.
``IMAGE_STORAGE``                   uploads     Defaults to ``cloudinary``. ``local`` writes to
                                                a folder for development; ``blob`` is kept so
                                                images uploaded before the switch resolve.
``BLOB_READ_WRITE_TOKEN``           legacy      Only when ``IMAGE_STORAGE=blob``.
``RESEND_API_KEY``                  mail        Invites still work without mail: the URL is
``MAIL_FROM``                                   returned so it can be sent by hand.
``ENQUIRY_NOTIFY_TO``               mail        Where a new enquiry is announced. Empty means
                                                do not send.
``AVHOMES_DEBUG_ERRORS``            debugging   ``1`` adds a ``debug`` block to every error
                                                response. On outside production; ``0`` forces
                                                it off.
==================================  ==========  =============================================

Errors
======

One table, in ``packages/core/src/errors.ts``. Two rules decide every row:

- **A 5xx is transient by a client's retry policy.** So an input that can never
  be accepted is a 4xx, or a caller spends thirty seconds re-asking a question
  with one permanent answer. Anything reaching 500 is a bug in the table.
- **Nothing outside the table is described to the caller in production.** The
  detail goes to the log beside the same ``requestId``.

Every response carries ``requestId`` in the body and ``x-request-id`` in the
headers. Outside production, or with ``AVHOMES_DEBUG_ERRORS=1``, it also carries
a ``debug`` block with the exception name, message and a trimmed stack.

MongoDB's own errors are translated rather than escaping as 500s: a duplicate key
becomes ``409 duplicate`` naming the field, a schema-validator rejection becomes
``400`` carrying the failing rule.

============================  =======  ==================================
Condition                     Status   Body
============================  =======  ==================================
Not authenticated             401      ``{error: 'unauthenticated'}``
Not permitted                 403      ``{error: 'forbidden', reason}``
Absent or destroyed           404      ``{error: 'gone'}``
Malformed                     400      ``{error: 'bad_request', detail, issues}``
Document invalid              422      ``{error: 'invalid_document', path, reason}``
CAS lost                      409      ``{error: 'stale_write', expected, actual, <entity>}``
Refused, no race              409      ``{error: 'precondition_failed', operation}``
Unique conflict               409      ``{error: 'duplicate', field}``
Rate limited                  429      ``{error: 'rate_limited', retryAfter}``
Not configured                501      ``{error: 'not_implemented', feature, hint}``
Dependency failed             502      ``{error: 'upstream_failed', service}``
Unhandled                     500      ``{error: 'internal'}``
============================  =======  ==================================

Data conventions
================

- **Timestamps are epoch-millisecond integers**, never a BSON date. The one
  exception is ``expiresAtDate``, written beside a real expiry solely so a TTL
  index can sweep the row; it is never read by the application.
- **Money is an integer in minor units** with its currency beside it. 100 kobo
  per naira.
- **Ids are prefixed, time-sortable strings**, never ``ObjectId``. An ObjectId
  serialises differently depending on the path it takes to JSON, so the id in a
  URL stops being the id in the document.
- **Soft delete is a nullable timestamp**, never a boolean.
- **Mutable aggregates carry a monotonic ``revision``**, and it is the CAS token.
  A write sends ``baseRevision``; a lost race is a 409 carrying the full current
  entity from a single re-read, so a client's "load theirs" needs no second
  request.
- **Every enum-ish field carries a JSON Schema validator**, which is the direct
  replacement for a SQL ``CHECK``. A TypeScript union is compile-time only.
- **Paging is keyset, never skip.** The cursor carries the sort key that minted
  it, and spending it under another sort is a 400. This is not defensive:
  MongoDB orders across BSON types, so the mismatch would silently return a
  *wrong page* rather than an error.
- **Never spread a request body into an update.** ``$set: {...body}`` is the
  Mongo-shaped equivalent of SQL injection.

Migrations
==========

MongoDB is schemaless; its indexes and validators are not.

.. code-block:: bash

   npm run db:migrate -- --dry    # what would run
   npm run db:migrate             # apply, then verify by querying the server

The runner reads the indexes back off the server afterwards rather than trusting
the file. Migrations are numbered ``.ts`` files under
``packages/db/src/migrations``; read the folder for the next number, never a
document.

Tutorials
=========

``/admin/tutorials`` teaches the everyday jobs: one short silent video per job,
with the captions burned in, and a "Try it now" that opens the job's real screen
with ``?spotlight=<id>`` so a guided walkthrough can take over there. The
catalogue is ``src/lib/admin/tutorials.ts``: each tutorial lists every domain its
walkthrough touches in ``requires``, and a member sees it only when their role
holds all of them. Progress (watched, done) is theirs alone, stored in
``tutorial_progress``, and is not written to the audit trail.

The media lives in ``public/tutorials``: ``<id>.mp4`` (1080p, no audio) and
``<id>.jpg``, its 1280 by 720 poster. The burned-in captions also exist as text
in ``src/lib/admin/tutorial-steps.ts``, generated by ``videos/_tools/steps.cjs``
from each video's timeline, and the player shows them as a step list that
follows the video. Regenerate that file whenever a video is re-cut.

The recordings are made from the real console, not a mock-up of it. The scripts
in ``videos/_tools`` drive the UI in headless Chrome against the local demo
stack: ``scripts/demo-server.mjs`` runs ``next dev`` on port 3300 against a
local ``mongod`` on port 27018, and sets those values itself (no env file
needed; they take precedence over ``.env.local``). The recorder does not send
``/api/admin`` requests to the API: it answers them from an in-memory mock,
seeded from that database when a run starts, so nothing a recording does is
written back.

.. code-block:: bash

   node scripts/demo-server.mjs                # the demo stack, in its own terminal
   . videos/_tools/env.sh                      # Chrome, puppeteer-core and ffmpeg paths
   node videos/_tools/record.cjs <scenario>    # raw footage, see videos/_tools/scenarios
   node videos/_tools/cut.cjs <name>           # the edit and its caption timeline
   node videos/_tools/compose.cjs <name>       # the titled, captioned composition

Deploying
=========

Vercel remains the standard Next.js deployment. The function pins the Node
runtime: password hashing uses ``node:crypto`` scrypt and the MongoDB driver
needs ``node:net`` and ``node:tls``, none of which exist on the edge runtime.

Cloudflare deployment
---------------------

The Cloudflare Worker is built from the same App Router source through Vinext.
``wrangler.jsonc`` is the authoritative Worker configuration and
``npm run deploy:vinext`` builds and deploys it. The custom ``worker/index.ts``
entry keeps the Workers AI binding in request scope without changing the plain
Next/Vercel runtime. ``VINEXT_KV_CACHE`` provides the persistent ISR data cache
required by Vinext's Cloudflare deployment preflight.

The GitHub repository must define these Actions secrets:

* ``CLOUDFLARE_API_TOKEN`` — scoped to the AV Homes Cloudflare account and Worker.
* ``CLOUDFLARE_ACCOUNT_ID`` — the account that owns ``avhomes-cloudflare``.
* ``MONGODB_URI`` — the production Atlas connection string used by the required
  pre-deploy migration step. ``MONGODB_DB`` is optional and defaults to ``avhomes``.

A successful ``Verify`` run on ``master`` deploys automatically. The workflow
applies and verifies all Mongo migrations before the Vinext preflight and build,
so assistant migrations ``0031`` to ``0033`` are present before its code goes
live. To deploy
manually, run the ``Deploy Cloudflare`` workflow from the GitHub Actions tab on
``master`` only. Runtime secrets such as ``MONGODB_URI`` and ``SESSION_SECRET``
also stay in Cloudflare and are never committed.

The mail queue
~~~~~~~~~~~~~~

Email is sent at once when the provider will take it. When the provider is rate
limiting or the daily limit set under Settings, Email delivery is used up, it
waits in ``mail_queue``. Newsletters always go through the queue, and stop at 80%
of the daily limit so replies and invites still have room. The Worker's cron in
``wrangler.jsonc`` drains it every minute through ``GET /api/cron/mail-queue``.
Anywhere else, call that route yourself with ``Authorization: Bearer $CRON_SECRET``.

MongoDB Atlas network access must allow ``0.0.0.0/0``, because serverless
functions have no stable egress IP. Security rests on SCRAM credentials and TLS.

A build reads the PREVIOUS deployment. Vercel fetches the project's own
production alias for page data, and that alias still answers from the
deployment currently live while the new one is being built. So the first build
after a field is added to anything under ``/api/public/`` reads an API that has
never heard of it: the value arrives ``undefined`` rather than empty, and one
TypeError inside a server component ends the export and the deployment with it.

Nothing under ``Verifying`` catches that by itself. CI and a local build both
run with no environment, so every read falls back to the bundled fixtures in
``src/lib/data.ts``, and those always carry the field that was just added. It
has cost two deployments so far: ``mapUrl`` on ``Property``, which took one
route down, and ``seo`` on settings, which is read in the ``(site)`` layout and
took every page under it down with it.

A wire type is therefore a promise the API cannot keep for exactly one build.
Anything ``src/lib/data.ts`` reads from ``/api/public/*`` has to survive its
field being absent, and the coalescing belongs at that boundary once rather than
at each call site. Mark the field optional on the wire shape even where it is
required on the type the site consumes. That gap is the deploy.

Verifying
=========

.. code-block:: bash

   npm run build       # the gate
   npm run typecheck
   npm run lint

``npm run typecheck`` rather than a bare ``tsc --noEmit``, because ``LayoutProps``,
``PageProps`` and ``RouteContext`` are globals Next generates into ``.next/types``
and tsconfig includes from there. On a clean checkout that directory does not
exist, so the root layout's ``LayoutProps<"/">`` resolves to nothing and the
compiler stops at TS2304 before it checks anything real. The script runs
``next typegen`` first, which writes those types in a couple of seconds without a
full build, so the three commands above pass in any order.

All three run with no environment, which is what makes them portable and what
makes them blind to the deployment note above. After adding a field to anything
under ``/api/public/``, build once against the live API as well:

.. code-block:: bash

   VERCEL_URL=av-homes.vercel.app npm run build

That feeds the build the same payload the next deployment will be given. It has
to generate every page. If it throws here, the deploy was going to throw.

There is no test suite yet. The plan for one, in the order that matters and with
the reasoning attached, is in ``packages/api/src/TESTS.todo.ts``. Three items in
it are marked ``TODO(verify)`` because they cannot be covered by a suite at all:
they need a real deployment, and pretending otherwise is how the blind spot
forms.

Money
=====

Every naira that moves is a record with proof behind it, split five ways by a rule
that knows whose property it was.

.. code-block:: text

   AV Homes' own    5 / 2 / 1   + 1 pool + 1 foundation   = 10%
   Somebody else's  2 / 1 / 0.5 + 1 pool + 1 foundation   = 5.5%

Four editable cells, over ownership and sale-versus-rent. Three shares go to
people, up the referral chain, and two go to pots that belong to nobody: a prize
for the quarter's best seller and a community fund. Both are renameable, and both
accrue on **every** recorded deal, including a walk-in that pays no commission at
all.

Three rules hold it up, and each one is enforced in code rather than remembered:

1. **One door to closed.** A listing reaches ``closed`` only through the
   record-a-sale flow, which requires the amount, the buyer, proof and who closed
   it. The bare lifecycle route refuses ``close``, so "a closed listing has a deal
   with evidence behind it" is true by construction.
2. **Money already recorded is never edited.** ``marketing_ledger`` and
   ``fund_ledger`` are both append only. A cancelled deal adds negative rows; a
   balance is always a sum, so a lost write can make a fund poorer than its history
   (visible, fixable) and never richer (neither).
3. **The rate never comes from a request body.** ``ownership`` is resolved from the
   listing through the ``listingFacts`` port, because taking it from the payload
   would let the person being paid choose their own rate.

The two funds are their own package rather than rows in the marketer ledger:
``reconcile()`` proves that collection balances against what marketers are owed,
and a row in it with no person behind it would break the one check the money side
must never hide.

Analytics
=========

Six pages under ``/admin/analytics``, gated on the ``analytics`` domain, with money
blocks rendering only for roles that also hold ``marketing``. A partner account
reads the same pages narrowed to its own listings by one ``scopeFor`` that every
query applies.

Five rules bind every screen there. They are a contract for whoever adds the
seventh page, and they come from ``PulseStrip``, which got this right first:

1. **One question per page**, in the heading. At most four stat tiles above the
   fold.
2. **Progressive detail.** A row expands or a chart opens on request, never both at
   once, and the choice is remembered for the browser session only.
3. **Scope beside the number, rendered on the device.** A tooltip does not exist on
   a touch screen, so a figure defined only in a ``title`` attribute is undefined
   for half the readers.
4. **No trend without two measured windows.** With nothing to compare against a
   tile says so rather than dividing by zero and drawing an arrow.
5. **The five-way split is collapsed by default** everywhere it appears.

``MiniChart`` draws one series at a time, and that is measured rather than
preferred: the wine ramp's steps score a normal-vision Delta E of 7.7 against each
other, where 15 is the floor below which full-colour readers cannot tell a pair
apart. A second series gets a second chart.

Per-listing view counts live in ``listing_views``, one row per listing per day,
holding no IP and no path. The site layout's beacon owns sessions and page views;
the listing page sends its own with ``only: "listing"``, so one arrival is never
counted as two page views.
