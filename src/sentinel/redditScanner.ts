import axios from 'axios';
import { ProjectConfig, PROJECTS_CONFIG } from '../config/projects.js';
import { GEMINI_MODEL, getGeminiClient, getGeminiStatus, markGeminiUnavailable } from './geminiClient.js';

export type RedditSourceType = 'reddit-oauth' | 'arctic-shift' | 'gemini-search' | 'x-api' | 'instagram-graph' | 'hacker-news' | 'github-issues';

export interface RawRedditPost {
  id: string;
  title: string;
  selftext: string;
  author: string;
  subreddit: string;
  score: number;
  numComments: number;
  permalink: string;
  createdUtc: number;
  url: string;
  queryMatched?: string;
  targetProjectId?: string;
  source?: RedditSourceType;
  platform?: 'reddit' | 'x' | 'instagram' | 'hn' | 'github';
}

export interface ScanError {
  subreddit: string;
  source: RedditSourceType | 'config';
  status?: number;
  message: string;
}

export interface ScanOptions {
  cursors?: Record<string, number>;
  pausedProjectIds?: string[];
  pinnedProjectIds?: string[];
  mutedSubreddits?: string[];
}

export interface ScanReport {
  posts: RawRedditPost[];
  sourcesUsed: RedditSourceType[];
  errors: ScanError[];
  subredditCounts: Record<string, number>;
  nextCursors?: Record<string, number>;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const IGNORED_AUTHORS = new Set(['[deleted]', '[removed]', 'automoderator']);

export class RedditScanner {
  private lastRequestTime = 0;
  private minIntervalMs = 600;
  private oauthToken: string | null = null;
  private oauthExpiresAt = 0;

  private get hasRedditOAuthConfig(): boolean {
    return Boolean(
      process.env.REDDIT_CLIENT_ID?.trim() &&
      process.env.REDDIT_CLIENT_SECRET?.trim()
    );
  }

  private get redditUserAgent(): string {
    return (
      process.env.REDDIT_USER_AGENT?.trim() ||
      'linux:reddit-growth-agent:v1.1.0 (by /u/reddit_lead_sentinel)'
    );
  }

  getConfiguredSources(): RedditSourceType[] {
    const sources: RedditSourceType[] = [];
    if (this.hasRedditOAuthConfig) sources.push('reddit-oauth');
    sources.push('arctic-shift');
    if (getGeminiClient()) sources.push('gemini-search');
    return sources;
  }

  private async throttle(minMs = this.minIntervalMs) {
    const jitter = Math.floor(Math.random() * 250);
    const targetInterval = minMs + jitter;
    const elapsed = Date.now() - this.lastRequestTime;
    if (elapsed < targetInterval) {
      await sleep(targetInterval - elapsed);
    }
    this.lastRequestTime = Date.now();
  }

  private async getRedditOAuthToken(): Promise<string> {
    if (this.oauthToken && Date.now() < this.oauthExpiresAt - 60_000) {
      return this.oauthToken;
    }

    const clientId = process.env.REDDIT_CLIENT_ID!.trim();
    const clientSecret = process.env.REDDIT_CLIENT_SECRET!.trim();
    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const res = await axios.post(
      'https://www.reddit.com/api/v1/access_token',
      'grant_type=client_credentials',
      {
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': this.redditUserAgent
        },
        timeout: 12000
      }
    );

    const token = res.data?.access_token;
    if (!token) {
      throw new Error('Reddit OAuth response did not include an access_token');
    }

    const expiresIn = Number(res.data?.expires_in || 3600);
    this.oauthToken = token;
    this.oauthExpiresAt = Date.now() + expiresIn * 1000;
    return token;
  }

  /**
   * Primary live source when official Reddit OAuth credentials are configured
   */
  private async scanSubredditOAuth(subreddit: string, limit = 25): Promise<RawRedditPost[]> {
    await this.throttle(900);
    const token = await this.getRedditOAuthToken();
    const res = await axios.get(`https://oauth.reddit.com/r/${encodeURIComponent(subreddit)}/new`, {
      params: { limit, raw_json: 1 },
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': this.redditUserAgent
      },
      timeout: 15000
    });

    const children = res.data?.data?.children;
    if (!Array.isArray(children)) return [];

    const posts: RawRedditPost[] = [];
    for (const child of children) {
      const p = child?.data;
      if (!p || !p.id || !p.title) continue;
      const author = String(p.author || 'unknown');
      if (IGNORED_AUTHORS.has(author.toLowerCase())) continue;
      if (p.removed_by_category) continue;

      const permalinkPath = typeof p.permalink === 'string' ? p.permalink : `/r/${subreddit}/comments/${p.id}`;
      const permalink = permalinkPath.startsWith('http')
        ? permalinkPath
        : `https://www.reddit.com${permalinkPath}`;

      posts.push({
        id: String(p.id),
        title: String(p.title).trim(),
        selftext: this.cleanText(String(p.selftext || '')).slice(0, 2000),
        author,
        subreddit: String(p.subreddit || subreddit),
        score: Number(p.score ?? 1),
        numComments: Number(p.num_comments ?? 0),
        permalink,
        createdUtc: Number(p.created_utc || Math.floor(Date.now() / 1000)),
        url: typeof p.url === 'string' ? p.url : permalink,
        source: 'reddit-oauth'
      });
    }

    return posts;
  }

  /**
   * Keyless live fallback replacing Reddit's permanently retired public .rss feeds (Nov 2026)
   */
  private async scanSubredditArcticShift(
    subreddit: string,
    limit = 25,
    retries = 2
  ): Promise<RawRedditPost[]> {
    await this.throttle(600);
    const url = 'https://arctic-shift.photon-reddit.com/api/posts/search';

    try {
      const res = await axios.get(url, {
        params: {
          subreddit,
          limit,
          sort: 'desc'
        },
        headers: {
          Accept: 'application/json',
          'User-Agent': this.redditUserAgent
        },
        timeout: 15000
      });

      const items = res.data?.data;
      if (!Array.isArray(items)) return [];

      const posts: RawRedditPost[] = [];
      for (const p of items) {
        if (!p || !p.id || !p.title) continue;
        const author = String(p.author || 'unknown');
        if (IGNORED_AUTHORS.has(author.toLowerCase())) continue;
        if (p.removed_by_category) continue;

        const rawSelftext = typeof p.selftext === 'string' ? p.selftext.trim() : '';
        if (rawSelftext === '[removed]' || rawSelftext === '[deleted]') continue;

        const permalinkPath =
          typeof p.permalink === 'string'
            ? p.permalink
            : `/r/${subreddit}/comments/${p.id}`;
        const permalink = permalinkPath.startsWith('http')
          ? permalinkPath
          : `https://www.reddit.com${permalinkPath}`;

        posts.push({
          id: String(p.id),
          title: String(p.title).trim(),
          selftext: this.cleanText(rawSelftext).slice(0, 2000),
          author,
          subreddit: String(p.subreddit || subreddit),
          score: Number(p.score ?? 1),
          numComments: Number(p.num_comments ?? 0),
          permalink,
          createdUtc: Number(p.created_utc || Math.floor(Date.now() / 1000)),
          url: typeof p.url === 'string' ? p.url : permalink,
          source: 'arctic-shift'
        });
      }

      return posts;
    } catch (err: any) {
      const status = err.response?.status;
      if ((status === 429 || status >= 500) && retries > 0) {
        console.warn(`[RedditScanner] Arctic Shift ${status} on r/${subreddit}. Backing off before retry...`);
        await sleep(2500 + Math.floor(Math.random() * 1500));
        return this.scanSubredditArcticShift(subreddit, limit, retries - 1);
      }
      throw err;
    }
  }

  /**
   * Optional Google Search Grounding discovery via Gemini (@google/genai Interactions API)
   */
  private async scanSubredditGeminiSearch(
    subreddit: string,
    project?: ProjectConfig
  ): Promise<RawRedditPost[]> {
    const ai = getGeminiClient();
    if (!ai) return [];

    const queryFocus = project
      ? `focusing on ${project.focusArea} (keywords: ${project.searchQueries.slice(0, 3).join(', ')})`
      : 'recent discussions asking for advice, tools, or help';

    const interaction = await ai.interactions.create({
      model: GEMINI_MODEL,
      input: `Search for recent Reddit threads on site:reddit.com/r/${subreddit}/comments/ ${queryFocus}. Return concise bullet points listing the exact thread titles and a 1-sentence summary of the user's question or pain point for up to 5 real threads found.`,
      tools: [{ type: 'google_search' }],
      store: false
    });

    const summaryText = interaction.output_text || '';
    const sources: Array<{ url: string; title?: string }> = [];

    for (const step of interaction.steps ?? []) {
      if (step.type === 'model_output') {
        for (const block of step.content ?? []) {
          if (block.type === 'text') {
            for (const ann of block.annotations ?? []) {
              if (
                ann.type === 'url_citation' &&
                ann.url &&
                /reddit\.com\/r\/[^/]+\/comments\/[a-z0-9]+/i.test(ann.url)
              ) {
                if (!sources.some(s => s.url === ann.url)) {
                  sources.push({ url: ann.url, title: ann.title });
                }
              }
            }
          }
        }
      }
    }

    const posts: RawRedditPost[] = [];
    for (const src of sources) {
      const idMatch = src.url.match(/\/comments\/([a-z0-9]+)/i);
      const subMatch = src.url.match(/\/r\/([^/]+)\//i);
      if (!idMatch) continue;

      const id = idMatch[1];
      const matchedSub = subMatch?.[1] || subreddit;
      const title = (src.title || `Reddit thread in r/${matchedSub}`)
        .replace(/\s*:\s*r\/\w+\s*$/i, '')
        .replace(/\s*-\s*Reddit\s*$/i, '')
        .trim();

      posts.push({
        id,
        title,
        selftext: summaryText.slice(0, 800),
        author: 'reddit_user',
        subreddit: matchedSub,
        score: 1,
        numComments: 0,
        permalink: src.url,
        createdUtc: Math.floor(Date.now() / 1000),
        url: src.url,
        source: 'gemini-search'
      });
    }

    return posts;
  }

  /**
   * Scans a single subreddit across available live sources with transparent error reporting
   */
  async scanSubredditWithReport(
    subreddit: string,
    project?: ProjectConfig,
    limit = 15
  ): Promise<ScanReport> {
    const errors: ScanError[] = [];
    const sourcesUsed: RedditSourceType[] = [];

    // 1. Official Reddit OAuth (when credentials are provided)
    if (this.hasRedditOAuthConfig) {
      try {
        const posts = await this.scanSubredditOAuth(subreddit, limit);
        if (posts.length > 0) {
          return {
            posts,
            sourcesUsed: ['reddit-oauth'],
            errors,
            subredditCounts: { [subreddit]: posts.length }
          };
        }
        errors.push({
          subreddit,
          source: 'reddit-oauth',
          message: 'Reddit OAuth returned 0 posts.'
        });
      } catch (err: any) {
        const status = err.response?.status;
        const msg = err.response?.data?.message || err.message || 'Reddit OAuth request failed';
        errors.push({ subreddit, source: 'reddit-oauth', status, message: msg });
        console.warn(`[RedditScanner] OAuth failed for r/${subreddit} (${status || 'err'}): ${msg}`);
      }
    }

    // 2. Arctic Shift Archive API (live, keyless, active replacement for retired .rss feeds)
    try {
      const posts = await this.scanSubredditArcticShift(subreddit, limit);
      if (posts.length > 0) {
        sourcesUsed.push('arctic-shift');
        return {
          posts,
          sourcesUsed,
          errors,
          subredditCounts: { [subreddit]: posts.length }
        };
      }
      errors.push({
        subreddit,
        source: 'arctic-shift',
        message: 'Arctic Shift returned 0 posts for this subreddit.'
      });
    } catch (err: any) {
      const status = err.response?.status;
      const msg = err.response?.data?.error || err.message || 'Arctic Shift request failed';
      errors.push({ subreddit, source: 'arctic-shift', status, message: msg });
      console.warn(`[RedditScanner] Arctic Shift failed for r/${subreddit} (${status || 'err'}): ${msg}`);
    }

    // 3. Gemini Google Search Grounding fallback (when GEMINI_API_KEY is configured and healthy)
    if (getGeminiClient()) {
      try {
        const posts = await this.scanSubredditGeminiSearch(subreddit, project);
        if (posts.length > 0) {
          sourcesUsed.push('gemini-search');
          return {
            posts,
            sourcesUsed,
            errors,
            subredditCounts: { [subreddit]: posts.length }
          };
        }
        errors.push({
          subreddit,
          source: 'gemini-search',
          message: 'Gemini Search Grounding returned 0 matching Reddit URLs.'
        });
      } catch (err: any) {
        const status = err.status || err.response?.status;
        const msg = String(err.message || 'Gemini Search Grounding failed').replace(/\s+/g, ' ').slice(0, 140);
        if (status === 400 || status === 401 || status === 403 || /api key/i.test(msg)) {
          markGeminiUnavailable(`Gemini Search ${status || 'error'}: ${msg}`);
        }
        errors.push({ subreddit, source: 'gemini-search', status, message: msg });
        console.log(`[RedditScanner] Gemini Search failed for r/${subreddit} (${status || 'err'}): ${msg}`);
      }
    } else if (getGeminiStatus().configured && getGeminiStatus().lastError) {
      // Skipped while Gemini circuit breaker is paused
    }

    return {
      posts: [],
      sourcesUsed,
      errors,
      subredditCounts: { [subreddit]: 0 }
    };
  }

  private pickRotatedSubreddits(
    project: ProjectConfig,
    count: number,
    cursors: Record<string, number>,
    mutedSet: Set<string>
  ): { subs: string[]; nextCursor: number } {
    const eligible = project.targetSubreddits.filter(s => !mutedSet.has(s.toLowerCase()));
    if (eligible.length === 0) {
      return { subs: [], nextCursor: 0 };
    }
    const start = (cursors[project.id] || 0) % eligible.length;
    const picked: string[] = [];
    const take = Math.min(count, eligible.length);
    for (let i = 0; i < take; i++) {
      picked.push(eligible[(start + i) % eligible.length]);
    }
    const nextCursor = (start + take) % eligible.length;
    return { subs: picked, nextCursor };
  }

  /**
   * Scans targeted channels for a given project configuration with detailed reporting
   */
  async scanForProjectWithReport(
    project: ProjectConfig,
    maxSubs = 3,
    limitPerSub = 15,
    options?: ScanOptions
  ): Promise<ScanReport> {
    const allPosts: Map<string, RawRedditPost> = new Map();
    const sourcesSet = new Set<RedditSourceType>();
    const errors: ScanError[] = [];
    const subredditCounts: Record<string, number> = {};
    const nextCursors: Record<string, number> = { ...(options?.cursors || {}) };
    const mutedSet = new Set((options?.mutedSubreddits || []).map(s => s.toLowerCase()));

    console.log(`\n🔍 [Scanner] Scanning live channels for project: ${project.name}...`);

    const { subs: subsToScan, nextCursor } = this.pickRotatedSubreddits(
      project,
      maxSubs,
      nextCursors,
      mutedSet
    );
    nextCursors[project.id] = nextCursor;

    for (const sub of subsToScan) {
      console.log(`   -> Harvesting r/${sub}...`);
      const report = await this.scanSubredditWithReport(sub, project, limitPerSub);
      subredditCounts[sub] = report.posts.length;
      report.sourcesUsed.forEach(s => sourcesSet.add(s));
      errors.push(...report.errors);

      console.log(
        report.posts.length > 0
          ? `      Found ${report.posts.length} entries in r/${sub} (${report.sourcesUsed.join(', ')})`
          : `      0 entries in r/${sub}`
      );

      for (const p of report.posts) {
        p.targetProjectId = project.id;
        p.platform = p.platform || 'reddit';
        if (!allPosts.has(p.id)) {
          allPosts.set(p.id, p);
        }
      }
    }

    const posts = Array.from(allPosts.values());
    console.log(`✅ [Scanner] Harvested ${posts.length} total posts for ${project.name}.`);
    return {
      posts,
      sourcesUsed: Array.from(sourcesSet),
      errors,
      subredditCounts,
      nextCursors
    };
  }

  async scanAllProjectsWithReport(
    maxSubsPerProject = 1,
    limitPerSub = 6,
    options?: ScanOptions
  ): Promise<ScanReport> {
    const combined: Map<string, RawRedditPost> = new Map();
    const sourcesSet = new Set<RedditSourceType>();
    const errors: ScanError[] = [];
    const subredditCounts: Record<string, number> = {};
    const scannedSubs = new Map<string, RawRedditPost[]>();
    const nextCursors: Record<string, number> = { ...(options?.cursors || {}) };
    const pausedSet = new Set(options?.pausedProjectIds || []);
    const pinnedSet = new Set(options?.pinnedProjectIds || []);
    const mutedSet = new Set((options?.mutedSubreddits || []).map(s => s.toLowerCase()));

    // Prioritize pinned ventures first and skip paused ventures
    const orderedKeys = Object.keys(PROJECTS_CONFIG)
      .filter(key => !pausedSet.has(key))
      .sort((a, b) => Number(pinnedSet.has(b)) - Number(pinnedSet.has(a)));

    for (const key of orderedKeys) {
      const proj = PROJECTS_CONFIG[key];
      const quota = pinnedSet.has(key) ? Math.max(maxSubsPerProject, 2) : maxSubsPerProject;
      const { subs: subsToScan, nextCursor } = this.pickRotatedSubreddits(
        proj,
        quota,
        nextCursors,
        mutedSet
      );
      nextCursors[proj.id] = nextCursor;

      for (const sub of subsToScan) {
        const subKey = sub.toLowerCase();
        if (scannedSubs.has(subKey)) {
          continue;
        }
        const report = await this.scanSubredditWithReport(sub, proj, limitPerSub);
        subredditCounts[sub] = report.posts.length;
        report.sourcesUsed.forEach(s => sourcesSet.add(s));
        errors.push(...report.errors);
        scannedSubs.set(subKey, report.posts);

        for (const p of report.posts) {
          if (!combined.has(p.id)) {
            p.targetProjectId = proj.id;
            p.platform = p.platform || 'reddit';
            combined.set(p.id, p);
          }
        }
      }
    }

    return {
      posts: Array.from(combined.values()),
      sourcesUsed: Array.from(sourcesSet),
      errors,
      subredditCounts,
      nextCursors
    };
  }

  async scanClusterWithReport(
    clusterName: string,
    maxSubsPerProject = 2,
    limitPerSub = 10
  ): Promise<ScanReport> {
    const combined: Map<string, RawRedditPost> = new Map();
    const sourcesSet = new Set<RedditSourceType>();
    const errors: ScanError[] = [];
    const subredditCounts: Record<string, number> = {};
    const normalized = clusterName.toLowerCase();
    const seenSubs = new Set<string>();

    for (const key of Object.keys(PROJECTS_CONFIG)) {
      const proj = PROJECTS_CONFIG[key];
      if (!proj.cluster.toLowerCase().includes(normalized)) continue;

      const subsToScan = proj.targetSubreddits.slice(0, maxSubsPerProject);
      for (const sub of subsToScan) {
        const subKey = sub.toLowerCase();
        if (seenSubs.has(subKey)) continue;
        seenSubs.add(subKey);

        const report = await this.scanSubredditWithReport(sub, proj, limitPerSub);
        subredditCounts[sub] = report.posts.length;
        report.sourcesUsed.forEach(s => sourcesSet.add(s));
        errors.push(...report.errors);

        for (const p of report.posts) {
          if (!combined.has(p.id)) {
            p.targetProjectId = proj.id;
            combined.set(p.id, p);
          }
        }
      }
    }

    return {
      posts: Array.from(combined.values()),
      sourcesUsed: Array.from(sourcesSet),
      errors,
      subredditCounts
    };
  }

  async scanForProject(project: ProjectConfig, maxSubs = 3): Promise<RawRedditPost[]> {
    const report = await this.scanForProjectWithReport(project, maxSubs);
    return report.posts;
  }

  async scanAllProjects(): Promise<RawRedditPost[]> {
    const report = await this.scanAllProjectsWithReport(2);
    return report.posts;
  }

  async scanCluster(clusterName: string): Promise<RawRedditPost[]> {
    const report = await this.scanClusterWithReport(clusterName, 2);
    return report.posts;
  }

  private cleanText(text: string): string {
    return text
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&#x200B;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
}
