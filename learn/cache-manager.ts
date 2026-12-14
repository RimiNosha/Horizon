import * as _ from 'lodash';
import core from '../chat/core';
import {
  ChannelAdEvent,
  ChannelMessageEvent,
  CharacterDataEvent,
  EventBus,
  SelectConversationEvent
} from '../chat/preview/event-bus';
import { Channel, Conversation } from '../chat/interfaces';
import { requiresProfileMatching } from '../chat/common';
import { methods } from '../site/character_page/data_store';
import { Character as ComplexCharacter } from '../site/character_page/interfaces';
import { AdCache } from './ad-cache';
import { AdGridCache, GridAdPosting } from './ad-grid-cache';
import { ChannelConversationCache } from './channel-conversation-cache';
import { CharacterProfiler } from './character-profiler';
import { isFilteredByChatGender } from './filter/smart-filter';
import {
  CharacterCacheRecord,
  CharacterMatchSummary,
  ProfileCache
} from './profile-cache';
import { RequestPriority } from './store/worker/types';
import {
  ConversationDraftCache,
  ConversationDraftRecord
} from './conversation-draft-cache';
import ChannelConversation = Conversation.ChannelConversation;
import Message = Conversation.Message;
import { Character } from '../fchat/interfaces';
import { emptyMap } from '../fchat/common';
import Bluebird from 'bluebird';
import ChatMessage = Conversation.ChatMessage;
import { GeneralSettings } from '../electron/common';
import { getAdGrid, saveAdGrid } from '../electron/filesystem';
import { Gender } from './matcher-types';
import { WorkerStore } from './store/worker';
import { PermanentIndexedStore } from './store/types';
import * as path from 'path';
// import * as electron from 'electron';

import log from 'electron-log';
import { testSmartFilterForPrivateMessage } from '../chat/conversations'; //tslint:disable-line:match-default-export-name

export interface ProfileCacheQueueEntry {
  name: string;
  key: string;
  added: Date;
  gender?: Gender;
  score: number;
  channelId?: string;
  retryCount: number;
}

export class CacheManager {
  // @ts-ignore
  private _isVue = true;

  private readonly startTime = new Date();

  static readonly PROFILE_QUERY_DELAY = 400; //1 * 1000;

  adCache: AdCache = new AdCache();
  profileCache: ProfileCache = new ProfileCache();
  channelConversationCache: ChannelConversationCache =
    new ChannelConversationCache();

  /**
   * Per-channel record of the newest ad each character posted, used to fill the
   * ad posters grid with ads that are no longer in the visible message list.
   * Keyed by channel id; postings older than six hours are cleaned up.
   */
  adGridCache: AdGridCache = new AdGridCache();

  conversationDraftCache: ConversationDraftCache = new ConversationDraftCache();

  protected queue: ProfileCacheQueueEntry[] = [];

  protected profileTimer: ReturnType<typeof setTimeout> | null = null;
  protected characterProfiler: CharacterProfiler | undefined;

  protected profileStore?: PermanentIndexedStore;

  protected lastPost: Date = new Date();

  /**
   * @constant
   * Minimum wait between disk writes of the ad-poster grid.
   */
  static readonly AD_GRID_SAVE_DELAY = 3000;

  private adGridSaveTimer: ReturnType<typeof setTimeout> | null = null;

  /** Whether the persisted grid has been loaded this session (cold saves must not wipe it). */
  private adGridLoaded = false;

  /** Bumped per refreshAdGridFilters sweep; older sweeps drop their results. */
  private gridFilterGen = 0;

  protected lastFetch = Date.now();

  protected fetchLog: Record<string, number> = emptyMap();
  protected ongoingLog: Record<string, true> = emptyMap();

  protected isActiveTab = true;

  private hasStarted = false;

  get hasCacheStarted(): boolean {
    return this.hasStarted;
  }

  setTabActive(isActive: boolean): void {
    this.isActiveTab = isActive;

    if (this.isActiveTab) {
      void this.onSelectConversation({
        conversation: core.conversations.selectedConversation
      });
    } else {
      void this.onSelectConversation({ conversation: null! });
    }
  }

  markLastPostTime(): void {
    this.lastPost = new Date();
  }

  /**
   * Records an ad for the posters grid, keeping only the newest posting per
   * character. Messages that are not ads are left untouched. All ads are
   * stored — posters hidden by the smart filters stay as tombstones so a
   * filter relaxation can restore the tile — and visibility is decided at
   * render time from the attached verdict.
   * @param channelId Channel the ad was posted in.
   * @param message The ad message.
   */
  recordAdForGrid(channelId: string, message: Conversation.Message): void {
    if (message.type !== Message.Type.Ad || !message.sender) return;

    const posting: GridAdPosting = {
      channelId,
      name: message.sender.name,
      message: message.text,
      time: message.time
    };

    this.adGridCache.register(posting);
    this.queueAdGridSave();
  }

  /**
   * Records ads from a backlog of messages for the posters grid.
   * @param channelId Channel the messages were posted in.
   * @param messages Backlog messages in chronological order.
   */
  recordAdsForGrid(
    channelId: string,
    messages: ReadonlyArray<Conversation.Message>
  ): void {
    for (const message of messages) this.recordAdForGrid(channelId, message);
  }

  /**
   * Forgets the recorded posters of a channel.
   * @param channelId Channel to forget.
   */
  forgetAdGrid(channelId: string): void {
    this.adGridCache.deregister(channelId);
  }

  /**
   * Forgets every recorded poster. Called when the connection drops, since the
   * channel conversations are torn down and their grids get refilled from the
   * backlog on the next connect.
   */
  resetAdGrid(): void {
    this.adGridCache.reset();
    void this.saveAdGrid();
  }

  /**
   * Loads the persisted ad-poster grid from disk into the cache, then refreshes
   * the stored verdicts against the current smart filters in the background.
   * Safe to call before a connection is established — the refresh skips until
   * the own character is known. The grid file is shared across characters and
   * settings, so a persisted poster may no longer be allowed.
   * @internal
   */
  loadAdGrid(): void {
    this.adGridCache.load(getAdGrid());
    this.adGridLoaded = true;

    // ^ Background sweep; the grid is opened later, so it can settle lazily
    void this.refreshAdGridFilters();
  }

  /**
   * Writes the ad-poster grid to the shared file. Coalesced so a burst of ads
   * does not hammer the disk.
   * @internal
   */
  queueAdGridSave(): void {
    if (this.adGridSaveTimer !== null) return;

    this.adGridSaveTimer = setTimeout(() => {
      this.adGridSaveTimer = null;
      void this.saveAdGrid();
    }, CacheManager.AD_GRID_SAVE_DELAY);
  }

  /**
   * Flushes the ad-poster grid to disk immediately.
   * @internal
   */
  async saveAdGrid(): Promise<void> {
    if (this.adGridSaveTimer !== null) {
      clearTimeout(this.adGridSaveTimer);
      this.adGridSaveTimer = null;
    }

    const serialized = this.adGridCache.serialize();

    // ^ While the persisted grid is not loaded yet an empty cache means "we
    // know nothing", not "we cleared everything": a cold stop() must not wipe
    // the file. Once loaded, an empty grid is a real clearing and is written.
    if (Object.keys(serialized).length === 0 && !this.adGridLoaded) return;

    saveAdGrid(serialized);
  }

  getLastPost(): Date {
    return this.lastPost;
  }

  /**
   * Add a user to the queue for fetching profiles from the server.
   *
   * Use addProfile instead. This should be private.
   * @param name Character name
   * @param skipCacheCheck The cache can be skipped to hard-reload character data
   * @param channelId Provide a channel id to allow dropping this character from the queue if we un-focus the channel. (Useful to mitigate background noise from characters your no longer care about)
   * @param priority `'low'` defers the disk cache check until the store worker's
   * main queue is empty; use it when many names are checked at once
   *
   * Comment imported from Frolic; may be inaccurate if significant changes occured.
   */
  async queueForFetching(
    name: string,
    skipCacheCheck: boolean = false,
    channelId?: string,
    priority: RequestPriority = 'normal'
  ): Promise<void> {
    if (!requiresProfileMatching(core.state.settings)) {
      return;
    }

    log.debug('profile.cache.queue', {
      name,
      skipCacheCheck,
      channelId,
      from: core.characters.ownCharacter.name
    });

    if (!skipCacheCheck) {
      const c = await this.profileCache.get(name, false, undefined, priority);

      if (c) {
        this.updateAdScoringForProfile(c.character, c.match);
        return;
      }
    }

    const key = ProfileCache.nameKey(name);

    const existing = _.find(
      this.queue,
      (q: ProfileCacheQueueEntry) => q.key === key
    );

    // retag to the newest channel so a channel switch doesn't drop someone the
    // new channel just asked for. untagged entries stay untagged
    if (existing) {
      if (existing.channelId) existing.channelId = channelId;
      return;
    }

    const entry: ProfileCacheQueueEntry = {
      name,
      key,
      channelId,
      added: new Date(),
      score: 0,
      retryCount: 0
    };

    this.queue.push(entry);

    // console.log('Added to queue', entry.name, entry.added.toISOString());
    // console.log('AddProfileForFetching', name, this.queue.length);
  }

  /**
   * The solution if `getSync` and `get` fail. An async function that just wraps the character API call and invokes the cacher + matcher on the profile. Theoretically, this should be a total replacement for directly using the character_page API.
   * @param name Character name
   * @param skipCacheCheck The cache can be skipped to hard-reload character data
   * @param channelId Provide a channel id to allow dropping this character from the queue if we un-focus the channel. (Useful to mitigate background noise from characters your no longer care about)
   *
   * Comment imported from Frolic; may be inaccurate if significant changes occured.
   */
  async fetchProfile(name: string): Promise<ComplexCharacter | null> {
    try {
      await methods.fieldsGet();

      const c = await methods.characterData(name, -1, true);
      const r = await this.profileCache.register(c);

      // ^ The cache queue's only path that hits the website for a profile
      // (own-profile load, previews and profile analysis fetch separately);
      // log it so cache growth and queue churn can be traced from the logs alone
      log.info('profile.cache.fetch', {
        name: c.character.name
      });

      this.updateAdScoringForProfile(c, r.match);

      return c;
    } catch (err) {
      console.error('Failed to fetch profile for cache', name, err);

      return null;
    }
  }

  /**
   * Spread a profile's matcher verdict everywhere it is shown: the event bus,
   * the scored ad messages in every conversation, and the ad-poster grid.
   *
   * The grid copy is the secondary store the posters render from, so the grid
   * never needs the full profile to stay resident in the profile cache.
   * @param c The matched profile
   * @param match Its score and filter state
   */
  updateAdScoringForProfile(
    c: ComplexCharacter,
    match: CharacterMatchSummary
  ): void {
    EventBus.$emit('character-score', {
      character: c,
      score: match.matchScore,
      isFiltered: match.isFiltered
    });

    this.populateAllConversationsWithScore(
      c.character.name,
      match.matchScore,
      match.isFiltered
    );
    this.adGridCache.updateProfile(c.character.name, match);

    void this.respondToPendingRejections(c);
  }

  // Manage rejections in case we didn't have a score at the time we received the message
  async respondToPendingRejections(c: ComplexCharacter): Promise<void> {
    const char = core.characters.get(c.character.name);

    if (char && char.status !== 'offline') {
      const conv = core.conversations.getPrivate(char, true);

      if (
        conv &&
        conv.messages.length > 0 &&
        Date.now() - _.last(conv.messages)!.time.getTime() < 5 * 60 * 1000
      ) {
        const sessionMessages = _.filter(
          conv.messages,
          m => m.time.getTime() >= this.startTime.getTime()
        );

        const allMessagesFromThem = _.every(
          sessionMessages,
          m => 'sender' in m && m.sender.name === conv.character.name
        );

        if (sessionMessages.length > 0 && allMessagesFromThem) {
          await testSmartFilterForPrivateMessage(char);
        }
      }
    }
  }

  /**
   * Fetch a character profile from the server and add it to the cache.
   * If provided a character object, then it runs the secondary processes of
   * turning that character into a fully fleshed-out character.
   *
   * But under what scenarios do we actually need to process without fetching?
   * @param character Character name to fetch, or a character object to finish
   * @param priority `'low'` defers the disk cache check; pass it from bulk render
   * paths (ad grid tiles, member rows) so they can't flood the store worker
   * Comment imported from Frolic; may be inaccurate if significant changes occured.

   * trimmed significantly with the userlist viertualization changes. fromDiskOnly
   * caused every profile to reregister no matter what, introducing extra work.
   * applyOverridesFromStore does the same job without reregistering.
   */
  async addProfile(
    character: string | ComplexCharacter,
    channelId?: string,
    priority: RequestPriority = 'normal'
  ): Promise<void> {
    if (typeof character === 'string') {
      // console.log('Learn discover', character);

      await this.queueForFetching(character, false, channelId, priority);
      return;
    }

    await this.profileCache.register(character);
  }

  /*
   * Preference in order (plan):
   *   + has messaged me
   *   + bookmarked / friend
   *
   *   + genders I like
   *   + looking
   *   + online
   *
   *   - busy
   *   - DND
   *   - away
   */
  consumeNextInQueue(): ProfileCacheQueueEntry | null {
    if (this.queue.length === 0) {
      return null;
    }

    // re-score
    _.each(
      this.queue,
      (e: ProfileCacheQueueEntry) => (e.score = this.calculateScore(e))
    );

    this.queue = _.sortBy(this.queue, 'score');

    // console.log('QUEUE', _.map(this.queue, (q) => `${q.name}: ${q.score}`));

    const entry = this.queue.pop() as ProfileCacheQueueEntry;

    if (entry) {
      // just in case - remove duplicates
      this.queue = _.filter(this.queue, q => q.name !== entry.name);
    }

    // console.log('PopFromQueue', entry.name, this.queue.length);

    return entry;
  }

  calculateScore(e: ProfileCacheQueueEntry): number {
    // adds FIFO ranking so that older calculation attempts are prioritized
    const ageBonus = (Date.now() - e.added.getTime()) / 10000;

    // if ad colorization is off, just check for filtering by FIFO
    if (!core.state.settings.risingAdScore || !this.characterProfiler) {
      return ageBonus;
    }

    return (
      this.characterProfiler.calculateInterestScoreForQueueEntry(e) + ageBonus
    );
  }

  async start(settings: GeneralSettings, skipFlush: boolean): Promise<void> {
    await this.stop();

    this.profileStore = await WorkerStore.open(
      path.join(/*electron.remote.app.getAppPath(),*/ 'storeWorkerEndpoint.js')
    ); // await IndexedStore.open();

    this.profileCache.setStore(this.profileStore);

    if (!skipFlush) {
      await this.profileStore.flushProfiles(settings.risingCacheExpiryDays);
    }

    this.loadAdGrid();

    this.hasStarted = true;

    this.profileCache.setMaxCacheSize(settings.horizonCacheMemoryCount);

    EventBus.$on('character-data', async (data: CharacterDataEvent) => {
      // this promise is intentionally NOT chained
      // tslint:disable-next-line: no-floating-promises
      this.onCharacterData(data);
    });

    EventBus.$on('channel-message', async (data: ChannelMessageEvent) => {
      // this promise is intentionally NOT chained
      // tslint:disable-next-line: no-floating-promises
      this.onChannelMessage(data);
    });

    EventBus.$on('channel-ad', async (data: ChannelAdEvent) => {
      // this promise is intentionally NOT chained
      // tslint:disable-next-line: no-floating-promises
      this.onChannelAd(data);
    });

    EventBus.$on(
      'select-conversation',
      async (data: SelectConversationEvent) => {
        // this promise is intentionally NOT chained
        // tslint:disable-next-line: no-floating-promises
        this.onSelectConversation(data);
      }
    );

    EventBus.$on(
      'conversation-load-more',
      async (data: SelectConversationEvent) => {
        // this promise is intentionally NOT chained
        // tslint:disable-next-line: no-floating-promises
        this.onLoadMoreConversation(data);
      }
    );

    // EventBus.$on(
    //     'private-message',
    //     (data: any) => {}
    // );

    const scheduleNextFetch = () => {
      this.profileTimer = setTimeout(async () => {
        // const d = Date.now();
        const next = this.consumeNextInQueue();

        if (next) {
          // console.log('Next in queue', next.name, (Date.now() - d) / 1000.0);

          try {
            let skipFetch = false;

            if (
              next.name in this.ongoingLog ||
              (next.name in this.fetchLog &&
                Date.now() - this.fetchLog[next.name] < 120000)
            ) {
              skipFetch = true;
            }

            // tslint:disable-next-line: binary-expression-operand-order
            if (false && next) {
              console.log(
                `Fetch '${next!.name}' for channel '${next!.channelId}', gap: ${Date.now() - this.lastFetch}ms`
              );
              this.lastFetch = Date.now();
            }

            if (!skipFetch) {
              this.ongoingLog[next.name] = true;

              await this.fetchProfile(next.name);

              this.fetchLog[next.name] = Date.now();
            }

            // just in case - remove duplicates
            this.queue = _.filter(this.queue, q => q.name !== next.name);
            delete this.ongoingLog[next.name];
          } catch (err) {
            console.error('Profile queue error', err);

            delete this.ongoingLog[next.name];

            next.retryCount += 1;

            if (next.retryCount < 10) {
              this.queue.push(next); // return to queue
            }
          }

          // console.log('Completed', next.name, (Date.now() - d) / 1000.0);
        }

        scheduleNextFetch();
      }, CacheManager.PROFILE_QUERY_DELAY);
    };

    scheduleNextFetch();
  }

  async onCharacterData(data: CharacterDataEvent): Promise<void> {
    await this.addProfile(data.character);
  }

  async onChannelMessage(data: ChannelMessageEvent): Promise<void> {
    const message = data.message;
    const channel = data.channel;

    this.channelConversationCache.register({
      name: message.sender.name,
      channelName: channel.name,
      datePosted: message.time,
      message: message.text
    });

    // await this.addProfile(message.sender.name);
  }

  async onChannelAd(data: ChannelAdEvent): Promise<void> {
    const message = data.message;
    const channel = data.channel;

    this.adCache.register({
      name: message.sender.name,
      channelName: channel.name,
      datePosted: message.time,
      message: message.text
    });

    if (
      !data.profile &&
      core.conversations.selectedConversation === data.channel &&
      this.isActiveTab
    ) {
      await this.queueForFetching(
        message.sender.name,
        true,
        data.channel.channel.id
      );
    }

    // this.addProfile(message.sender.name);
  }

  async onLoadMoreConversation(data: SelectConversationEvent): Promise<void> {
    await this.onSelectConversation(data);
  }

  async onSelectConversation(data: SelectConversationEvent): Promise<void> {
    const conversation = data.conversation;

    const channel = _.get(conversation, 'channel') as
      | Channel.Channel
      | undefined;
    const channelId = _.get(channel, 'id', '<missing>');

    // Remove unfinished fetches related to other channels
    this.queue = _.reject(
      this.queue,
      q => !!q.channelId && q.channelId !== channelId
    );

    if (channel) {
      const checkedNames: Record<string, boolean> = emptyMap();

      // Add fetchers for unknown profiles in ads
      await Bluebird.each(
        _.filter(conversation!.messages, m => {
          if (m.type !== Message.Type.Ad) {
            return false;
          }

          const chatMessage = m as unknown as ChatMessage;

          if (chatMessage.sender.name in checkedNames) {
            return false;
          }

          checkedNames[chatMessage.sender.name] = true;
          return true;
        }),
        async (m: Message) => {
          const chatMessage: ChatMessage = m as unknown as ChatMessage;

          if (
            chatMessage.score ||
            chatMessage.sender.name === core.characters.ownCharacter.name
          ) {
            return;
          }

          const p = await this.resolveProfileScore(
            false,
            chatMessage.sender,
            conversation as ChannelConversation,
            chatMessage,
            true
          );

          if (!p) {
            await this.queueForFetching(
              chatMessage.sender.name,
              true,
              channel.id
            );
          }
        }
      );
    }
  }

  /**
   * Register the given draft in the draft cache.
   * @function
   * @param {string} key
   * The unique key of the conversation the draft belongs to, e.g. `#adh-...` for a channel or a lowercased character name for a PM.
   * @param {string} message
   * The draft text as it currently exists in the input textbox.
   * @internal
   */
  public registerConversationDraft(key: string, message: string): void {
    this.conversationDraftCache.register({
      key,
      message
    });
  }

  /**
   * Removes any existing draft from the cache for a given conversation.
   * @function
   * @param {string} key
   * The unique key of the conversation the draft belongs to, e.g. `#adh-...` for a channel or a lowercased character name for a PM.
   * @internal
   */
  public deregisterConversationDraft(key: string): void {
    this.conversationDraftCache.deregister(key);
  }

  /**
   * Retrieves the draft message for a given conversation.
   * @function
   * @param {string} key
   * The unique key of the conversation the draft belongs to, e.g. `#adh-...` for a channel or a lowercased character name for a PM.
   * @returns {string}
   * The text of the saved draft in the requested conversation.
   * @internal
   */
  public getConversationDraft(key: string): string {
    const draft: ConversationDraftRecord | null =
      this.conversationDraftCache.get(key);
    return draft?.message || '';
  }

  /**
   * Migrate any pre-key draft stored under a conversation's display name to the conversation's unique key.
   * @function
   * @param {string} name
   * The display name of the conversation, which pre-key drafts were stored under.
   * @param {string} key
   * The unique key of the conversation the draft belongs to, e.g. `#adh-...` for a channel or a lowercased character name for a PM.
   * @internal
   */
  public migrateConversationDraft(name: string, key: string): void {
    this.conversationDraftCache.migrateLegacyDraft(name, key);
  }

  /**
   * Match a character, score their message (if provided), and return their scored Character.
   * @param skipStore Don't store profile in cache; just retrieve scoring info
   * @param char Character who posted the message
   * @param conv Conversation message is posted in
   * @param msg Message to be scored
   * @param populateAll (Default: true) Spread score to all conversations?
   * @param priority `'low'` defers the disk read until the store worker's main
   * queue is empty; use it for sweeps that touch many characters
   * @returns CharacterCache if relevant
   *
   * Comment imported from Frolic; may be inaccurate if significant changes occured.
   */
  async resolveProfileScore(
    skipStore: boolean,
    char: Character.Character,
    conv: ChannelConversation,
    msg?: Message,
    populateAll: boolean = true,
    priority: RequestPriority = 'normal'
  ): Promise<CharacterCacheRecord | undefined> {
    if (!core.characters.ownProfile) {
      return undefined;
    }

    // this is done here so that the message will be rendered correctly when cache is hit
    let p: CharacterCacheRecord | undefined;

    p =
      (await core.cache.profileCache.get(
        char.name,
        skipStore,
        conv.channel.name,
        priority
      )) || undefined;

    if (p && msg) {
      // if (p.matchScore === 0) {
      //     console.log(`Fetched score 0 for character ${char.name}`);
      //
      //     p.matchScore = ProfileCache.score(p.character);
      //
      //     await core.cache.profileCache.register(p.character, false);
      //
      //     console.log(`Re-scored character ${char.name} to ${p.matchScore}`);
      // }

      msg.score = p.match.matchScore;
      msg.filterMatch = p.match.isFiltered;

      if (populateAll) {
        this.populateAllConversationsWithScore(
          char.name,
          p.match.matchScore,
          p.match.isFiltered
        );
      }

      // ^ Copy the verdict into the grid's own store so the posters stay scored
      // after this profile is evicted from the in-memory profile cache
      this.adGridCache.updateProfile(char.name, p.match);
    }

    return p;
  }

  // tslint:disable-next-line: prefer-function-over-method
  public populateAllConversationsWithScore(
    characterName: string,
    score: number,
    isFiltered: boolean
  ): void {
    _.each(
      core.conversations.channelConversations,
      (ch: ChannelConversation) => {
        _.each(ch.messages, (m: Conversation.Message) => {
          if (
            m.type === Message.Type.Ad &&
            m.sender &&
            m.sender.name === characterName &&
            m.sender.name !== core.characters.ownCharacter.name
          ) {
            // console.log('Update score', score, ch.name, m.sender.name, m.text, m.id);

            m.score = score;
            m.filterMatch = isFiltered;
          }
        });
      }
    );
  }

  /**
   * Re-applies the smart filters to the ad-poster grid after a filter change.
   *
   * The grid keeps its own copy of each poster's filter verdict, so a poster
   * whose profile has already left the in-memory cache would otherwise keep the
   * verdict from the settings that were active when it was scored. Posters still
   * in the cache take the freshly recomputed verdict; the rest are judged by the
   * chat-gender filters, then by the disk store, and a poster whose verdict
   * could not be judged is requeued so its score arrives through
   * {@link updateAdScoringForProfile | `updateAdScoringForProfile`}. Hidden
   * posters are kept as tombstones, so a relaxation that un-hides them restores
   * the tile instead of waiting for a fresh ad.
   */
  async refreshAdGridFilters(): Promise<void> {
    // ^ Runs from loadAdGrid before a connection exists; the own-name check
    // below needs it, so skip until login (start() runs it again post-connect)
    if (!core.characters.ownCharacter) return;

    const filters = core.state.settings.risingFilter;
    const ownName = core.characters.ownCharacter.name;

    // ^ Only the newest sweep wins: results computed under older settings must
    // not overwrite fresher verdicts when filter changes arrive in quick
    // succession or a fetch completes mid-sweep
    const generation = ++this.gridFilterGen;

    const unresolved: string[] = [];

    this.adGridCache.forEachPoster(poster => {
      if (poster.name === ownName) return;

      const cached = this.profileCache.getSync(poster.name);

      // ^ rebuildFilters has already recomputed these verdicts in place
      if (cached) {
        this.adGridCache.updateProfile(poster.name, cached.match);
        return;
      }

      // ^ isFiltered is an OR, so a gender match is decisive and needs no read
      const character = core.characters.get(poster.name);

      if (character && isFilteredByChatGender(character, filters)) {
        this.adGridCache.setFiltered(poster.name, true);
        return;
      }

      unresolved.push(poster.name);
    });

    // ^ Slow path: the disk store decides the rest. Issued together at low
    // priority so a full grid cannot stall interactive store requests, and each
    // result is dropped if a newer sweep has started in the meantime
    await Promise.all(
      unresolved.map(async name => {
        const filtered = await this.profileCache.isFilteredFromStore(
          name,
          'low'
        );

        if (generation !== this.gridFilterGen) return;

        // ^ Nothing on disk yet: queue the fetch so the profile can be judged,
        // otherwise the poster would stay unscored indefinitely. (A no-op when
        // profile matching is disabled; the verdict then stays unknown and the
        // gender fallback governs visibility.)
        if (filtered === null) {
          void this.queueForFetching(name, false, undefined, 'low');
          return;
        }

        this.adGridCache.setFiltered(name, filtered);

        // ^ Unhidden but unscored: the fetch fills the tile's score back in
        if (!filtered)
          void this.queueForFetching(name, false, undefined, 'low');
      })
    );
  }

  // refreshes the filtered and matching status for any profiles that were no longer in memory
  // should help cases where your filters changed in a way that'd change their match status
  async rematchStaleAdsInConversations(): Promise<void> {
    const ownName = core.characters.ownCharacter.name;
    const seen = new Set<string>();

    for (const conv of core.conversations.channelConversations) {
      for (const m of conv.messages) {
        if (m.type !== Message.Type.Ad || !m.sender) continue;

        const name = m.sender.name;
        if (name === ownName || seen.has(name)) continue;
        seen.add(name);

        if (this.profileCache.getSync(name)) continue;

        // loads profile from disk store, then recalculates filter status
        // ^ Background sweep over every conversation; keep it out of the worker's
        // main queue so it can't stall interactive requests
        const p = await this.resolveProfileScore(
          false,
          m.sender,
          conv,
          m,
          true,
          'low'
        );
        if (!p)
          await this.queueForFetching(name, false, conv.channel.id, 'low');
      }
    }
  }

  async stop(): Promise<void> {
    if (this.profileTimer) {
      clearTimeout(this.profileTimer);
      this.profileTimer = null;
    }

    if (this.profileStore) {
      await this.profileStore.stop();
    }

    void this.saveAdGrid();

    // ^ Cold stop() must not wipe the persisted grid; only a session that
    // loaded it may write an empty cache
    this.adGridLoaded = false;

    this.hasStarted = false;

    // should do some $off here?
  }

  setProfile(c: ComplexCharacter): void {
    this.characterProfiler = new CharacterProfiler(c, this.adCache);
  }
}
