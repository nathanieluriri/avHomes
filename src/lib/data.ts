import type {
  ClientLogo,
  Office,
  SocialPlatform,
  Page,
  PriceChange,
  Property,
  SeoSettings,
  SiteStat,
  Testimonial,
} from "@avhomes/contracts";
import { canFeature, isEstate } from "@avhomes/contracts";
import { apiBase, DETAIL_REVALIDATE, LIST_REVALIDATE } from "./api-config";
import { publicApiFetch } from "./public-api-fetch";
import { demoProperties, demoStats, demoTestimonials } from "./demo-data";

/**
 * The single data access layer. Pages never fetch directly, so what the site
 * reads and how it reads it stay one decision.
 *
 * A FAILED READ FALLS BACK TO THE BUNDLED FIXTURES, BUT ONLY OUTSIDE
 * PRODUCTION, and the second half of that sentence is the important one.
 *
 * The fixtures exist so `npm run dev` is useful before a database is wired and
 * so `next build` is a gate that tests the code rather than the environment.
 * What they must never do is reach a visitor. This file used to fall back
 * unconditionally, and the comment here asserted that "a deployed site with a
 * working database never reaches it", which turned out to be exactly the wrong
 * guarantee to rely on: the API answered 501 for a missing MONGODB_URI, every
 * read failed, and the live site advertised three invented luxury properties in
 * Lekki and Ikoyi. On a real estate site that is not a cosmetic bug. A buyer
 * can open one, send an enquiry about it, and be answered about a house that
 * does not exist.
 *
 * So in production a failure yields EMPTY rather than fiction. An empty
 * storefront is a true statement about a site with no listings yet, and a
 * caller who wants to know why has the warning below in the runtime log.
 */

/*
 * `NODE_ENV`, not a variable of our own, because the two moments that need
 * fixtures are exactly the two where Next sets this to something other than
 * "production": `next dev`, and a test runner. `next build` sets it to
 * "production", so a build with no database now prerenders an empty site
 * instead of a fake one, which is still a passing gate and a more honest
 * artifact.
 */
const FIXTURES_ALLOWED = process.env.NODE_ENV !== "production";

interface FetchOptions {
  revalidate: number;
  tags?: string[];
}

/**
 * `fallback` is the fixture shape and `empty` is the same shape with nothing in
 * it. Two arguments rather than one, because only the caller knows what "none
 * of these" looks like for its own payload: a list read wants
 * `{ items: [], nextCursor: null }` and a detail read wants null.
 */
async function apiGet<T>(path: string, fallback: T, empty: T, options: FetchOptions): Promise<T> {
  const url = `${apiBase()}/api/public${path}`;
  try {
    const res = await publicApiFetch(url, {
      headers: { accept: "application/json" },
      next: { revalidate: options.revalidate, ...(options.tags ? { tags: options.tags } : {}) },
    });
    if (!res.ok) {
      // The body carries the error table's own diagnosis, including a requestId
      // that ties this line to the server's log entry for the same failure.
      const detail = await res.text().catch(() => "");
      throw new Error(`${res.status} ${detail.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (FIXTURES_ALLOWED) {
      console.warn(`[data] ${path} unavailable, serving bundled fixtures:`, reason);
      return fallback;
    }
    // Loud, and an error rather than a warning: in production this is the site
    // showing a visitor less than it holds, and the line has to be findable in
    // a log that is filtered to errors.
    console.error(`[data] ${path} unavailable, serving nothing:`, reason);
    return empty;
  }
}

/**
 * A listing with every field this build reads, whatever the API sent.
 *
 * A production build prerenders against the LIVE site, which is still the
 * previous deployment, so its API can lack fields added since. Reading one of
 * those as a string threw during prerender and failed the whole deploy. Cached
 * responses from before a release carry the same gap. Fields that exist are kept.
 */
function complete(p: Property): Property {
  const partial = p as Partial<Property> & Property;
  return {
    ...p,
    prototypes: (partial.prototypes ?? []).map((p) => ({ ...p, units: p.units ?? 1 })),
    paymentPlan: partial.paymentPlan ?? null,
    buildStage: partial.buildStage ?? null,
    titleDocument: partial.titleDocument ?? null,
    furnishing: partial.furnishing ?? null,
    serviced: partial.serviced ?? false,
    availableFrom: partial.availableFrom ?? null,
    minStay: partial.minStay ?? null,
    seoTitle: partial.seoTitle ?? "",
    seoDescription: partial.seoDescription ?? "",
    previousSlugs: partial.previousSlugs ?? [],
    offMarket: partial.offMarket ?? null,
    partnerId: partial.partnerId ?? null,
  };
}

export async function getProperties(): Promise<Property[]> {
  const page = await apiGet<Page<Property>>(
    "/properties?limit=48",
    { items: demoProperties, nextCursor: null },
    { items: [], nextCursor: null },
    { revalidate: LIST_REVALIDATE, tags: ["properties"] },
  );
  return page.items.map(complete);
}

/** The API's default order and page size, so a fixture page holds what a real one would. */
function newestPage(rows: Property[], limit: number): Property[] {
  return [...rows].sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0)).slice(0, limit);
}

export async function getFeaturedProperties(): Promise<Property[]> {
  const page = await apiGet<Page<Property>>(
    "/properties?featured=1&limit=6",
    { items: newestPage(demoProperties.filter((p) => p.featured && canFeature(p)), 6), nextCursor: null },
    { items: [], nextCursor: null },
    { revalidate: LIST_REVALIDATE, tags: ["properties"] },
  );
  if (page.items.length > 0) return page.items.map(complete);
  // Closing or archiving clears featured, so an empty set is a normal state. The
  // homepage then shows the newest live listings, as the admin storefront card says.
  const newest = await getProperties();
  return newest.filter(canFeature).slice(0, 6);
}

/**
 * Estates on their own page of 48, so an estate older than the newest 48
 * listings still reaches the Estates group on `/listings`.
 */
export async function getEstates(): Promise<Property[]> {
  const page = await apiGet<Page<Property>>(
    "/properties?kind=estate&limit=48",
    { items: newestPage(demoProperties.filter((p) => isEstate(p.type)), 48), nextCursor: null },
    { items: [], nextCursor: null },
    { revalidate: LIST_REVALIDATE, tags: ["properties"] },
  );
  return page.items.map(complete);
}

/**
 * Everything a visitor can reach, in one list.
 *
 * The main read is the newest 48 and estates have a read of their own, so an
 * estate older than the 48th listing is missing from the first and present in
 * the second. The listings index has merged the two since it was written; this
 * is that merge moved somewhere the place pages and the sitemap can share it.
 * A place page built from a narrower list than the grid it was reached from
 * loses listings for no reason a reader could ever work out.
 */
export async function getListingUniverse(): Promise<Property[]> {
  const [latest, estates] = await Promise.all([getProperties(), getEstates()]);
  const seen = new Set(latest.map((p) => p.id));
  return [...latest, ...estates.filter((p) => !seen.has(p.id))];
}

export interface PropertyDetail {
  property: Property;
  similar: Property[];
}

/**
 * The detail read returns its similar listings in the same response, so a
 * property page is one round trip rather than two.
 */
export async function getPropertyDetail(slug: string): Promise<PropertyDetail | null> {
  const fallbackProperty = demoProperties.find((p) => p.slug === slug);
  const fallback: PropertyDetail | null = fallbackProperty
    ? {
        property: fallbackProperty,
        similar: demoProperties
          .filter((p) => p.id !== fallbackProperty.id && p.type === fallbackProperty.type)
          .slice(0, 3),
      }
    : null;

  const url = `${apiBase()}/api/public/properties/${encodeURIComponent(slug)}`;
  try {
    const res = await publicApiFetch(url, {
      headers: { accept: "application/json" },
      next: { revalidate: DETAIL_REVALIDATE, tags: ["properties", `property-${slug}`] },
    });
    // A 404 is an ANSWER, not an outage. Falling back to a fixture here would
    // resurrect a listing the operator deliberately unpublished.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status}`);
    const detail = (await res.json()) as PropertyDetail;
    return { property: complete(detail.property), similar: detail.similar.map(complete) };
  } catch (err) {
    const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (FIXTURES_ALLOWED) {
      console.warn(`[data] property ${slug} unavailable, serving bundled fixtures:`, reason);
      return fallback;
    }
    // Null, which the page renders as a 404. A fixture here would be a detail
    // page for a house nobody is selling, with a working enquiry form on it.
    console.error(`[data] property ${slug} unavailable, serving nothing:`, reason);
    return null;
  }
}

export async function getPropertyBySlug(slug: string): Promise<Property | undefined> {
  return (await getPropertyDetail(slug))?.property;
}

interface SitePayload {
  testimonials: Testimonial[];
  stats: SiteStat[];
}

async function getSite(): Promise<SitePayload> {
  return apiGet<SitePayload>(
    "/site",
    { testimonials: demoTestimonials, stats: demoStats },
    { testimonials: [], stats: [] },
    { revalidate: DETAIL_REVALIDATE, tags: ["site"] },
  );
}

export async function getTestimonials(): Promise<Testimonial[]> {
  return (await getSite()).testimonials;
}

export async function getStats(): Promise<SiteStat[]> {
  return (await getSite()).stats;
}

const PRICE_REDUCED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/** True when the newest priceHistory entry cut the price, and did so within the last 90 days. */
// TODO(test): false on an empty history, false when the newest entry raised the price, false
//   once `at` is more than 90 days old, true at exactly the boundary.
export function isPriceReduced(
  priceHistory: readonly PriceChange[],
  now: number = Date.now(),
): boolean {
  const newest = priceHistory[priceHistory.length - 1];
  if (!newest) return false;
  return newest.toMinor < newest.fromMinor && now - newest.at <= PRICE_REDUCED_WINDOW_MS;
}

export interface PublicSettings {
  contactPhone: string;
  contactEmail: string;
  whatsappNumber: string;
  offices: Office[];
  clientLogos: ClientLogo[];
  social: Record<SocialPlatform, string>;
  seo: SeoSettings;
}

/**
 * The contact facts, which have NO fixture and never will.
 *
 * Every other read in this file has a bundled fallback so `npm run dev` is
 * useful before a database exists. This one deliberately does not: a phone
 * number is the exact kind of value that must never be invented, and the site
 * already shipped `+234 800 000 0000` once. Both arms return empty, and every
 * surface treats empty as "hide the block".
 */
const NO_SETTINGS: PublicSettings = {
  contactPhone: "",
  contactEmail: "",
  whatsappNumber: "",
  offices: [],
  clientLogos: [],
  social: { linkedin: "", instagram: "", threads: "", facebook: "", x: "" },
  seo: { googleVerification: "", googleBusinessProfileUrl: "" },
};

/**
 * The settings as they arrive, which is not always the settings as typed.
 *
 * `seo` is optional HERE and required on `PublicSettings`, and the gap between
 * those two lines is one deployment. A Vercel build fetches its own PRODUCTION
 * ALIAS for page data, and that alias still answers from the previous
 * deployment while the new one is being built, so the first build after a field
 * is added reads an API that has never heard of it. This is the boundary being
 * honest about the one moment the wire type cannot hold.
 *
 * It has already cost a deployment once, when `mapUrl` was added: see 5165b42.
 * It is worse for this field than for that one, because the only reader is the
 * marketing layout, and a TypeError in a layout takes every page under it down
 * rather than one route.
 *
 * CI cannot catch it. The workflow builds with no environment at all, so every
 * read falls back to the bundled defaults below, which do carry the field.
 */
type WireSettings = Omit<PublicSettings, "seo" | "social"> & {
  seo?: Partial<SeoSettings>;
  // Partial for the same reason: `threads` joined the platforms after the API shipped.
  social?: Partial<Record<SocialPlatform, string>>;
};

export async function getSiteSettings(): Promise<PublicSettings> {
  const payload = await apiGet<{ settings: WireSettings }>(
    "/settings",
    { settings: NO_SETTINGS },
    { settings: NO_SETTINGS },
    { revalidate: DETAIL_REVALIDATE, tags: ["settings"] },
  );
  // Spread over the defaults rather than substituted for them, so a payload
  // carrying one of the two fields keeps it and an absent one reads as not set.
  return {
    ...payload.settings,
    social: { ...NO_SETTINGS.social, ...payload.settings.social },
    seo: { ...NO_SETTINGS.seo, ...payload.settings.seo },
  };
}

/*
 * Is the marketer app taking new people.
 *
 * `open` is optional on the wire although the route has always sent it: a build
 * prerenders against the deployment that is still live, so every read added
 * here has to survive an answer shaped like the previous release. Absent reads
 * as closed, because the one failure worth avoiding is the front door
 * advertising a door that is shut.
 */
interface WireJoinGate {
  open?: boolean;
}

export async function getMarketerJoinOpen(): Promise<boolean> {
  const gate = await apiGet<WireJoinGate>(
    "/marketing/join",
    { open: true },
    { open: false },
    { revalidate: DETAIL_REVALIDATE, tags: ["marketing-join"] },
  );
  return gate.open ?? false;
}

/** `wa.me/<digits>` with the enquiry already typed, or null when unset. */
export function whatsappHref(number: string, message: string): string | null {
  if (number.trim() === "") return null;
  return `https://wa.me/${number}?text=${encodeURIComponent(message)}`;
}

/** Re-exported so components import their formatting from one place. */
export {
  BUILD_STAGE_LABELS,
  estateSummary,
  formatPrice,
  formatPriceShort,
  formatSqm,
  listingMapEmbedSrc,
  listingSeoDescription,
  listingSeoTitle,
  mapDirectionsHref,
  sqftToSqm,
  FURNISHING_LABELS,
  hasOptions,
  isBuilding,
  isCommercial,
  isEstate,
  isPlaza,
  optionNoun,
  listingLabel,
  minStayLabel,
  moveInTotalMinor,
  normalizeFees,
  paymentPlanFor,
  prototypeLabel,
  statusLabel,
  TITLE_DOCUMENT_LABELS,
  TITLE_DOCUMENT_SHORT,
} from "@avhomes/contracts";
