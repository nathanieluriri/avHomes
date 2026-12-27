import { hasDomain, isConsoleRole, isScopedRole, type Role } from "@avhomes/contracts";

/** Four things worth asking on this screen, and never one this role cannot open. */
export function startersFor(role: Role, pathname: string): string[] {
  const at = (path: string) => pathname.startsWith(path);
  if (!isConsoleRole(role) || /^\/m(\/|$)/.test(pathname)) {
    const here = at("/m/deals")
      ? ["What is happening with my deals?", "How do I report a deal?"]
      : at("/m/team") || at("/m/invite")
        ? ["Who is doing best in my team?", "How do I invite someone?"]
        : at("/m/buyers")
          ? ["How are my buyers doing?", "How do I log a buyer?"]
          : at("/m/listings")
            ? ["Which homes can I sell in Lekki?", "How do I share a listing?"]
            : ["How much did I earn this month?", "Where am I on the leaderboard?"];
    return [...new Set(["What should I do next?", ...here, "When will I be paid?", "What do I earn on a sale?"])].slice(0, 4);
  }
  if (isScopedRole(role)) return ["What is missing on my listings?", "How much did I sell this year?", "Which listing gets the most views?", "Show me how to add a listing"];
  const can = (domain: Parameters<typeof hasDomain>[1]) => hasDomain(role, domain);
  const here: (string | false)[] = /^\/admin\/properties\/[^/]+/.test(pathname)
    ? [can("listings") && "Is anything missing on this listing?", can("listings") && "Show me how to change its price"]
    : at("/admin/properties")
      ? [can("analytics") && "Which listings get views but no enquiries?", can("listings") && "Show me how to add a listing"]
      : at("/admin/enquiries")
        ? [can("enquiries") && "Which enquiries are waiting for a reply?", can("enquiries") && "Show me how to reply"]
        : at("/admin/marketers/deals")
          ? [can("finance") && "Which deals are waiting for me?", can("marketing") && "Show me how to check a deal"]
          : at("/admin/marketers")
            ? [can("analytics") && "Who sold the most this month?", can("marketing") && "How many marketers joined this week?"]
            : at("/admin/posts") || at("/admin/newsletters")
              ? [can("content") && "Which posts are still drafts?", can("content") && "Show me how to write a post"]
              : at("/admin/team") || at("/admin/partners")
                ? [can("team") && "Which partner applications are open?", can("team") && "Show me how to invite a teammate"]
                : at("/admin/accounts")
                  ? [can("finance") && "How much do we owe marketers?", can("finance") && "Which plan payments are overdue?"]
                  : [];
  if (at("/admin/profile")) here.push("Improve my email signature", "What is missing from my signature?");
  const more = [
    can("finance") && "How are sales doing this month?",
    can("enquiries") && "Which enquiries are waiting for a reply?",
    can("analytics") && "Who sold the most this month?",
    can("content") && "Which posts are still drafts?",
    can("listings") && "Which listings are still drafts?",
  ];
  return [...new Set(["What should I fix today?", ...here, ...more].filter((s): s is string => Boolean(s)))].slice(0, 4);
}
