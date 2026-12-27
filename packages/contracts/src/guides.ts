import type { Domain } from "./roles";
import type { TutorialId } from "./types";

interface SpotlightGuide {
  title: string;
  requires: readonly Domain[];
  start: string;
  desktopOnly?: true;
}

/** The console's walkthroughs, as much of them as the server needs to offer one. `tutorials.ts` checks it agrees. */
export const SPOTLIGHT_GUIDES = {
  "add-a-listing": { title: "Add a listing", requires: ["listings", "media"], start: "/admin/properties" },
  "list-an-estate": { title: "List an estate", requires: ["listings", "media"], start: "/admin/properties" },
  "log-a-change": { title: "Log a change for the developer", requires: ["content", "media"], start: "/admin/customize", desktopOnly: true },
  "reply-to-an-enquiry": { title: "Reply to an enquiry", requires: ["enquiries"], start: "/admin/enquiries" },
  "write-a-journal-post": { title: "Write a journal post", requires: ["content", "media"], start: "/admin/posts", desktopOnly: true },
  "follow-a-buyer": { title: "Follow up a buyer", requires: ["marketing"], start: "/admin/marketers/buyers" },
  "check-a-deal": { title: "Check a deal", requires: ["marketing"], start: "/admin/marketers/deals" },
  "pay-your-marketers": { title: "Pay your marketers", requires: ["marketing", "media"], start: "/admin/marketers/pay" },
  "sort-a-payment-problem": { title: "Sort a payment problem", requires: ["marketing", "media"], start: "/admin/marketers/problems" },
  "set-commission-rates": { title: "Set commission rates", requires: ["marketing"], start: "/admin/marketers" },
  "record-a-sale": { title: "Record a sale", requires: ["listings", "media", "marketing"], start: "/admin/properties" },
  "read-the-money": { title: "Read where the money went", requires: ["analytics", "marketing"], start: "/admin/analytics" },
  "spend-the-fund": { title: "Spend the community fund", requires: ["analytics", "marketing", "media"], start: "/admin/analytics/wallets" },
} as const satisfies Partial<Record<TutorialId, SpotlightGuide>>;

export type SpotlightGuideId = keyof typeof SPOTLIGHT_GUIDES;

export interface AppGuide {
  id: TutorialId;
  title: string;
  problem: string;
  steps: readonly { title: string; line: string }[];
}

/** The partner app's written help, which its Help screen and Loopy both read. */
export const APP_GUIDES: readonly AppGuide[] = [
  {
    id: "report-a-deal",
    title: "Report a deal",
    problem: "Tell us about a home you helped sell or rent, and send the proof.",
    steps: [
      { title: "Tap Report a deal", line: "The big round button in the middle of the bar at the bottom." },
      { title: "Pick the home", line: "Search its name, then say if it was sold or rented." },
      { title: "Put in the amount", line: "What the buyer or the tenant actually paid. You see what you could earn." },
      { title: "Add the proof", line: "A photo of the agreement or the receipt, clear enough to read." },
      { title: "Send it", line: "It shows up under Deals, marked Being checked." },
      { title: "Wait for the check", line: "AV Homes looks at your proof. It usually takes a day or two." },
      { title: "The money is yours", line: "Once it is approved, your part waits for pay day." },
    ],
  },
  {
    id: "log-a-buyer",
    title: "Log a buyer",
    problem: "Know somebody who wants to buy? Hand them over and still get paid.",
    steps: [
      { title: "Open Buyers", line: "Tap Menu at the bottom right, then Buyers." },
      { title: "Tap the plus", line: "Top right of the screen. It opens one short form." },
      { title: "Their name and number", line: "We call this number, so make sure they are expecting us." },
      { title: "Search the property", line: "Type a few letters of what they liked. Leave it out if they have not picked one." },
      { title: "Tick the options", line: "An estate holds several houses and plots. Tick every one they are interested in, not just one." },
      { title: "Send it to us", line: "We call them, book the viewing and close it. You watch every step here." },
      { title: "You are paid the same", line: "If they buy, you earn the commission you would have earned closing it yourself." },
    ],
  },
  {
    id: "invite-and-earn",
    title: "Invite people and earn",
    problem: "Share your link, and earn a slice of every deal your people close.",
    steps: [
      { title: "Find your link", line: "Tap Share my link on your home screen, or open Invite from the Menu." },
      { title: "Send it on WhatsApp", line: "One tap. The message is already written for you." },
      { title: "They sign up on your link", line: "Their account is tied to your code from the start." },
      { title: "Watch your team grow", line: "Everybody you brought in shows under Team." },
      { title: "Earn from their deals", line: "A slice of every deal they close, and a smaller slice of the deals their own people close." },
      { title: "It lands in your money", line: "With the rest of what you are owed, paid at the end of the month." },
    ],
  },
  {
    id: "share-a-listing",
    title: "Share a listing",
    problem: "Send a buyer a home on AV Homes, with your code in the link.",
    steps: [
      { title: "Open Listings", line: "Tap Menu at the bottom right, then Listings." },
      { title: "Search for the area", line: "Type what the buyer asked for, such as Lekki." },
      { title: "For sale or for rent", line: "Switch lists to match what the buyer is after." },
      { title: "Tap Share on the home", line: "Send it on WhatsApp or any app on your phone." },
      { title: "Your code is in the link", line: "An enquiry from that link names you." },
    ],
  },
  {
    id: "send-more-proof",
    title: "Send more proof",
    problem: "AV Homes asked for more on a deal. Answer it and send it back.",
    steps: [
      { title: "Tap the alert", line: "It is under Needs you on your home screen, marked Do this." },
      { title: "Read what AV Homes said", line: "It says exactly what is missing from your proof." },
      { title: "Add the photo they asked for", line: "Tap From phone, or take one with the camera." },
      { title: "Add a short note", line: "Say what you changed. It is not required." },
      { title: "Send it back", line: "Your deal goes straight back to Being checked." },
    ],
  },
  {
    id: "join-as-a-marketer",
    title: "Join as a marketer",
    problem: "Open an invite link and create your account in three steps.",
    steps: [
      { title: "Open the invite link", line: "It shows who invited you. You join their team." },
      { title: "About you", line: "Your name, email, phone, state and a password." },
      { title: "Your bank", line: "Pick your bank and type your account number, then check the name." },
      { title: "Three things, then you are in", line: "Free to join, real deals only, paid every month." },
      { title: "Create my account", line: "You land on your home screen with your own invite code." },
    ],
  },
];

/**
 * One topic, with whatever has landed.
 *
 * The generated steps win when the video exists, because those are the captions
 * burned into the picture and the list has to agree with what is on screen. The
 * video's length is the last step's end, so nothing here is hand-typed twice.
 */
