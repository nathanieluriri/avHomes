import {
  CLOSER_KINDS,
  CLOSER_KIND_LABEL,
  DEAL_KINDS,
  DEAL_STATUS_LABEL,
  FUNNEL_SORTS,
  LEAD_STATE_LABEL,
  MARKETER_STATUS_LABEL,
  OWNERSHIPS,
  OWNERSHIP_LABEL,
  SPOTLIGHT_GUIDES,
  hasDomain,
  isAdminRole,
  isScopedRole,
  listingPublishBlockers,
  type AccountsSummary,
  type AnalyticsOverview,
  type AssistantBlock,
  type CommissionMatrix,
  type Deal,
  type Enquiry,
  type GuideLink,
  type Lead,
  type ListingFunnelPage,
  type Marketer,
  type MarketerBalance,
  type PartnerMoney,
  type PeoplePage,
  type Property,
  type SiteAlert,
  type SpotlightGuideId,
  type TrafficReport,
  type TransactionPage,
} from "@avhomes/contracts";
import { z } from "zod";
import { LISTS, listsFor, readList, type ListName } from "./lists";
import { lagosDay, sayDay } from "./period";
import { Unclear, define, type AssistantTool, type ToolResult, type ToolScope } from "./scope";
import { EMAIL_TOOLS } from "./email-tools";
import { SIGNATURE_TOOLS } from "./signature-tools";
import { PERIOD_PROPS, Period, Text, change, day, money, namesPeriod, noAccess, num, oneOf, percent, plural, say, tableOf, tidy, when, type Cell } from "./words";

const SHOWN = 10;
const Limit = z.coerce.number().int().min(1).max(20).catch(SHOWN);
const LIMIT_PROP = { type: "integer", description: "How many rows, up to 20" };

const stats = (rows: { label: string; value: string; change?: string; total?: boolean }[]) => rows;
const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });

const salesSummary = define({
  description: "AV Homes sales figures for a period: value sold, number of deals, commission, what the funds took, what AV Homes kept, and the split by own or partner property, sale or rent, and who closed. Compares with the period before.",
  domains: ["finance"],
  status: "Adding up the sales",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args): Promise<ToolResult> => {
    const span = when(scope, args);
    const { money: m, listings } = await scope.read<AnalyticsOverview>("/admin/analytics/overview", span.query);
    if (!m) throw new Unclear("Sales figures are not available to them. Say so.");
    const cash = (minor: number) => money(minor, m.currency);
    const rows = stats([
      { label: "Value sold", value: cash(m.valueMinor), change: change(m.valueMinor, m.previousValueMinor), total: true },
      { label: "Deals", value: num(m.deals), change: change(m.deals, m.previousDeals) },
      { label: "Commission to marketers", value: cash(m.commissionMinor) },
      { label: "To the reward fund", value: cash(m.rewardMinor) },
      { label: "To the foundation", value: cash(m.foundationMinor) },
      { label: "AV Homes kept", value: cash(m.keptMinor), total: true },
    ]);
    const split = <K extends string>(by: Record<K, { valueMinor: number; deals: number }>, label: (key: K) => string) =>
      (Object.keys(by) as K[]).filter((k) => by[k].deals > 0).map((k) => ({ what: label(k), deals: by[k].deals, value: cash(by[k].valueMinor) }));
    return {
      data: {
        period: span.label, rows,
        byProperty: split(m.byOwnership, (k) => OWNERSHIP_LABEL[k]), byKind: split(m.byKind, (k) => (k === "sale" ? "Sold" : "Rented out")), byCloser: split(m.byCloser, (k) => CLOSER_KIND_LABEL[k]),
        listingsLiveNow: listings.live, listingsWaitingForReview: listings.submitted,
      },
      block: { kind: "stats", title: "Sales", period: span.label, rows, ...(m.deals === 0 ? { note: "No approved deal closed in this period." } : {}) },
    };
  },
});

const salesChart = define({
  description: "A chart of value sold over time, by day or by month. Use for trends and for the best day or month.",
  domains: ["finance"],
  status: "Drawing the sales",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args) => {
    const span = when(scope, args);
    const { money: m } = await scope.read<AnalyticsOverview>("/admin/analytics/overview", span.query);
    if (!m) throw new Unclear("Sales figures are not available to them. Say so.");
    const monthly = m.series.length > 62;
    const points = new Map<string, { minor: number; deals: number }>();
    for (const p of m.series) {
      const key = monthly ? p.day.slice(0, 7) : p.day;
      const was = points.get(key) ?? { minor: 0, deals: 0 };
      points.set(key, { minor: was.minor + p.valueMinor, deals: was.deals + p.deals });
    }
    const name = (key: string) => (monthly ? monthName(key) : sayDay(key));
    const all = [...points].map(([key, p]) => ({ key, ...p }));
    const cut = m.series.reduce((sum, p) => sum + p.deals, 0) < m.deals;
    const note = cut ? "The chart shows the last 180 days of this period." : undefined;
    const best = [...all].sort((a, b) => b.minor - a.minor).filter((p) => p.minor > 0).slice(0, 5);
    return {
      data: { period: span.label, valueSold: money(m.valueMinor, m.currency), deals: m.deals, best: best.map((p) => ({ when: name(p.key), value: money(p.minor, m.currency), deals: p.deals })), note },
      ...(m.deals > 0
        ? { block: { kind: "days" as const, title: monthly ? "Value sold by month" : "Value sold by day", period: span.label, note, days: all.map((p) => ({ day: name(p.key), size: p.minor, value: `${money(p.minor, m.currency)}, ${plural(p.deals, "deal")}` })) } }
        : {}),
    };
  },
});

const salesList = define({
  description: "The approved deals that closed in a period, one by one: property, amount, who closed it, what was paid out and kept.",
  domains: ["finance"],
  status: "Reading the deals",
  properties: {
    ...PERIOD_PROPS, limit: LIMIT_PROP,
    property: { type: "string", enum: OWNERSHIPS, description: "av = AV Homes' own, partner = a partner's" },
    kind: { type: "string", enum: DEAL_KINDS },
    closer: { type: "string", enum: CLOSER_KINDS, description: "direct = walk-in" },
  },
  input: z.object({ ...Period, limit: Limit, property: oneOf(OWNERSHIPS), kind: oneOf(DEAL_KINDS), closer: oneOf(CLOSER_KINDS) }),
  run: async (scope, args) => {
    const span = when(scope, args);
    const page = await scope.read<TransactionPage>("/admin/analytics/transactions", { ...span.query, limit: args.limit, ownership: args.property, kind: args.kind, closer: args.closer });
    const rows = page.rows.map((r) => ({
      to: hasDomain(scope.user.role, "finance") ? `/admin/marketers/deals/${r.dealId}` : undefined,
      cells: {
        Property: r.listingTitle, Amount: money(r.amountMinor, r.currency), Closed: day(r.closedOn), By: r.closerName || CLOSER_KIND_LABEL[r.closerKind],
        "AV Homes kept": money(r.keptMinor, r.currency), "On a plan": r.onPlan ? `${money(r.paidMinor, r.currency)} received` : undefined,
      },
    }));
    const note = page.totalDeals > rows.length ? `The newest ${rows.length} of ${plural(page.totalDeals, "deal")}.` : undefined;
    return {
      data: { period: span.label, deals: page.totalDeals, valueSold: money(page.totalValueMinor, page.currency), rows: rows.map((r) => tidy(r.cells)), note },
      ...(rows.length ? { block: { kind: "table" as const, title: "Deals", period: span.label, note, ...tableOf(rows) } } : {}),
    };
  },
});

const listingPerformance = define({
  description: "How each listing is doing in a period: views, enquiries, buyers logged and days on the market. Best or worst first.",
  domains: ["analytics"],
  status: "Checking the listings",
  properties: { ...PERIOD_PROPS, limit: LIMIT_PROP, sort: { type: "string", enum: FUNNEL_SORTS } },
  input: z.object({ ...Period, limit: Limit, sort: oneOf(FUNNEL_SORTS) }),
  run: async (scope, args) => {
    const span = when(scope, args);
    const page = await scope.read<ListingFunnelPage>("/admin/analytics/listings", { ...span.query, limit: args.limit, sort: args.sort ?? "views" });
    const rows = page.rows.map((r) => ({
      to: hasDomain(scope.user.role, "listings") ? `/admin/properties/${r.listingId}` : undefined,
      cells: { Listing: r.title, Views: num(r.views), Enquiries: num(r.enquiries), Buyers: num(r.leads), "Days listed": r.daysOnMarket === null ? undefined : num(r.daysOnMarket), Status: say(r.status) },
    }));
    const note = page.ignored > 0 ? `${plural(page.ignored, "listing")} here had views but no enquiry.` : undefined;
    return {
      data: { period: span.label, sortedBy: page.sort, rows: rows.map((r) => tidy(r.cells)), note },
      ...(rows.length ? { block: { kind: "table" as const, title: "Listing performance", period: span.label, note, ...tableOf(rows) } } : {}),
    };
  },
});

const people = define({
  description: "Marketers and staff ranked for a period: deals closed, value, what they earned and their score. Use for who sold the most.",
  domains: ["analytics"],
  status: "Ranking the people",
  properties: { ...PERIOD_PROPS, limit: LIMIT_PROP },
  input: z.object({ ...Period, limit: Limit }),
  run: async (scope, args) => {
    const span = when(scope, args);
    const page = await scope.read<PeoplePage>("/admin/analytics/people", span.query);
    const pay = hasDomain(scope.user.role, "finance");
    const rows = page.rows.filter((r) => r.deals > 0).slice(0, args.limit).map((r) => ({
      to: r.kind === "marketer" && hasDomain(scope.user.role, "marketing") ? `/admin/marketers/${r.personId}` : undefined,
      cells: {
        Name: r.name, Deals: num(r.deals), Value: pay ? money(r.valueMinor, page.currency) : undefined, Earned: pay && r.kind === "marketer" ? money(r.earnedMinor, page.currency) : undefined,
        "Buyers won": r.leadsDecided > 0 ? `${r.leadsWon} of ${r.leadsDecided}` : undefined, Who: r.kind === "staff" ? "Staff" : "Marketer",
      },
    }));
    return {
      data: { period: span.label, rows: rows.map((r) => tidy(r.cells)), ...(rows.length ? {} : { note: "Nobody closed a deal in this period." }) },
      ...(rows.length ? { block: { kind: "table" as const, title: "Who sold the most", period: span.label, ...tableOf(rows) } } : {}),
    };
  },
});

const traffic = define({
  description: "Visits to the public website and the most viewed listings in a period.",
  domains: ["analytics"],
  status: "Counting the visits",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args) => {
    const span = when(scope, args);
    const { pulse, top } = await scope.read<TrafficReport>("/admin/analytics/traffic", span.query);
    const kept = pulse?.series[0]?.day;
    const first = lagosDay(Math.max(span.range.from, 0));
    const last = lagosDay(span.range.to - 1);
    const covered = Boolean(pulse && kept && first >= kept);
    const inside = covered ? pulse!.series.filter((d) => d.day >= first && d.day <= last) : [];
    const note = pulse && !covered ? `Daily visits are kept for 30 days, so the total for this whole period is not known. In the last 30 days there were ${plural(pulse.sessions, "visit")}.` : undefined;
    const rows = top.map((t) => ({ name: t.title, size: t.views, value: num(t.views), sub: plural(t.sessions, "visit"), to: hasDomain(scope.user.role, "listings") ? `/admin/properties/${t.listingId}` : undefined }));
    return {
      data: {
        period: span.label, ...(covered ? { siteVisits: num(inside.reduce((sum, d) => sum + d.sessions, 0)), byDay: inside.length <= 31 ? inside.map((d) => ({ day: sayDay(d.day, false), visits: d.sessions })) : undefined } : {}),
        ...(pulse ? { onTheSiteNow: pulse.live, last30Days: { visits: pulse.sessions, pageViews: pulse.views, change: change(pulse.sessions, pulse.previousSessions) } } : {}),
        mostViewed: rows.map((r) => ({ listing: r.name, views: r.size })), note,
      },
      ...(rows.length ? { block: { kind: "bars" as const, title: "Most viewed listings", period: span.label, note, rows } } : {}),
    };
  },
});

const mySales = define({
  description: "What this partner company sold in a period: price, AV Homes' fee and what they kept.",
  domains: ["analytics"],
  status: "Adding up your sales",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args) => {
    const span = when(scope, args);
    const sales = await scope.read<PartnerMoney>("/admin/analytics/my-sales", span.query);
    const rows = stats([
      { label: "Sold for", value: money(sales.soldMinor, sales.currency), total: true },
      { label: "Deals", value: num(sales.deals) },
      { label: "AV Homes fee", value: money(sales.feeMinor, sales.currency) },
      { label: "Yours after the fee", value: money(sales.netMinor, sales.currency), total: true },
    ]);
    return {
      data: { period: span.label, rows, sales: sales.rows.slice(0, SHOWN).map((r) => ({ property: r.title, closed: day(r.closedOn), sold: money(r.soldMinor, r.currency), fee: money(r.feeMinor, r.currency), yours: money(r.netMinor, r.currency) })) },
      block: { kind: "stats", title: "Your sales", period: span.label, rows },
    };
  },
});

const books = define({
  description: "The balance sheet: money received, what marketers are owed now, what the two funds hold, what buyers still owe on plans, and payouts. Works in whole months.",
  domains: ["finance"],
  status: "Opening the books",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args) => {
    const span = when(scope, args.days || args.period || args.from || scope.asked ? args : { period: "this_month" });
    const last = lagosDay(span.range.to - 1).slice(0, 7);
    const wanted = lagosDay(span.range.from).slice(0, 7);
    const [year, month] = last.split("-").map(Number) as [number, number];
    const earliest = `${year - 4}-${String(month).padStart(2, "0")}`;
    const first = wanted < earliest ? earliest : wanted;
    const b = await scope.read<AccountsSummary>("/admin/accounts", { from: first, to: last });
    const cash = (minor: number) => money(minor, b.currency);
    const label = first === last ? monthName(first) : `${monthName(first)} to ${monthName(last)}`;
    const p = b.position;
    const rows = stats([
      { label: "Money received", value: cash(b.totals.moneyInMinor), total: true },
      { label: "Paid out to marketers", value: cash(b.totals.paidOutMinor) },
      { label: "AV Homes kept", value: cash(b.totals.keptMinor) },
      { label: "Owed to marketers now", value: cash(p.owedMinor), total: true },
      ...p.funds.map((f) => ({ label: `${f.name} holds now`, value: cash(f.balanceMinor) })),
      { label: "Buyers still owe on plans", value: cash(p.dueMinor) },
      { label: "Of which overdue", value: cash(p.overdueMinor) },
    ]);
    const note = first !== wanted ? "The books open five years at a time, so this starts later than you asked." : "The books work in whole months. Lines that say now are as of today.";
    return {
      data: {
        period: label, rows, note, sums: b.check.ok ? "The books add up" : b.check.problems.slice(0, 3),
        waiting: { dealsToCheck: p.dealsWaiting, planPaymentsToCheck: p.paymentsWaiting }, planPaymentsReceived: cash(b.totals.planReceivedMinor), agreedValue: cash(b.totals.agreedMinor),
      },
      block: { kind: "stats", title: "The books", period: label, rows, note },
    };
  },
});

const commissionRates = define({
  description: "What share of a deal goes to the marketer who closed it, the two people above them, and the two funds.",
  domains: ["marketing"],
  status: "Reading the rates",
  properties: {},
  input: z.object({}),
  run: async (scope) => {
    const { settings } = await scope.read<{ settings: { commission: CommissionMatrix; rewardPoolName: string; foundationName: string } }>("/admin/marketing/settings");
    const rows = OWNERSHIPS.flatMap((own) =>
      DEAL_KINDS.map((kind) => {
        const s = settings.commission[own][kind];
        return { cells: { Deal: `${OWNERSHIP_LABEL[own]}, ${kind}`, Closer: percent(s.level1), "Who invited them": percent(s.level2), "One above": percent(s.level3), [settings.rewardPoolName]: percent(s.rewardPool), [settings.foundationName]: percent(s.foundation) } };
      }),
    );
    return { data: { rows: rows.map((r) => r.cells) }, block: { kind: "table", title: "Commission rates", period: "In use now", ...tableOf(rows) } };
  },
});

const lookUp = (names: readonly ListName[]): AssistantTool =>
  define({
    description: `Read or count any list in the console, newest first. With a period it counts only what was added then, such as new enquiries this week. Lists: ${names.join(", ")}.`,
    domains: null,
    status: "Looking it up",
    properties: {
      list: { type: "string", enum: names }, search: { type: "string", description: "Words to find" },
      status: { type: "string", description: names.flatMap((n) => (LISTS[n] as { status?: readonly string[] }).status ? [`${n}: ${(LISTS[n] as { status: readonly string[] }).status.join("|")}`] : []).join("; ") },
      ...PERIOD_PROPS, limit: LIMIT_PROP,
    },
    input: z.object({ ...Period, list: z.string(), search: Text, status: Text, limit: Limit }),
    run: async (scope, args) => {
      const name = args.list as ListName;
      if (!Object.hasOwn(LISTS, name)) throw new Unclear(`There is no such list. The lists are: ${names.join(", ")}.`);
      const def = LISTS[name] as (typeof LISTS)[ListName] & { status?: readonly string[] };
      if (!hasDomain(scope.user.role, def.domain)) throw new Unclear(noAccess(scope.user.role, [def.domain]));
      const status = args.status?.toLowerCase().replace(/[ _]/g, "-");
      if (status && !def.status?.includes(status)) throw new Unclear(def.status ? `For ${name}, status can be: ${def.status.join(", ")}.` : `${def.title} cannot be narrowed by status. Leave it out.`);
      const span = namesPeriod(scope, args) ? when(scope, args) : null;
      const found = await readList(scope, def, { search: args.search, status }, span?.range);
      const rows = found.rows.slice(0, args.limit);
      const counted = `${found.whole ? "" : "at least "}${num(found.total)}`;
      const period = [span ? `Added ${span.label.charAt(0).toLowerCase()}${span.label.slice(1)}` : "Now", status && `Status: ${status.replace(/-/g, " ")}`, args.search && `Search: ${args.search}`].filter(Boolean).join(". ");
      const note = found.total > rows.length || !found.whole ? `${num(rows.length)} shown of ${counted}.` : undefined;
      return {
        data: { list: def.title, [`${def.title} found`]: found.whole ? num(found.total) : counted, period, rows: rows.map((r) => tidy(r.cells)) },
        ...(rows.length ? { block: { kind: "table" as const, title: def.title, period, note, ...tableOf(rows) } } : {}),
      };
    },
  });

interface Detail {
  title: string;
  rows: { label: string; value: Cell }[];
  extra?: Record<string, unknown>;
}

const RECORDS: Record<string, { list: ListName; here: RegExp; open: (scope: ToolScope, id: string) => Promise<Detail> }> = {
  listing: {
    list: "listings", here: /^\/admin\/properties\/([^/?]+)/,
    open: async (scope, id) => {
      const { property: p } = await scope.read<{ property: Property }>(`/admin/properties/${id}`);
      const missing = [...listingPublishBlockers(p).map((b) => b.message), ...(p.images.length ? [] : ["No photos."]), ...(p.description.trim() ? [] : ["No description."]), ...(p.mapUrl ? [] : ["No map link."])];
      return {
        title: p.title,
        rows: [
          { label: "Status", value: say(p.status) }, { label: "Price", value: p.priceMinor > 0 ? money(p.priceMinor, p.currency) : "Not set" }, { label: "For", value: say(p.listingType) }, { label: "Type", value: p.type },
          { label: "Where", value: [p.location, p.city].filter(Boolean).join(", ") || "Not set" }, { label: "Bedrooms", value: p.bedrooms ? num(p.bedrooms) : undefined }, { label: "Photos and videos", value: num(p.images.length) },
          { label: "Options inside", value: p.prototypes.length ? num(p.prototypes.length) : undefined }, { label: "Owned by", value: OWNERSHIP_LABEL[p.ownership] }, { label: "Agent", value: p.agent.name || undefined },
          { label: "Published", value: day(p.publishedAt) ?? "Not yet" }, { label: "Last changed", value: day(p.updatedAt) },
        ],
        extra: { stillMissing: missing.length ? missing : "Nothing" },
      };
    },
  },
  enquiry: {
    list: "enquiries", here: /^\/admin\/enquiries\/([^/?]+)/,
    open: async (scope, id) => {
      const { enquiry: e } = await scope.read<{ enquiry: Enquiry }>(`/admin/enquiries/${id}`);
      return {
        title: `Enquiry from ${e.name}`,
        rows: [
          { label: "Status", value: say(e.status) }, { label: "About", value: e.propertyTitle ?? "No listing named" }, { label: "Came", value: day(e.createdAt) }, { label: "Through", value: e.channel === "chat" ? "Site chat" : "Contact form" },
          { label: "Last reply from us", value: day(e.lastAgentAt) ?? "None yet" }, { label: "Handled by", value: e.handledByName ?? "Nobody yet" },
        ],
        extra: { firstMessage: e.message.slice(0, 600), conversation: e.messages.slice(-6).map((m) => `${m.from === "agent" ? "AV Homes" : "Buyer"}: ${m.body.slice(0, 300)}`) },
      };
    },
  },
  marketer: {
    list: "marketers", here: /^\/admin\/marketers\/(?!buyers|deals|pay|problems|updates|whatsapp|tools|settings)([^/?]+)/,
    open: async (scope, id) => {
      const d = await scope.read<{ marketer: Marketer; balance: MarketerBalance; members: unknown[]; deals: Deal[] }>(`/admin/marketing/marketers/${id}`);
      const cash = (minor: number) => money(minor, d.balance.currency);
      return {
        title: d.marketer.displayName,
        rows: [
          { label: "Status", value: MARKETER_STATUS_LABEL[d.marketer.status] }, { label: "Code", value: d.marketer.code }, { label: "Joined", value: day(d.marketer.joinedAt) }, { label: "Bank details", value: d.marketer.bank ? "Added" : "Not added" },
          { label: "People under them", value: num(d.members.length) }, { label: "Waiting for pay day", value: cash(d.balance.waitingMinor) }, { label: "On a pay list", value: cash(d.balance.scheduledMinor) }, { label: "Paid so far", value: cash(d.balance.paidMinor) },
        ],
        extra: { latestDeals: d.deals.slice(0, 5).map((x) => ({ property: x.listingTitle, amount: money(x.amountMinor, x.currency), status: DEAL_STATUS_LABEL[x.status], closed: day(x.closedOn) })) },
      };
    },
  },
  deal: {
    list: "deals", here: /^\/admin\/marketers\/deals\/([^/?]+)/,
    open: async (scope, id) => {
      const body = await scope.read<{ deal: Deal }>(`/admin/marketing/deals/${id}`);
      const d = body.deal;
      const cash = (minor: number) => money(minor, d.currency);
      const pending = d.payments.filter((p) => p.status === "pending").length;
      return {
        title: `Deal on ${d.listingTitle}`,
        rows: [
          { label: "Status", value: DEAL_STATUS_LABEL[d.status] }, { label: "Amount", value: cash(d.amountMinor) }, { label: "Kind", value: d.listingType === "sale" ? "Sale" : "Rental" }, { label: "Closed by", value: d.closerName || CLOSER_KIND_LABEL[d.closerKind] },
          { label: "Closed on", value: day(d.closedOn) }, { label: "Reported", value: day(d.createdAt) }, { label: "Proof files", value: num(d.proof.length) }, { label: "AV Homes kept", value: cash(d.keptMinor) },
          { label: "Received on the plan", value: d.plan ? `${cash(d.paidMinor)} of ${cash(d.amountMinor)}` : undefined }, { label: "Plan payments to check", value: d.plan ? num(pending) : undefined }, { label: "Decided by", value: d.reviewedByName || undefined },
        ],
        extra: { whoIsPaid: d.shares.map((s) => ({ name: s.marketerName, rate: percent(s.rate), commission: cash(s.amountMinor) })), reason: d.reason || undefined },
      };
    },
  },
  buyer: {
    list: "buyers", here: /^\/admin\/marketers\/buyers\/([^/?]+)/,
    open: async (scope, id) => {
      const l = await scope.read<Lead>(`/admin/marketing/leads/${id}`);
      return {
        title: l.buyerName,
        rows: [
          { label: "Stage", value: LEAD_STATE_LABEL[l.state] }, { label: "Wants", value: l.listingTitle || l.wantArea || "Not said" }, { label: "Budget", value: l.wantBudgetMinor > 0 ? money(l.wantBudgetMinor, l.currency) : undefined },
          { label: "Sent in by", value: l.reporterName }, { label: "Logged", value: day(l.createdAt) }, { label: "Last moved", value: day(l.updatedAt) },
        ],
        extra: { brief: l.brief.slice(0, 400) || undefined },
      };
    },
  },
};

const openRecord = (kinds: string[]): AssistantTool =>
  define({
    description: "One record in full, with what is missing on a listing. Leave name out for the one open on their screen.",
    domains: null,
    status: "Opening it",
    properties: { kind: { type: "string", enum: kinds }, name: { type: "string", description: "Its title or the person's name" } },
    input: z.object({ kind: z.string(), name: Text }),
    run: async (scope, { kind, name }) => {
      const record = Object.hasOwn(RECORDS, kind) ? RECORDS[kind]! : undefined;
      if (!record) throw new Unclear(`I can open: ${kinds.join(", ")}.`);
      const def = LISTS[record.list];
      if (!hasDomain(scope.user.role, def.domain)) throw new Unclear(noAccess(scope.user.role, [def.domain]));
      let id = name ? undefined : record.here.exec(scope.path)?.[1];
      if (!id) {
        if (!name) throw new Unclear(`Ask which ${kind} they mean.`);
        const { rows } = await readList(scope, def, { search: name });
        const same = rows.filter((r) => r.name.toLowerCase() === name.toLowerCase());
        const fits = same.length ? same : rows;
        if (!fits.length) throw new Unclear(`No ${kind} matches "${name}". Say so, and ask them to check the name.`);
        if (fits.length > 1) throw new Unclear(`Several match. Ask which one they mean: ${fits.slice(0, 8).map((r) => Object.values(tidy(r.cells)).slice(0, 3).join(", ")).join("; ")}.`);
        id = fits[0]!.id;
      }
      const detail = await record.open(scope, encodeURIComponent(id));
      const rows = detail.rows.filter((r): r is { label: string; value: string } => Boolean(r.value));
      return { data: { title: detail.title, rows, ...detail.extra }, block: { kind: "stats", title: detail.title, period: "Now", rows } };
    },
  });

const FIXES: Record<string, SpotlightGuideId> = {
  "no-live-listings": "add-a-listing", "nothing-available": "add-a-listing", "pay-issues-open": "sort-a-payment-problem", "deals-waiting": "check-a-deal",
  "pay-run-not-made": "pay-your-marketers", "enquiries-waiting": "reply-to-an-enquiry", "thin-journal": "write-a-journal-post",
};

export const mayFollow = (scope: ToolScope, id: SpotlightGuideId): boolean => SPOTLIGHT_GUIDES[id].requires.every((d) => hasDomain(scope.user.role, d));

const whatNeedsMe = define({
  description: "What is waiting for this person or missing on the site right now, most urgent first. Use for what should I fix, what is wrong, what is next.",
  domains: null,
  status: "Checking what needs you",
  properties: {},
  input: z.object({}),
  run: async (scope): Promise<ToolResult> => {
    const rows: { title: string; detail: string; guide: GuideLink | null }[] = [];
    if (isScopedRole(scope.user.role)) {
      const { items } = await scope.read<{ items: Property[] }>("/admin/properties", { limit: 100 });
      for (const p of items) {
        const missing = [...listingPublishBlockers(p).map((b) => b.message), ...(p.images.length ? [] : ["It has no photos."])];
        if (p.status === "draft" || missing.length) rows.push({ title: p.title, detail: missing.join(" ") || "Still a draft. Send it to AV Homes when it is ready.", guide: { to: `/admin/properties/${p.id}` } });
      }
    } else {
      const { alerts } = await scope.read<{ alerts: SiteAlert[] }>("/admin/health");
      for (const a of alerts) {
        const tour = Object.hasOwn(FIXES, a.id) ? FIXES[a.id] : undefined;
        rows.push({ title: a.title, detail: a.message, guide: { to: a.action.href, ...(tour && mayFollow(scope, tour) ? { tour } : {}) } });
      }
    }
    const shown = rows.slice(0, 8);
    const block: AssistantBlock | undefined = shown.length
      ? { kind: "todo", title: "What needs you", period: "Now", rows: shown, ...(rows.length > shown.length ? { note: `The first ${shown.length} of ${rows.length}.` } : {}) }
      : undefined;
    return { data: { waiting: rows.length, rows: shown.map((r) => ({ title: r.title, detail: r.detail })), ...(shown.length ? {} : { note: "Nothing is waiting for them." }) }, ...(block ? { block } : {}) };
  },
});

export function consoleTools(scope: Pick<ToolScope, "user">): Record<string, AssistantTool> {
  const { role } = scope.user;
  const partner = isScopedRole(role);
  const names = listsFor(role);
  const kinds = Object.keys(RECORDS).filter((k) => names.includes(RECORDS[k]!.list));
  return {
    ...(partner ? { my_sales: mySales } : { sales_summary: salesSummary, sales_chart: salesChart, sales_list: salesList, people, books, commission_rates: commissionRates }),
    listing_performance: listingPerformance,
    website_visits: traffic,
    ...(names.length ? { look_up: lookUp(names) } : {}),
    ...(kinds.length ? { open_record: openRecord(kinds) } : {}),
    what_needs_me: whatNeedsMe,
    ...SIGNATURE_TOOLS,
    ...(isAdminRole(role) ? EMAIL_TOOLS : {}),
  };
}
