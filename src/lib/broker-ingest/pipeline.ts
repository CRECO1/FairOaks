/**
 * End-to-end pipeline: list -> fetch -> extract -> drop non-listings -> dedup-insert.
 *
 * Idempotent and safe to re-run (dedup guards against re-inserting known properties).
 * Used by both the weekly cron route and scripts/broker-backfill.mjs.
 */

import { getBrokerAccessToken, listMessageIds, fetchEmail, fetchHostedImages } from './gmail';
import { extractListing, extractDigestListings, MODEL } from './extract';
import { upsertProperties, fetchExistingRows } from './upsert';
import { recoverAddress, recoveryNote } from './address-recover';
import type { Extraction, FetchedEmail, GmailImage, PropertyRecord } from './types';

/**
 * Property photos for a listing: prefer actually-attached images (rare), otherwise
 * pull the hosted photos linked in the email HTML. Largest first, so photos[0] is the
 * hero shot that drives the preview thumbnail. Only called for single listings.
 */
async function pickPhotos(email: FetchedEmail): Promise<GmailImage[]> {
  const bySize = (a: GmailImage, b: GmailImage) => b.data.length - a.data.length;
  // A SUBSTANTIAL attached image is a real flyer/photo — use it. But a small attached
  // image is almost always a logo/signature, so don't let it block the hosted property
  // photos: fall through to those, and only use small attachments as a last resort.
  const substantial = email.images.filter((im) => im.data.length > 40_000); // ~30KB+
  if (substantial.length) return substantial.sort(bySize).slice(0, 3);
  const hosted = await fetchHostedImages(email.html, 3);
  if (hosted.length) return hosted;
  // Last resort: only a non-tiny attached image (a real photo, not a ~5KB logo).
  // Better to save no photo — and show the placeholder — than a wrong one.
  return email.images.filter((im) => im.data.length > 20_000).sort(bySize).slice(0, 3);
}

/**
 * Cheap gate for the digest path: only spend a second model call mining a
 * roundup when the email is plausibly one (a marketplace sender, or a subject
 * that reads like a "recommended/featured/new listings" blast). Keeps us from
 * hallucinating listings out of newsletters and tenant-need broadcasts.
 */
function looksLikeDigest(email: { from: string; subject: string }): boolean {
  const from = (email.from || '').toLowerCase();
  if (/crexi|loopnet|commercialcafe|commercialsearch|commercialexchange|catylist|brevitas|biproxi|commercialedge/.test(from)) return true;
  const subj = (email.subject || '').toLowerCase();
  return /(recommended|featured|new listings|listings for you|properties for you|just listed|matching your search|weekly (update|listings)|top (listings|properties))/.test(subj);
}

/**
 * Default Gmail search: broker blasts almost always contain an unsubscribe footer,
 * a size ("SF" / "square feet" / "acres"), and a lease/sale/available/sublease cue.
 */
export const DEFAULT_QUERY =
  'unsubscribe (SF OR acres OR "square feet") (lease OR sale OR available OR sublease)';

export interface PipelineOptions {
  /** Full Gmail query. Defaults to DEFAULT_QUERY. */
  query?: string;
  /** Max messages to scan. Default 50. */
  limit?: number;
  /** Actually write to the DB. Default false (dry run). */
  commit?: boolean;
  /** Max flyer images sent to Claude per email. Default 6. */
  maxImages?: number;
  /** Optional progress callback for CLI logging. */
  onProgress?: (msg: string) => void;
  /** Also mine marketplace digests (Crexi/LoopNet roundups) for many listings. Default true. */
  digests?: boolean;
  /**
   * Epoch-ms wall-clock cutoff. Once passed, no further emails are started: the chunk in flight is
   * flushed and the run returns normally with timedOut=true. Gmail lists newest first, so the
   * newest mail is always handled before the clock runs out. Without this a run that re-extracts
   * the whole label (one Claude call per email, in sequence) outlasted the 300s function limit,
   * was killed before it could write its heartbeat, and the watchdog reported a missed crawl.
   */
  deadline?: number;
}

export interface PipelineResult {
  scanned: number;
  /** Emails actually fetched/extracted before the deadline (== scanned unless timedOut). */
  processed: number;
  /** The run hit its deadline and left the older tail of the label for the next run. */
  timedOut: boolean;
  listings: number;
  nonListings: number;
  extractErrors: number;
  /** Up to 5 distinct fetch/extract error messages seen this run (for alerting). */
  errorSample: string[];
  inserted: number;
  dupSkipped: number;
  skippedNoAddress: number;
  photosAdded: number;
  /** Listings that arrived with no street address and got one from the agent's contact link or the flyer image. */
  addressesRecovered: number;
  /** Existing duplicate rows enriched with previously-missing data (broker + digest). */
  enriched: number;
  /** Total individual fields filled in across all enriched rows. */
  fieldsEnriched: number;
  model: string;
  /** The de-duplicated records that were (or, on a dry run, would be) inserted. */
  wouldInsert: PropertyRecord[];
  /** Multi-listing marketplace-digest path (Crexi/LoopNet roundups), source='digest'. */
  digestListingsFound: number;
  digestInserted: number;
  digestDupSkipped: number;
  digestWouldInsert: PropertyRecord[];
}

/** A readable property title from a broker email subject ("RE:"/"FW:" and marketing tags removed), or null if nothing usable is left. */
export function thinListingTitle(subject: string | null | undefined): string | null {
  const t = (subject ?? '')
    .replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '')
    .replace(/^\s*(new|price reduced|price drop|just listed|on market|for (sale|lease)(\s+or\s+(sale|lease))?)\s*[|:–-]+\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length >= 8 ? t.slice(0, 120) : null;
}

export async function runPipeline(opts: PipelineOptions = {}): Promise<PipelineResult> {
  const query = opts.query ?? DEFAULT_QUERY;
  const limit = opts.limit ?? 50;
  const commit = opts.commit ?? false;
  const maxImages = opts.maxImages ?? 6;
  const digests = opts.digests ?? true;
  const log = opts.onProgress ?? (() => {});

  const token = await getBrokerAccessToken();
  const ids = await listMessageIds(token, query, limit);
  log(`Scanning ${ids.length} message(s)...`);

  // Accumulators. We flush to the DB in chunks (below) rather than once at the end,
  // so a run that hits the serverless time limit mid-label still persists — and
  // enriches — every chunk it finished, instead of losing the whole run's work.
  let nonListings = 0;
  let extractErrors = 0;
  let listings = 0;
  const errorSample: string[] = [];
  const noteError = (msg: string) => {
    const m = (msg || 'unknown error').slice(0, 300);
    if (errorSample.length < 5 && !errorSample.includes(m)) errorSample.push(m);
  };
  let inserted = 0;
  let dupSkipped = 0;
  let skippedNoAddress = 0;
  let photosAdded = 0;
  let addressesRecovered = 0;
  let enriched = 0;
  let fieldsEnriched = 0;
  const wouldInsert: PropertyRecord[] = [];
  let digestListingsFound = 0;
  let digestInserted = 0;
  let digestDupSkipped = 0;
  const digestWouldInsert: PropertyRecord[] = [];

  // One dedup index for the whole run, mutated as each chunk commits so later
  // chunks (and the digest pass) dedup against what earlier chunks just inserted.
  const existing = await fetchExistingRows();

  const CHUNK = 6;
  let i = 0;
  let timedOut = false;
  for (let c = 0; c < ids.length; c += CHUNK) {
    if (opts.deadline && Date.now() > opts.deadline) { timedOut = true; break; }
    const items: Array<{ extraction: Extraction; photos?: GmailImage[] }> = [];
    const digestItems: Array<{ extraction: Extraction }> = [];

    for (const id of ids.slice(c, c + CHUNK)) {
      // Checked per email, not just per chunk: one chunk is six sequential Claude calls.
      if (opts.deadline && Date.now() > opts.deadline) { timedOut = true; break; }
      i++;
      const email = await fetchEmail(token, id, maxImages);
      if (!email) {
        extractErrors++;
        noteError(`fetch failed (message ${id})`);
        log(`  [${i}/${ids.length}] fetch failed (${id})`);
        continue;
      }
      try {
        const ex = await extractListing(email);
        if (!ex.is_listing) {
          nonListings++;
          // A roundup the single-listing pass discards — mine it for ALL its listings.
          if (digests && looksLikeDigest(email)) {
            try {
              const ds = await extractDigestListings(email);
              for (const d of ds) digestItems.push({ extraction: d });
              log(`  [${i}/${ids.length}] DIGEST — ${ds.length} listing(s) from "${email.subject.slice(0, 50)}"`);
            } catch (err) {
              noteError('digest: ' + (err as Error).message);
              log(`  [${i}/${ids.length}] digest error — ${(err as Error).message}`);
            }
          } else {
            log(`  [${i}/${ids.length}] not a listing — "${email.subject.slice(0, 60)}"`);
          }
          continue;
        }
        // A flyer whose street address lives only in remote images / a brochure link (typical of brokerage blasts) extracts with no name
        // and no address, and upsert drops it silently. Keep it, named after the email's own subject and flagged to verify, so the lead
        // reaches the Property DB instead of vanishing. Re-scans dedup on the subject-derived name.
        if (!ex.name && !ex.address) {
          const title = thinListingTitle(email.subject);
          if (title) {
            ex.name = title;
            ex.notes = ex.notes ? `[Thin — address not in the email, verify] ${ex.notes}` : '[Thin — address not in the email (flyer/brochure link), verify]';
          }
        }
        // No street address came out of the text or attached images. Brokerage blasts keep it in HOSTED flyer images or in the agents'
        // contact-link subjects, so try those. A recovered address is stamped "verify" in the notes; a failure here never loses the listing.
        if (!ex.address) {
          try {
            const rec = await recoverAddress(email, email.images);
            if (rec) {
              ex.address = rec.address;
              if (!ex.city && rec.city) ex.city = rec.city;
              if (!ex.zip && rec.zip) ex.zip = rec.zip;
              ex.notes = ex.notes ? `${ex.notes}\n${recoveryNote(rec)}` : recoveryNote(rec);
              addressesRecovered++;
            }
          } catch (err) {
            noteError('address recovery: ' + (err as Error).message);
          }
        }
        items.push({ extraction: ex, photos: await pickPhotos(email) });
        listings++;
        log(
          `  [${i}/${ids.length}] LISTING — ${ex.name ?? ex.address ?? '(no name)'} ` +
            `[${ex.asset_type ?? 'Office'}${ex.size_sf ? `, ${ex.size_sf} SF` : ''}]`,
        );
      } catch (err) {
        extractErrors++;
        noteError((err as Error).message);
        log(`  [${i}/${ids.length}] extract error — ${(err as Error).message}`);
      }
    }

    // Flush this chunk. Broker listings first, then any digest listings (tagged
    // source='digest'), which dedup against the broker rows just inserted via the
    // shared index. upsertProperties also enriches existing dups in place.
    if (items.length) {
      const up = await upsertProperties(items, { commit, existing });
      inserted += up.inserted;
      dupSkipped += up.dupSkipped;
      skippedNoAddress += up.skippedNoAddress;
      photosAdded += up.photosAdded;
      enriched += up.enriched;
      fieldsEnriched += up.fieldsEnriched;
      wouldInsert.push(...up.records);
    }
    if (digestItems.length) {
      digestListingsFound += digestItems.length;
      const dup = await upsertProperties(digestItems, { commit, source: 'digest', existing });
      digestInserted += dup.inserted;
      digestDupSkipped += dup.dupSkipped;
      enriched += dup.enriched;
      fieldsEnriched += dup.fieldsEnriched;
      digestWouldInsert.push(...dup.records);
    }
  }

  if (timedOut) log(`Time budget reached after ${i}/${ids.length} message(s) — the older tail is left for the next run.`);

  return {
    scanned: ids.length,
    processed: i,
    timedOut,
    listings,
    nonListings,
    extractErrors,
    errorSample,
    inserted,
    dupSkipped,
    skippedNoAddress,
    photosAdded,
    addressesRecovered,
    enriched,
    fieldsEnriched,
    model: MODEL,
    wouldInsert,
    digestListingsFound,
    digestInserted,
    digestDupSkipped,
    digestWouldInsert,
  };
}
