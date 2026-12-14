/**
 * @module ad-grid-cache
 * Keeps the most recent ad each character posted in a channel, so the ad
 * posters grid can show ads that are no longer in the visible message list
 * (for example after reconnecting or scrolling back). Postings older than
 * {@link AdGridRecord.MAX_AGE_MS} are dropped, and the cache is persisted to
 * disk so it survives restarts.
 *
 * NOTE: the on-disk file is shared by every character on this install (see
 * `getAdGridFile`), so poster names and ad text posted by one character are
 * visible in another character's grid. This is intentional carry-over; wipe
 * the file to clear it completely.
 */

import { emptyMap } from '../fchat/common';
import { Cache } from './cache';
import { CharacterMatchSummary } from './profile-cache';
import { Scoring } from './matcher-types';

export interface GridAdPosting {
  channelId: string;
  name: string;
  message: string;
  time: Date;
  /**
   * When this character was first seen posting in the channel. Used only for
   * sort position; expiry always tracks the newest posting.
   */
  seen?: Date;
}

export interface GridPoster {
  name: string;
  text: string;
  /** The newest posting time: drives expiry and the displayed timestamp. */
  time: Date;
  /** First sighting in the grid: keeps sort position stable across re-posts. */
  seen: Date;
  /**
   * The matcher verdict for this poster, kept here so the grid can render
   * scores and filter state without pulling the full profile back into the
   * in-memory {@link ProfileCache}. Always an independent copy: mutating it
   * must never touch the profile cache's live record. Absent until the
   * profile resolves.
   */
  profile?: CharacterMatchSummary;
}

/**
 * A poster in the on-disk format, with the posting times serialized as ISO
 * strings so they survive JSON round-tripping. `seen` is absent in files
 * written before sort-position tracking existed.
 */
export interface RawGridPoster {
  name: string;
  text: string;
  time: string;
  seen?: string;
}

export class AdGridRecord {
  /**
   * @constant
   * How long a posting stays in the grid before it is cleaned up.
   */
  static readonly MAX_AGE_MS = 12 * 60 * 60 * 1000;

  private readonly posters = new Map<string, GridPoster>();

  /**
   * Records an ad, keeping only the newest posting per character. The newest
   * time drives expiry and display, while the first-sighting `seen` time keeps
   * the poster's sort position stable across re-posts.
   * @param ad The ad that was just posted in this channel.
   * @internal
   */
  add(ad: GridAdPosting): void {
    const key = Cache.nameKey(ad.name);
    const previous = this.posters.get(key);

    if (previous && previous.time >= ad.time) return;

    this.posters.set(key, {
      name: ad.name,
      text: ad.message,
      time: ad.time,
      seen: ad.seen ?? previous?.seen ?? previous?.time ?? ad.time,
      profile: previous?.profile
    });
  }

  /**
   * Attaches a copy of a matcher verdict to this channel's poster. Filtered
   * posters are kept (hidden at render time) so a later filter relaxation can
   * bring the tile back without waiting for a fresh ad.
   * @param name Character the verdict belongs to.
   * @param match Score and filter state from the profile cache.
   * @internal
   */
  setProfile(name: string, match: CharacterMatchSummary): void {
    const key = Cache.nameKey(name);

    const poster = this.posters.get(key);
    if (poster) poster.profile = { ...match };
  }

  /**
   * Re-applies only the filter half of a poster's verdict, keeping its score.
   * The poster is kept either way: hidden posters stay as tombstones so a
   * relaxation restores the tile, and an undecided poster gets a verdict copy
   * even when its score is still unknown.
   * @param name Character the verdict belongs to.
   * @param filtered Whether the smart filters hide them under the new settings.
   * @internal
   */
  setFiltered(name: string, filtered: boolean): void {
    const key = Cache.nameKey(name);
    const poster = this.posters.get(key);

    if (!poster) return;

    poster.profile = poster.profile
      ? { ...poster.profile, isFiltered: filtered }
      : { matchScore: Scoring.NEUTRAL, searchScore: 0, isFiltered: filtered };
  }

  /**
   * Returns the posters whose newest posting is still within
   * {@link AdGridRecord.MAX_AGE_MS}, dropping the ones that have aged out as
   * we read them. Sorted by first sighting so re-posting never moves a tile.
   * @internal
   */
  getFresh(): GridPoster[] {
    const cutoff = Date.now() - AdGridRecord.MAX_AGE_MS;

    for (const [key, poster] of [...this.posters]) {
      if (poster.time.getTime() < cutoff) this.posters.delete(key);
    }

    return [...this.posters.values()].sort(
      (a, b) => a.seen.getTime() - b.seen.getTime()
    );
  }

  /**
   * Serializes the still-fresh postings for disk storage, with dates as ISO
   * strings.
   * @internal
   */
  serialize(): RawGridPoster[] {
    return this.getFresh().map(p => ({
      name: p.name,
      text: p.text,
      time: p.time.toISOString(),
      seen: p.seen.toISOString()
    }));
  }

  /**
   * Clears every posting in this channel.
   * @internal
   */
  clear(): void {
    this.posters.clear();
  }
}

export class AdGridCache extends Cache<AdGridRecord> {
  /**
   * Records an ad under its channel, keeping the newest posting per character.
   * @param ad The posting to record.
   */
  register(ad: GridAdPosting): void {
    const k = Cache.nameKey(ad.channelId);

    if (!(k in this.cache)) this.cache[k] = new AdGridRecord();

    this.cache[k].add(ad);
  }

  /**
   * Returns the fresh posters stored for a channel, oldest first. Visibility is
   * decided by the caller from the live settings.
   * @param channelId Channel to read.
   */
  getPosters(channelId: string): GridPoster[] {
    const record = this.cache[Cache.nameKey(channelId)];

    return record ? record.getFresh() : [];
  }

  /**
   * Calls {@link cb} once per distinct poster name across every channel, so a
   * character posted in several channels is only visited once.
   * @param cb Called with each poster.
   */
  forEachPoster(cb: (poster: GridPoster) => void): void {
    const seen = new Set<string>();

    for (const channelId in this.cache) {
      for (const poster of this.cache[channelId].getFresh()) {
        const key = Cache.nameKey(poster.name);

        if (seen.has(key)) continue;

        seen.add(key);
        cb(poster);
      }
    }
  }

  /**
   * Distributes a copy of a matcher verdict to every channel's poster for a
   * character. Filtered posters are kept but flagged, so the renderer can hide
   * them and a filter relaxation can restore them. This is the secondary store
   * the ad grid renders from, so the grid does not need the full profile to
   * stay resident in the {@link ProfileCache}.
   * @param name Character the verdict belongs to.
   * @param match Score and filter state from the profile cache.
   */
  updateProfile(name: string, match: CharacterMatchSummary): void {
    for (const key in this.cache) this.cache[key].setProfile(name, match);
  }

  /**
   * Re-applies the filter half of a character's verdict in every channel,
   * flagging them hidden where the smart filters hide them and keeping their
   * score and tile everywhere else — a hidden poster stays a tombstone so a
   * relaxation brings the tile back. This is how a filter change reaches
   * posters whose profile has already left the in-memory profile cache.
   * @param name Character the verdict belongs to.
   * @param filtered Whether the new settings hide them.
   */
  setFiltered(name: string, filtered: boolean): void {
    for (const channelId in this.cache)
      this.cache[channelId].setFiltered(name, filtered);
  }

  /**
   * Forgets every posting of a channel.
   * @param channelId Channel to forget.
   */
  deregister(channelId: string): void {
    delete this.cache[Cache.nameKey(channelId)];
  }

  reset(): void {
    this.cache = emptyMap();
  }

  /**
   * Serializes every channel's fresh postings for disk storage, tagging each
   * posting with its channel id so {@link AdGridCache.load} can re-key them.
   */
  serialize(): Record<string, RawGridPoster[]> {
    const out = emptyMap<RawGridPoster[]>();

    for (const key in this.cache) {
      const postings = this.cache[key].serialize();
      if (postings.length > 0) out[key] = postings;
    }

    return out;
  }

  /**
   * Rebuilds the cache from persisted data, ignoring malformed records and
   * postings that have already aged out.
   * @param {any} raw The parsed contents of the ad grid file, or null.
   */
  load(raw: any): void {
    if (typeof raw !== 'object' || raw === null) return;

    const cutoff = Date.now() - AdGridRecord.MAX_AGE_MS;

    for (const [channelId, postings] of Object.entries<any>(raw)) {
      if (!Array.isArray(postings)) continue;

      for (const posting of postings) {
        if (
          typeof posting?.name !== 'string' ||
          typeof posting?.text !== 'string'
        )
          continue;

        const time = new Date(posting.time);
        if (isNaN(time.getTime()) || time.getTime() < cutoff) continue;

        // ^ Files written before `seen` existed sort by their posting time
        const seenRaw =
          typeof posting.seen === 'string' ? new Date(posting.seen) : null;
        const seen =
          seenRaw !== null && !isNaN(seenRaw.getTime()) ? seenRaw : time;

        this.register({
          channelId,
          name: posting.name,
          message: posting.text,
          time,
          seen
        });
      }
    }
  }
}
