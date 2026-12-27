import {
  BOARD_METRICS,
  BOARD_SCOPES,
  DEAL_KINDS,
  DEAL_STATUS_LABEL,
  LEAD_STATE_LABEL,
  OWNERSHIP_LABEL,
  payMonthLabel,
  type CommissionRates,
  type Deal,
  type DealShare,
  type LeadRow,
  type LeaderboardResponse,
  type Marketer,
  type MarketerAlert,
  type MarketerBalance,
  type PartnerInsights,
  type Property,
  type TeamMember,
} from "@avhomes/contracts";
import { z } from "zod";
import { define, type AssistantTool, type ToolResult } from "./scope";
import { PERIOD_PROPS, Period, Text, day, money, num, oneOf, percent, plural, say, tableOf, tidy, when } from "./words";

const SHOWN = 10;

const results = define({
  description: "Their own results for a period: deals reported and approved, value closed, what they earned, people who joined their team, and buyers.",
  domains: null,
  status: "Adding up your results",
  properties: PERIOD_PROPS,
  input: z.object(Period),
  run: async (scope, args): Promise<ToolResult> => {
    const span = when(scope, args);
    const r = await scope.read<PartnerInsights>("/marketing/insights", span.query);
    const rows = [
      { label: "You earned", value: money(r.earnings.earnedMinor, r.currency), total: true },
      { label: "Of which from your team", value: money(r.earnings.fromTeamMinor, r.currency) },
      { label: "Value you closed", value: money(r.deals.valueMinor, r.currency) },
      { label: "Deals reported", value: num(r.deals.reported) },
      { label: "Deals approved", value: num(r.deals.approved) },
      { label: "Deals being checked", value: num(r.deals.pending) },
      { label: "Your team's deals", value: num(r.deals.teamApproved) },
      { label: "People who joined on your link", value: num(r.invites.direct) },
      { label: "Buyers logged", value: num(r.buyers.logged) },
      { label: "Buyers who bought", value: num(r.buyers.won) },
    ];
    return { data: { period: span.label, rows }, block: { kind: "stats", title: "Your results", period: span.label, rows } };
  },
});

const wallet = define({
  description: "Their money now: waiting for pay day, on this month's pay list, paid so far, and past payments.",
  domains: null,
  status: "Checking your money",
  properties: {},
  input: z.object({}),
  run: async (scope) => {
    const m = await scope.read<{ balance: MarketerBalance; payments: { month: string; totalMinor: number; currency: string; status: string; paidAt: number | null }[]; bank: unknown }>("/marketing/money");
    const cash = (minor: number) => money(minor, m.balance.currency);
    const rows = [
      { label: "Waiting for pay day", value: cash(m.balance.waitingMinor), total: true },
      { label: "On the pay list now", value: cash(m.balance.scheduledMinor) },
      { label: "From deals being checked", value: cash(m.balance.pendingMinor) },
      { label: "Paid to you so far", value: cash(m.balance.paidMinor), total: true },
    ];
    const note = m.bank ? undefined : "You have not added a bank account yet, so you cannot be paid. Add it under Account.";
    return {
      data: { rows, note, payments: m.payments.slice(0, 6).map((p) => ({ month: payMonthLabel(p.month), amount: money(p.totalMinor, p.currency), status: say(p.status), paidOn: day(p.paidAt) })) },
      block: { kind: "stats", title: "Your money", period: "Now", rows, note },
    };
  },
});

const deals = define({
  description: "The deals they reported, or deals their team closed that pay them, with the status of each and any reason AV Homes gave.",
  domains: null,
  status: "Reading your deals",
  properties: { whose: { type: "string", enum: ["mine", "team"] } },
  input: z.object({ whose: oneOf(["mine", "team"]) }),
  run: async (scope, { whose = "mine" }) => {
    const page = await scope.read<{ items: (Deal & { myShare: DealShare | null })[]; total: number }>("/marketing/deals", { scope: whose });
    const rows = page.items.slice(0, SHOWN).map((d) => ({
      to: `/m/deals/${d.id}`,
      cells: { Property: d.listingTitle, Status: DEAL_STATUS_LABEL[d.status], Amount: money(d.amountMinor, d.currency), "You earn": d.myShare ? money(d.myShare.amountMinor, d.currency) : undefined, Closed: day(d.closedOn) },
    }));
    const reasons = page.items.filter((d) => d.reason && (d.status === "info" || d.status === "rejected")).slice(0, 5).map((d) => ({ property: d.listingTitle, avHomesSaid: d.reason.slice(0, 300) }));
    const note = page.total > rows.length ? `The newest ${rows.length} of ${plural(page.total, "deal")}.` : undefined;
    const title = whose === "team" ? "Deals that pay you" : "Your deals";
    return { data: { "Deals found": num(page.total), rows: rows.map((r) => tidy(r.cells)), reasons }, ...(rows.length ? { block: { kind: "table" as const, title, period: "Now", note, ...tableOf(rows) } } : {}) };
  },
});

const team = define({
  description: "The people in their team, how many deals each closed, and who is above them.",
  domains: null,
  status: "Finding your team",
  properties: {},
  input: z.object({}),
  run: async (scope) => {
    const { members } = await scope.read<{ members: TeamMember[] }>("/marketing/team");
    const top = [...members].sort((a, b) => b.dealCount - a.dealCount || b.joinedAt - a.joinedAt).slice(0, SHOWN);
    const rows = top.map((m) => ({ cells: { Name: m.displayName, Deals: num(m.dealCount), "Their people": num(m.teamCount), "Invited by": m.level === 1 ? "You" : m.underName, Joined: day(m.joinedAt) } }));
    const note = members.length > rows.length ? `The top ${rows.length} of ${plural(members.length, "person", "people")}.` : undefined;
    return { data: { "People in the team": num(members.length), invitedByThem: num(members.filter((m) => m.level === 1).length), rows: rows.map((r) => tidy(r.cells)) }, ...(rows.length ? { block: { kind: "table" as const, title: "Your team", period: "Now", note, ...tableOf(rows) } } : {}) };
  },
});

const buyers = define({
  description: "The buyers they handed to AV Homes and how far each has got.",
  domains: null,
  status: "Checking your buyers",
  properties: {},
  input: z.object({}),
  run: async (scope) => {
    const page = await scope.read<{ items: LeadRow[]; total: number }>("/marketing/leads");
    const rows = page.items.slice(0, SHOWN).map((l) => ({ to: `/m/buyers/${l.id}`, cells: { Buyer: l.buyerName, Stage: LEAD_STATE_LABEL[l.state], Wants: l.listingTitle || l.wantArea || undefined, "You earned": l.myShareMinor > 0 ? money(l.myShareMinor, l.currency) : undefined, "Last moved": day(l.updatedAt) } }));
    const note = page.total > rows.length ? `The latest ${rows.length} of ${plural(page.total, "buyer")}.` : undefined;
    return { data: { "Buyers found": num(page.total), rows: rows.map((r) => tidy(r.cells)) }, ...(rows.length ? { block: { kind: "table" as const, title: "Your buyers", period: "Now", note, ...tableOf(rows) } } : {}) };
  },
});

const BOARD: Record<string, string> = { this_month: "month", last_month: "last-month", this_quarter: "quarter", this_year: "year", all_time: "all" };
const leaderboard = define({
  description: "Where they rank among marketers, and who is on top.",
  domains: null,
  status: "Reading the leaderboard",
  properties: { period: { type: "string", enum: Object.keys(BOARD) }, by: { type: "string", enum: BOARD_METRICS }, among: { type: "string", enum: BOARD_SCOPES } },
  input: z.object({ period: Text, by: oneOf(BOARD_METRICS), among: oneOf(BOARD_SCOPES) }),
  run: async (scope, { period, by, among }) => {
    const board = await scope.read<LeaderboardResponse>("/marketing/leaderboard", { period: BOARD[scope.asked?.period ?? period ?? "this_month"] ?? "month", metric: by, scope: among });
    if (!board.enabled) return { data: { note: "AV Homes has turned the leaderboard off." } };
    const cash = board.metric === "value" || board.metric === "commission";
    const show = (value: number) => (cash ? money(value, board.currency) : num(value));
    const rows = board.rows.slice(0, SHOWN).map((r) => ({ cells: { Place: num(r.rank), Name: r.isMe ? `${r.name} (you)` : r.name, [say(board.metric)!]: show(r.value), ...(board.metric === "deals" ? {} : { Deals: num(r.deals) }) } }));
    const me = board.me ? (board.me.rank > 0 ? `You are number ${board.me.rank} of ${board.total}.` : "You are not ranked yet.") : undefined;
    return { data: { period: board.period.label, rankedBy: board.metric, you: me, rows: rows.map((r) => r.cells) }, ...(rows.length ? { block: { kind: "table" as const, title: "Leaderboard", period: board.period.label, note: me, ...tableOf(rows) } } : {}) };
  },
});

const rates = define({
  description: "What share of a deal they earn themselves, and from the people under them.",
  domains: null,
  status: "Reading your rates",
  properties: {},
  input: z.object({}),
  run: async (scope) => {
    const { rates: r } = await scope.read<{ rates: Record<"sale" | "rent" | "partnerSale" | "partnerRent", CommissionRates> }>("/marketing/me");
    const row = (name: string, [own, below, under]: CommissionRates) => ({ cells: { Deal: name, "You close it": percent(own), "Your invite closes it": percent(below), "Their invite closes it": percent(under) } });
    const rows = [row(`${OWNERSHIP_LABEL.av} home, sold`, r.sale), row(`${OWNERSHIP_LABEL.av} home, rented`, r.rent), row(`${OWNERSHIP_LABEL.partner} home, sold`, r.partnerSale), row(`${OWNERSHIP_LABEL.partner} home, rented`, r.partnerRent)];
    return { data: { rows: rows.map((x) => x.cells) }, block: { kind: "table", title: "What you earn", period: "In use now", ...tableOf(rows) } };
  },
});

const Amount = z.coerce.number().positive().nullish().transform((v) => v ?? undefined).catch(undefined);
const homes = define({
  description: "Homes on the site now that fit what a buyer wants. Amounts in naira, not kobo.",
  domains: null,
  status: "Searching the homes",
  properties: {
    search: { type: "string", description: "Area or name, such as Lekki" }, kind: { type: "string", enum: DEAL_KINDS }, bedrooms: { type: "integer" }, min_price: { type: "number" }, max_price: { type: "number" },
  },
  input: z.object({ search: Text, kind: oneOf(DEAL_KINDS), bedrooms: Amount, min_price: Amount, max_price: Amount }),
  run: async (scope, a) => {
    const page = await scope.read<{ items: Property[]; nextCursor: string | null }>("/public/properties", {
      status: "live", limit: 20, q: a.search, listingType: a.kind, bedrooms: a.bedrooms ? Math.round(a.bedrooms) : undefined,
      minPrice: a.min_price ? Math.round(a.min_price * 100) : undefined, maxPrice: a.max_price ? Math.round(a.max_price * 100) : undefined,
    });
    const rows = page.items.slice(0, SHOWN).map((p) => ({ cells: { Home: p.title, Price: money(p.priceMinor, p.currency), For: say(p.listingType), Where: p.city || p.location || undefined, Bedrooms: p.bedrooms ? num(p.bedrooms) : undefined } }));
    const note = page.items.length > rows.length || page.nextCursor ? `The first ${rows.length}. There are more under Listings.` : undefined;
    return { data: { homes: rows.map((r) => tidy(r.cells)), note, ...(rows.length ? {} : { found: "No home on the site fits that." }) }, ...(rows.length ? { block: { kind: "table" as const, title: "Homes that fit", period: "On the site now", note, ...tableOf(rows) } } : {}) };
  },
});

const whatNeedsMe = define({
  description: "What is waiting for them to do, and news on their deals, buyers and pay.",
  domains: null,
  status: "Checking what needs you",
  properties: {},
  input: z.object({}),
  run: async (scope): Promise<ToolResult> => {
    const { items } = await scope.read<{ items: MarketerAlert[] }>("/marketing/alerts");
    const rows = items.slice(0, 8).map((a) => ({ title: a.title, detail: a.body, guide: a.action.href.startsWith("/") ? { to: a.action.href } : null }));
    const { marketer } = await scope.read<{ marketer: Marketer }>("/marketing/me");
    return {
      data: { name: marketer.displayName, needThemToAct: items.filter((a) => a.tone === "act").length, rows: rows.map((r) => ({ title: r.title, detail: r.detail })), ...(rows.length ? {} : { note: "Nothing is waiting for them." }) },
      ...(rows.length ? { block: { kind: "todo" as const, title: "What needs you", period: "Now", rows } } : {}),
    };
  },
});

export const APP_TOOLS: Record<string, AssistantTool> = {
  my_results: results, my_money: wallet, my_deals: deals, my_team: team, my_buyers: buyers, leaderboard, my_rates: rates, find_homes: homes, what_needs_me: whatNeedsMe,
};
