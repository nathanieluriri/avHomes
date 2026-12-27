import { APP_GUIDES, SPOTLIGHT_GUIDES, hasDomain, isAdminRole, type AppGuide, type Domain, type SpotlightGuideId, type TutorialId } from "@avhomes/contracts";
import { z } from "zod";
import { mayFollow } from "./console-tools";
import { Unclear, define, type AssistantTool, type ToolResult, type ToolScope } from "./scope";
import { noAccess } from "./words";

interface HowTo {
  title: string;
  to: string;
  steps: readonly string[];
  domain?: Domain;
  /** Owner and developer only. */
  admin?: true;
}

/** Jobs without a walkthrough. Every button is named as the screen names it. */
const HOW_TO = {
  change_a_price: { title: "Change a price", to: "/admin/properties", domain: "listings", steps: ["Open the listing from Listings.", "Type the new amount in Price.", "Save it."] },
  add_a_testimonial: { title: "Add a testimonial", to: "/admin/testimonials", domain: "listings", steps: ["Press New testimonial.", "Fill in what they said, their name and a rating.", "Press Add testimonial."] },
  send_a_newsletter: { title: "Send a newsletter", to: "/admin/newsletters", domain: "content", steps: ["Press New newsletter and write it.", "Press Send me a test and read it in your inbox.", "Press Send to all subscribers."] },
  add_subscribers: { title: "Add subscribers", to: "/admin/subscribers", domain: "content", steps: ["Press Add subscribers.", "Paste the email addresses.", "Press Add to list."] },
  ask_for_an_email_template: { title: "Ask for an email template", to: "/admin/email-templates", domain: "content", steps: ["Press New template request.", "Say when it is sent, to whom and what it should say.", "Press Send to the developer."] },
  upload_photos: { title: "Upload photos and videos", to: "/admin/images", domain: "media", steps: ["Open Media.", "Upload the photos, GIFs or videos.", "Pick them from any listing or post."] },
  invite_a_teammate: { title: "Invite a teammate", to: "/admin/team", domain: "team", steps: ["Find Invite someone.", "Type their email and pick a role.", "Press Send invite."] },
  change_a_role: { title: "Change someone's role", to: "/admin/team", domain: "team", steps: ["Find the person on Team.", "Press Change role and pick the new one."] },
  answer_a_partner_application: { title: "Answer a partner application", to: "/admin/partners/applications", domain: "team", steps: ["Open the application and read what they have to list.", "Press Approve and invite, or say why not and send the refusal."] },
  suspend_a_partner: { title: "Suspend a partner company", to: "/admin/partners", domain: "team", steps: ["Open the company.", "Press Suspend under Access and say why."] },
  check_a_plan_payment: { title: "Check a plan payment", to: "/admin/marketers/deals", domain: "marketing", steps: ["Open the deal the payment is on.", "Look at the proof beside the payment.", "Press Verify, or Reject and say why."] },
  message_a_marketer: { title: "Message a marketer", to: "/admin/marketers", domain: "marketing", steps: ["Open the marketer.", "Write the message and send it."] },
  post_an_update: { title: "Post an update for marketers", to: "/admin/marketers/updates", domain: "marketing", steps: ["Press New update.", "Write a title and the text, and pick the days it shows.", "Press Add update."] },
  change_the_whatsapp_link: { title: "Change the WhatsApp group link", to: "/admin/marketers/whatsapp", domain: "marketing", steps: ["Press Change link.", "Paste the new invite link and pick why it is changing.", "Save it."] },
  add_marketing_tools: { title: "Add marketing tools and merch", to: "/admin/marketers/tools", domain: "marketing", steps: ["Pick the list: merch, trainings or guides.", "Add the item and turn on Show to partners.", "Save it."] },
  download_the_books: { title: "Download the balance sheet", to: "/admin/accounts", domain: "finance", steps: ["Pick the period at the top.", "Press Excel or CSV."] },
  change_contact_details: { title: "Change the site's contact details", to: "/admin/settings", admin: true, steps: ["Find How buyers reach you.", "Change the phone, WhatsApp or email.", "Save it."] },
  see_who_changed_what: { title: "See who changed what", to: "/admin/audit", domain: "danger", steps: ["Narrow the list by person, kind or date.", "Open a line to see what it was before."] },
  edit_my_profile: { title: "Edit your profile", to: "/admin/profile", steps: ["Change your photo, name, job title or phone.", "Save it."] },
} as const satisfies Record<string, HowTo>;

const YOU = "You make the change yourself. Nothing is saved until you press the last button.";

export function howToTool(scope: Pick<ToolScope, "user" | "app">): AssistantTool {
  const says = "Puts a button on their screen that shows them how to do something. Use it whenever they ask how to do, add, change, send or record anything.";
  if (scope.app) {
    const guides = APP_GUIDES.filter((g) => g.id !== "join-as-a-marketer");
    return define({
      description: `${says} Topics: ${guides.map((g) => `${g.id} (${g.title})`).join("; ")}.`,
      domains: null,
      status: "Finding the steps",
      properties: { topic: { type: "string", enum: guides.map((g) => g.id) } },
      input: z.object({ topic: z.string() }),
      run: async (_scope, { topic }): Promise<ToolResult> => {
        const guide: AppGuide | undefined = guides.find((g) => g.id === topic);
        if (!guide) throw new Unclear("There is no guide for that. Say so, and point them to Help in the Menu.");
        const steps = guide.steps.map((s) => s.title);
        return { data: { shown: guide.title, steps: guide.steps.map((s) => `${s.title}: ${s.line}`) }, block: { kind: "guide", title: guide.title, period: "", steps, guide: { to: APP_SCREENS[guide.id] ?? "/m/help" } } };
      },
    });
  }
  const { role } = scope.user;
  const tours = (Object.keys(SPOTLIGHT_GUIDES) as SpotlightGuideId[]);
  const open = (h: HowTo) => (h.admin ? isAdminRole(role) : !h.domain || hasDomain(role, h.domain));
  const others = Object.entries(HOW_TO) as [string, HowTo][];
  return define({
    description: `${says} Topics: ${[...tours, ...others.map(([id]) => id)].join(", ")}.`,
    domains: null,
    status: "Finding the steps",
    properties: { topic: { type: "string", enum: [...tours, ...others.map(([id]) => id)] } },
    input: z.object({ topic: z.string() }),
    run: async (at, { topic }): Promise<ToolResult> => {
      if (Object.hasOwn(SPOTLIGHT_GUIDES, topic)) {
        const tour = topic as SpotlightGuideId;
        const guide = SPOTLIGHT_GUIDES[tour];
        if (!mayFollow(at, tour)) throw new Unclear(noAccess(role, guide.requires.filter((d) => !hasDomain(role, d))));
        const wide = "desktopOnly" in guide;
        return {
          data: { shown: guide.title, button: "Show me. It walks them through it on the real screen.", ...(wide ? { needs: "A computer, not a phone. Say so." } : {}) },
          block: { kind: "guide", title: guide.title, period: "", steps: [], note: wide ? "This one needs a computer with a wide screen." : YOU, guide: { tour, to: guide.start } },
        };
      }
      const how: HowTo | undefined = Object.hasOwn(HOW_TO, topic) ? HOW_TO[topic as keyof typeof HOW_TO] : undefined;
      if (!how) throw new Unclear("There is no guide for that. Say so, and name the closest topic you do have.");
      if (!open(how)) throw new Unclear(how.domain ? noAccess(role, [how.domain]) : "Only the owner and developers can do this. Tell them so.");
      return { data: { shown: how.title, button: "Open screen", steps: how.steps }, block: { kind: "guide", title: how.title, period: "", steps: [...how.steps], guide: { to: how.to } } };
    },
  });
}

const APP_SCREENS: Partial<Record<TutorialId, string>> = {
  "report-a-deal": "/m/deals/new",
  "log-a-buyer": "/m/buyers/new",
  "invite-and-earn": "/m/invite",
  "share-a-listing": "/m/listings",
  "send-more-proof": "/m/alerts",
};
