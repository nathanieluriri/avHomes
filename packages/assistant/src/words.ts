import { DEFAULT_CURRENCY, ROLE_INFO, formatMoney, type Domain, type Role } from "@avhomes/contracts";
import { z } from "zod";
import { NAMED, lagosDay, resolvePeriod, sayDay, type PeriodArgs, type Span } from "./period";
import type { ToolScope } from "./scope";

export type Cell = string | undefined;

export const money = (minor: number, currency = DEFAULT_CURRENCY): string => formatMoney(minor, currency).replace(/\u00a0/g, " ");
export const num = (n: number): string => n.toLocaleString("en");
export const plural = (n: number, one: string, many = `${one}s`): string => `${num(n)} ${n === 1 ? one : many}`;
export const day = (at: number | null | undefined): Cell => (at ? sayDay(lagosDay(at)) : undefined);
export const say = (word: string | null | undefined): Cell =>
  word ? word.charAt(0).toUpperCase() + word.slice(1).replace(/[_-]/g, " ") : undefined;
export const cut = (text: string | null | undefined, to = 90): Cell => {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? (line.length > to ? `${line.slice(0, to - 3).trimEnd()}...` : line) : undefined;
};
export const percent = (rate: number): string => `${rate}%`;

export const change = (now: number, before: number | null): Cell => {
  if (before === null || before <= 0) return undefined;
  if (now === before) return "Same as before";
  return `${now > before ? "Up" : "Down"} ${Math.round((Math.abs(now - before) / before) * 100)}%`;
};

const DOMAIN_WORDS: Record<Domain, string> = {
  listings: "listings and testimonials",
  content: "the journal, subscribers and newsletters",
  media: "the media library",
  enquiries: "enquiries",
  analytics: "analytics",
  team: "the team and partner companies",
  marketing: "marketers and buyers",
  finance: "money, deals and pay day",
  danger: "owner-only screens",
};

/** Said the same way every time, so nobody is told a thing does not exist when it is only closed to them. */
export const noAccess = (role: Role, domains: readonly Domain[]): string =>
  `Their role (${ROLE_INFO[role].label}) cannot open ${domains.map((d) => DOMAIN_WORDS[d]).join(" or ")}. Tell them exactly that, and that the owner can change roles under Team.`;

export const accessWords = (role: Role): string => {
  const { grants, label } = ROLE_INFO[role];
  if (grants === "all") return `Their role is ${label}, which opens everything.`;
  return `Their role is ${label}. It opens ${grants.map((d) => DOMAIN_WORDS[d]).join(", ") || "their own records only"}. If they ask for anything else, say their role cannot open it.`;
};

const maybe = <T>(value: T | null | undefined): T | undefined => value ?? undefined;
export const Text = z.string().trim().max(120).nullish().transform((v) => v || undefined);
export const oneOf = <const T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullish().transform(maybe).catch(undefined);
const Day = z.string().trim().nullish().transform((v) => v || undefined);
export const Period = {
  days: z.coerce.number().int().nullish().transform((v) => v || undefined),
  period: oneOf(NAMED),
  from: Day,
  to: Day,
};
export const PERIOD_PROPS = {
  days: { type: "integer", description: "Any number of days back" },
  period: { type: "string", enum: NAMED },
  from: { type: "string", description: "YYYY-MM-DD" },
  to: { type: "string", description: "YYYY-MM-DD, included" },
};

/** The dates to read, and the query that asks a route for exactly them. */
export function when(scope: ToolScope, args: PeriodArgs): Span & { query: Record<string, string | number> } {
  const wanted = scope.asked ?? args;
  const span = resolvePeriod(wanted, scope.now);
  return { ...span, query: wanted.period === "all_time" ? { period: "all" } : { from: span.range.from, to: span.range.to } };
}

export const namesPeriod = (scope: ToolScope, args: PeriodArgs): boolean => Boolean(scope.asked ?? args.days ?? args.period ?? args.from ?? args.to);

/** Rows of named cells, as a table that leaves out columns nothing filled. */
export function tableOf(rows: { cells: Record<string, Cell>; to?: string }[]) {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r.cells)))].filter((name) => rows.some((r) => r.cells[name]));
  const numeric = (name: string) => rows.every((r) => !r.cells[name] || /^[₦$£€\-\d][\d,.%]*$/.test(r.cells[name]));
  return {
    columns: names.map((label) => ({ label, ...(numeric(label) ? { numeric: true } : {}) })),
    rows: rows.map((r) => ({ cells: names.map((name) => r.cells[name] ?? ""), ...(r.to ? { to: r.to } : {}) })),
  };
}

export const tidy = (cells: Record<string, Cell>): Record<string, string> =>
  Object.fromEntries(Object.entries(cells).filter((e): e is [string, string] => Boolean(e[1])));
