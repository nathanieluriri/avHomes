import type { Migration } from "../migrate";
import { migration0001 } from "./0001_init";
import { migration0002 } from "./0002_visits";
import { migration0003 } from "./0003_visits_views_index";
import { migration0004 } from "./0004_subscribers";
import { migration0005 } from "./0005_enquiry_threads";
import { migration0006 } from "./0006_design_notes";
import { migration0007 } from "./0007_listing_truth";
import { migration0008 } from "./0008_audit";
import { migration0009 } from "./0009_estates_and_terms";
import { migration0010 } from "./0010_tutorial_progress";
import { migration0011 } from "./0011_marketing";
import { migration0012 } from "./0012_leads";
import { migration0013 } from "./0013_ledger_reversal";
import { migration0014 } from "./0014_marketers_are_not_team";
import { migration0015 } from "./0015_analytics_and_funds";
import { migration0016 } from "./0016_invites_know_every_role";
import { migration0017 } from "./0017_partner_companies";
import { migration0018 } from "./0018_mail_console_state";
import { migration0019 } from "./0019_property_types_follow_contracts";
import { migration0020 } from "./0020_push_and_unsent_mail";
import { migration0021 } from "./0021_partners_on_the_list";
import { migration0022 } from "./0022_whatsapp_clicks";
import { migration0023 } from "./0023_whatsapp_link_history";
import { migration0029 } from "./0029_accountant_and_messages";
import { migration0030 } from "./0030_audit_knows_accounts";
import { migration0031 } from "./0031_assistant";
import { migration0032 } from "./0032_assistant_reliability";
import { migration0033 } from "./0033_loopy";
import { migration0034 } from "./0034_mail_queue";

/**
 * The ordered list. Append only, and never renumber a tag that has shipped:
 * the ledger keys on the string, so a rename re-runs a migration that already
 * applied.
 *
 * Read the folder, not this file, for the next number. A list in a document
 * goes stale; `ls packages/db/src/migrations` cannot.
 */
export const MIGRATIONS: readonly Migration[] = [
  migration0001,
  migration0002,
  migration0003,
  migration0004,
  migration0005,
  migration0006,
  migration0007,
  migration0008,
  migration0009,
  migration0010,
  migration0011,
  migration0012,
  migration0013,
  migration0014,
  migration0015,
  migration0016,
  migration0017,
  migration0018,
  migration0019,
  migration0020,
  migration0021,
  migration0022,
  migration0023,
  migration0029,
  migration0030,
  migration0031,
  migration0032,
  migration0033,
  migration0034,
];
