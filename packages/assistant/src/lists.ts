import {
  DEAL_STATUSES,
  DEAL_STATUS_LABEL,
  ENQUIRY_STATUSES,
  LEAD_STATES,
  LEAD_STATE_LABEL,
  MARKETER_STATUSES,
  MARKETER_STATUS_LABEL,
  PLAN_STATE_LABEL,
  POST_STATUSES,
  PROPERTY_STATUSES,
  payMonthLabel,
  type AuditEntry,
  type Deal,
  type Domain,
  type Enquiry,
  type Lead,
  type Marketer,
  type MarketingUpdate,
  type MerchRequest,
  type Newsletter,
  type PartnerRow,
  type PayIssue,
  type PayRun,
  type PlanStanding,
  type Post,
  type Property,
  type Role,
  type Subscriber,
  type TeamInvite,
  type TeamUser,
  type Testimonial,
  hasDomain,
} from "@avhomes/contracts";
import { APPLICATION_STATUSES, type PartnerApplication } from "@avhomes/identity";
import type { ToolScope } from "./scope";
import { cut, day, money, plural, say, type Cell } from "./words";

const PAGE = 100;
const PAGES_MAX = 5;

export interface Row {
  id: string;
  name: string;
  /** When it was added, for lists that can be counted by date. */
  at?: number;
  cells: Record<string, Cell>;
  to?: string;
}

interface Asked {
  search?: string;
  status?: string;
}

interface Found<T> {
  items: T[];
  nextCursor?: string | null;
  total?: number;
}

export interface ListDef {
  title: string;
  domain: Domain;
  status?: readonly string[];
  /** Newest first, so reading can stop at the start of a period. */
  newestFirst: boolean;
  screen: string;
  /** The most its route returns, for routes that neither page nor say how many there are. */
  cap?: number;
  fetch: (scope: ToolScope, asked: Asked, cursor?: string) => Promise<Found<Row> & { read: number }>;
}

function list<T>(def: Omit<ListDef, "fetch"> & {
  path: string;
  query?: (asked: Asked) => Record<string, string | number | undefined>;
  /** The list inside the reply, when it is not `items`. */
  read?: (body: never) => T[];
  /** The route searches for itself. Otherwise names are matched here. */
  searches?: true;
  row: (item: T) => Row;
}): ListDef {
  const { path, query, read, searches, row, ...rest } = def;
  return {
    ...rest,
    fetch: async (scope, asked, cursor) => {
      const body = await scope.read<Found<T>>(path, { ...query?.(asked), cursor });
      const all = (read ? read(body as never) : body.items).map(row);
      const find = searches ? undefined : asked.search?.toLowerCase();
      const items = find ? all.filter((r) => Object.values(r.cells).some((v) => v?.toLowerCase().includes(find))) : all;
      return { items, read: all.length, nextCursor: body.nextCursor, total: find ? undefined : body.total };
    },
  };
}

const PAYDAY_STATUS: Record<PayRun["status"], string> = { draft: "Not started", paying: "Being paid", closed: "Finished" };

/** Every list Loopy may read. Buyers' phone numbers and emails stay on the screen they belong to. */
export const LISTS = {
  listings: list<Property>({
    title: "Listings", domain: "listings", status: PROPERTY_STATUSES, newestFirst: false, screen: "/admin/properties", searches: true,
    path: "/admin/properties", query: (a) => ({ q: a.search, status: a.status, limit: PAGE, withTotal: "1" }),
    row: (p) => ({
      id: p.id, name: p.title, at: p.createdAt, to: `/admin/properties/${p.id}`,
      cells: { Listing: p.title, Status: say(p.status), Price: p.priceMinor > 0 ? money(p.priceMinor, p.currency) : "No price", For: say(p.listingType), Where: p.city || p.location || undefined, Added: day(p.createdAt) },
    }),
  }),
  enquiries: list<Enquiry>({
    title: "Enquiries", domain: "enquiries", status: ENQUIRY_STATUSES, newestFirst: true, screen: "/admin/enquiries",
    path: "/admin/enquiries", query: (a) => ({ status: a.status, limit: PAGE }),
    row: (e) => ({
      id: e.id, name: e.name, at: e.createdAt, to: `/admin/enquiries/${e.id}`,
      cells: { From: e.name, Status: say(e.status), About: e.propertyTitle ?? undefined, Said: cut(e.message, 70), Came: day(e.createdAt), Handled: e.handledByName ?? undefined },
    }),
  }),
  testimonials: list<Testimonial>({
    title: "Testimonials", domain: "listings", newestFirst: false, screen: "/admin/testimonials", path: "/admin/testimonials",
    row: (t) => ({ id: t.id, name: t.name, cells: { From: t.name, Who: t.role || undefined, Rating: `${t.rating} of 5`, Said: cut(t.quote) } }),
  }),
  journal_posts: list<Post>({
    title: "Journal posts", domain: "content", status: POST_STATUSES, newestFirst: false, screen: "/admin/posts", searches: true,
    path: "/admin/posts", query: (a) => ({ q: a.search, status: a.status, limit: PAGE }),
    row: (p) => ({
      id: p.id, name: p.title, at: p.createdAt, to: `/admin/posts/${p.id}`,
      cells: { Post: p.title, Status: say(p.status), Category: p.category || undefined, Published: day(p.publishedAt), Added: day(p.createdAt) },
    }),
  }),
  subscribers: list<Subscriber>({
    title: "Subscribers", cap: 1000, domain: "content", status: ["active", "unsubscribed", "all"], newestFirst: true, screen: "/admin/subscribers", searches: true,
    path: "/admin/subscribers", query: (a) => ({ q: a.search, status: a.status, limit: 1000 }),
    row: (s) => ({ id: s.id, name: s.email, at: s.createdAt, cells: { "Joined from": s.source ?? "Site footer", Since: day(s.createdAt), Left: day(s.unsubscribedAt) } }),
  }),
  newsletters: list<Newsletter>({
    title: "Newsletters", domain: "content", newestFirst: false, screen: "/admin/newsletters", path: "/admin/newsletters",
    row: (n) => ({
      id: n.id, name: n.subject, at: n.createdAt, to: `/admin/newsletters/${n.id}`,
      cells: { Subject: n.subject || "No subject yet", Status: say(n.status), Sent: day(n.sentAt), Delivered: n.status === "sent" ? String(n.sentCount) : undefined, Failed: n.failedCount ? String(n.failedCount) : undefined },
    }),
  }),
  marketers: list<Marketer>({
    title: "Marketers", domain: "marketing", status: MARKETER_STATUSES, newestFirst: true, screen: "/admin/marketers", searches: true,
    path: "/admin/marketing/marketers", query: (a) => ({ q: a.search, status: a.status }),
    row: (m) => ({
      id: m.id, name: m.displayName, at: m.joinedAt, to: `/admin/marketers/${m.id}`,
      cells: { Name: m.displayName, Code: m.code, Status: MARKETER_STATUS_LABEL[m.status], State: m.state || undefined, Joined: day(m.joinedAt), Bank: m.bank ? undefined : "Not added" },
    }),
  }),
  buyers: list<Lead>({
    title: "Buyers", domain: "marketing", status: LEAD_STATES, newestFirst: false, screen: "/admin/marketers/buyers", searches: true,
    path: "/admin/marketing/leads", query: (a) => ({ q: a.search, state: a.status, limit: 200 }),
    row: (l) => ({
      id: l.id, name: l.buyerName, at: l.createdAt, to: `/admin/marketers/buyers/${l.id}`,
      cells: { Buyer: l.buyerName, Stage: LEAD_STATE_LABEL[l.state], Wants: l.listingTitle || l.wantArea || undefined, From: l.reporterName, Logged: day(l.createdAt), "Last moved": day(l.updatedAt) },
    }),
  }),
  deals: list<Deal>({
    title: "Deals", domain: "finance", status: DEAL_STATUSES, newestFirst: true, screen: "/admin/marketers/deals", searches: true,
    path: "/admin/marketing/deals", query: (a) => ({ q: a.search, status: a.status }),
    row: (d) => ({
      id: d.id, name: d.listingTitle, at: d.createdAt, to: `/admin/marketers/deals/${d.id}`,
      cells: { Property: d.listingTitle, Amount: money(d.amountMinor, d.currency), Status: DEAL_STATUS_LABEL[d.status], By: d.closerName || d.reporterName, Closed: day(d.closedOn), Reported: day(d.createdAt) },
    }),
  }),
  pay_days: list<PayRun>({
    title: "Pay days", cap: 24, domain: "finance", newestFirst: false, screen: "/admin/marketers/pay", path: "/admin/marketing/pay-runs",
    row: (r) => ({
      id: r.id, name: payMonthLabel(r.month), to: "/admin/marketers/pay",
      cells: {
        Month: payMonthLabel(r.month), Status: PAYDAY_STATUS[r.status], Total: money(r.totalMinor, r.currency), Paid: money(r.paidMinor, r.currency),
        "Still to pay": plural(r.items.filter((i) => i.status === "pending").length, "person", "people"), "On hold": String(r.items.filter((i) => i.status === "held").length),
      },
    }),
  }),
  payment_problems: list<PayIssue>({
    title: "Payment problems", cap: 50, domain: "finance", status: ["open", "resolved"], newestFirst: false, screen: "/admin/marketers/problems",
    path: "/admin/marketing/issues", query: (a) => ({ status: a.status }),
    row: (i) => ({
      id: i.id, name: i.marketerName, at: i.createdAt, to: "/admin/marketers/problems",
      cells: { Marketer: i.marketerName, Month: payMonthLabel(i.month), Amount: money(i.amountMinor, i.currency), Status: say(i.status), Said: cut(i.messages.at(-1)?.text, 70), Opened: day(i.createdAt) },
    }),
  }),
  payment_plans: list<{ deal: Deal; standing: PlanStanding }>({
    title: "Payment plans still being paid", domain: "finance", newestFirst: false, screen: "/admin/marketers/deals", path: "/admin/marketing/plans",
    row: ({ deal: d, standing: s }) => ({
      id: d.id, name: d.listingTitle, to: `/admin/marketers/deals/${d.id}`,
      cells: {
        Property: d.listingTitle, Standing: PLAN_STATE_LABEL[s.state], Price: money(d.amountMinor, d.currency), Received: money(s.verifiedMinor, d.currency), Left: money(s.leftMinor, d.currency),
        "Being checked": s.pendingMinor > 0 ? money(s.pendingMinor, d.currency) : undefined, "Next due": s.next ? `${money(s.nextLeftMinor, d.currency)} on ${day(s.next.dueOn)}` : undefined,
      },
    }),
  }),
  updates: list<MarketingUpdate>({
    title: "Updates for marketers", domain: "marketing", newestFirst: false, screen: "/admin/marketers/updates", path: "/admin/marketing/updates",
    row: (u) => ({ id: u.id, name: u.title, at: u.createdAt, cells: { Title: u.title, Status: say(u.status), Pinned: u.pinned ? "Yes" : undefined, "First day": day(u.startsAt), "Last day": day(u.endsAt) } }),
  }),
  merch_requests: list<MerchRequest>({
    title: "Merch requests", cap: 300, domain: "marketing", newestFirst: false, screen: "/admin/marketers/tools/requests", path: "/admin/marketing/merch-requests",
    row: (m) => ({ id: m.id, name: m.marketerName, at: m.createdAt, cells: { Marketer: m.marketerName, Item: m.itemName, Size: m.size || undefined, Status: say(m.status), Asked: day(m.createdAt) } }),
  }),
  partner_companies: list<PartnerRow>({
    title: "Partner companies", domain: "team", newestFirst: false, screen: "/admin/partners", path: "/admin/partners",
    row: ({ partner: p, usage, limits, accounts }) => ({
      id: p.id, name: p.name, at: p.createdAt, to: `/admin/partners/${p.id}`,
      cells: { Company: p.name, Status: say(p.status), Live: `${usage.live} of ${limits.live}`, "Not yet approved": `${usage.review} of ${limits.review}`, Accounts: String(accounts), Joined: day(p.createdAt) },
    }),
  }),
  partner_applications: list<PartnerApplication>({
    title: "Partner applications", cap: 100, domain: "team", status: APPLICATION_STATUSES, newestFirst: false, screen: "/admin/partners/applications",
    path: "/admin/applications", read: (b: { applications: PartnerApplication[] }) => b.applications,
    row: (a) => ({ id: a.id, name: a.company || a.name, at: a.createdAt, to: "/admin/partners/applications", cells: { Company: a.company || a.name, From: a.name, Status: say(a.status), "Has to list": a.portfolio || undefined, Asked: day(a.createdAt) } }),
  }),
  team: list<TeamUser>({
    title: "Team", domain: "team", newestFirst: false, screen: "/admin/team", path: "/admin/users",
    row: (u) => ({ id: u.id, name: u.displayName, at: u.createdAt, cells: { Name: u.displayName, Role: say(u.role), Access: u.disabledAt ? "Removed" : "Active", Listings: String(u.listingCount), Posts: String(u.postCount), Joined: day(u.createdAt) } }),
  }),
  invites: list<TeamInvite>({
    title: "Team invites", domain: "team", newestFirst: false, screen: "/admin/team", path: "/admin/invites",
    row: (i) => ({ id: i.id, name: i.email, at: i.createdAt, cells: { Role: say(i.role), Status: say(i.state), "Invited by": i.invitedByName, Sent: day(i.createdAt), Expires: day(i.expiresAt) } }),
  }),
  activity: list<AuditEntry>({
    title: "What the team changed", domain: "danger", newestFirst: true, screen: "/admin/audit", path: "/admin/audit", query: () => ({ limit: PAGE }),
    row: (e) => ({ id: e.id, name: e.actorName, at: e.at, cells: { Who: e.actorName, Did: say(e.action), To: say(e.entity), When: day(e.at) } }),
  }),
} satisfies Record<string, ListDef>;

export type ListName = keyof typeof LISTS;
export const listsFor = (role: Role): ListName[] => (Object.keys(LISTS) as ListName[]).filter((name) => hasDomain(role, LISTS[name].domain));

/**
 * Reads on until the list or the period runs out. `whole` is false when there may be more rows than
 * were read, so a count taken from them is only a lower bound.
 */
export async function readList(scope: ToolScope, def: ListDef, asked: Asked, range?: { from: number; to: number }) {
  const rows: Row[] = [];
  let read = 0;
  let cursor: string | undefined;
  let total: number | undefined;
  let whole = false;
  const pastStart = () => Boolean(range && def.newestFirst && (rows.at(-1)?.at ?? Infinity) < range.from);
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const got = await def.fetch(scope, asked, cursor);
    rows.push(...got.items);
    read += got.read;
    total ??= got.total;
    cursor = got.nextCursor ?? undefined;
    if (!cursor) whole = total === undefined ? read < (def.cap ?? Infinity) : read >= total;
    if (!cursor || pastStart() || (total !== undefined && !range)) break;
  }
  if (!range) return { rows, total: total ?? rows.length, whole: whole || total !== undefined };
  const inside = rows.filter((r) => r.at !== undefined && r.at >= range.from && r.at < range.to);
  return { rows: inside, total: inside.length, whole: whole || pastStart() };
}
