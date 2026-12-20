import axios from 'axios';
import { ProjectConfig } from '../config/projects.js';
import { GEMINI_MODEL, getGeminiClient, markGeminiUnavailable } from './geminiClient.js';
import { RawRedditPost, RedditSourceType, ScanError } from './redditScanner.js';

export type SocialPlatform = 'reddit' | 'x' | 'instagram' | 'hn' | 'github';

export interface SocialAdapterStatus {
  platform: SocialPlatform;
  configured: boolean;
  available: boolean;
  status: 'ready' | 'paused' | 'not_configured';
  method: string;
  lastError: string | null;
}

export class SocialAdapters {
  private xDisabledUntil = 0;
  private xLastError: string | null = null;
  private igDisabledUntil = 0;
  private igLastError: string | null = null;
  private hnDisabledUntil = 0;
  private hnLastError: string | null = null;
  private ghDisabledUntil = 0;
  private ghLastError: string | null = null;

  private get xBearerToken(): string {
    return process.env.X_BEARER_TOKEN?.trim() || '';
  }

  private get igAccessToken(): string {
    return process.env.INSTAGRAM_ACCESS_TOKEN?.trim() || '';
  }

  private get igUserId(): string {
    return process.env.INSTAGRAM_USER_ID?.trim() || '';
  }

  getStatuses(): SocialAdapterStatus[] {
    const geminiReady = Boolean(getGeminiClient());

    const xConfigured = Boolean(this.xBearerToken);
    const xAvailable = xConfigured && Date.now() >= this.xDisabledUntil;
    const xStatus: SocialAdapterStatus = {
      platform: 'x',
      configured: xConfigured || geminiReady,
      available: xAvailable || geminiReady,
      status: xAvailable || geminiReady ? 'ready' : xConfigured ? 'paused' : 'not_configured',
      method: xConfigured ? 'X API v2 (recent search)' : geminiReady ? 'Gemini Search Grounding' : 'Requires X_BEARER_TOKEN or GEMINI_API_KEY',
      lastError: xAvailable ? null : this.xLastError
    };

    const igConfigured = Boolean(this.igAccessToken && this.igUserId);
    const igAvailable = igConfigured && Date.now() >= this.igDisabledUntil;
    const igStatus: SocialAdapterStatus = {
      platform: 'instagram',
      configured: igConfigured || geminiReady,
      available: igAvailable || geminiReady,
      status: igAvailable || geminiReady ? 'ready' : igConfigured ? 'paused' : 'not_configured',
      method: igConfigured
        ? 'Meta Graph API (hashtag search)'
        : geminiReady
        ? 'Gemini Search Grounding'
        : 'Requires INSTAGRAM_ACCESS_TOKEN + INSTAGRAM_USER_ID or GEMINI_API_KEY',
      lastError: igAvailable ? null : this.igLastError
    };

    const hnAvailable = Date.now() >= this.hnDisabledUntil;
    const hnStatus: SocialAdapterStatus = {
      platform: 'hn',
      configured: true,
      available: hnAvailable,
      status: hnAvailable ? 'ready' : 'paused',
      method: 'Algolia HN Search API (public, keyless)',
      lastError: hnAvailable ? null : this.hnLastError
    };

    const ghAvailable = Date.now() >= this.ghDisabledUntil;
    const ghHasToken = Boolean(process.env.GITHUB_TOKEN?.trim());
    const ghStatus: SocialAdapterStatus = {
      platform: 'github',
      configured: true,
      available: ghAvailable,
      status: ghAvailable ? 'ready' : 'paused',
      method: ghHasToken ? 'GitHub Issues Search API (authenticated)' : 'GitHub Issues Search API (public, keyless)',
      lastError: ghAvailable ? null : this.ghLastError
    };

    return [hnStatus, ghStatus, xStatus, igStatus];
  }

  async scanXForProject(project: ProjectConfig, maxResults = 10): Promise<{
    posts: RawRedditPost[];
    sourcesUsed: RedditSourceType[];
    errors: ScanError[];
  }> {
    const posts: RawRedditPost[] = [];
    const sourcesUsed: RedditSourceType[] = [];
    const errors: ScanError[] = [];

    if (this.xBearerToken && Date.now() >= this.xDisabledUntil) {
      const terms = project.searchQueries.slice(0, 2).map(q => `"${q.replace(/"/g, '').trim()}"`);
      if (terms.length > 0) {
        const query = `(${terms.join(' OR ')}) -is:retweet lang:en`;
        try {
          const res = await axios.get('https://api.twitter.com/2/tweets/search/recent', {
            params: {
              query,
              max_results: Math.max(10, Math.min(25, maxResults)),
              'tweet.fields': 'created_at,public_metrics,author_id'
            },
            headers: {
              Authorization: `Bearer ${this.xBearerToken}`
            },
            timeout: 12000
          });
          const data = Array.isArray(res.data?.data) ? res.data.data : [];
          for (const t of data) {
            if (!t?.id || !t?.text) continue;
            const createdUtc = t.created_at ? Math.floor(new Date(t.created_at).getTime() / 1000) : Math.floor(Date.now() / 1000);
            posts.push({
              id: `x_${t.id}`,
              title: String(t.text).replace(/\s+/g, ' ').trim().slice(0, 140),
              selftext: String(t.text).trim().slice(0, 1200),
              author: String(t.author_id || 'x_user'),
              subreddit: 'x',
              score: Number(t.public_metrics?.like_count ?? 0),
              numComments: Number(t.public_metrics?.reply_count ?? 0),
              permalink: `https://x.com/i/web/status/${t.id}`,
              createdUtc,
              url: `https://x.com/i/web/status/${t.id}`,
              targetProjectId: project.id,
              source: 'x-api',
              platform: 'x'
            });
          }
          if (posts.length > 0) sourcesUsed.push('x-api');
          return { posts, sourcesUsed, errors };
        } catch (err: any) {
          const status = err?.response?.status;
          const msg = String(err?.response?.data?.detail || err?.response?.data?.title || err?.message || 'X API error').slice(0, 140);
          this.xDisabledUntil = Date.now() + 10 * 60 * 1000;
          this.xLastError = `X API ${status || 'error'}: ${msg}`;
          console.log(`[SocialAdapters] ${this.xLastError} — pausing X API calls for 10m.`);
          errors.push({ subreddit: 'x', source: 'x-api', status, message: msg });
        }
      }
    }

    // Optional fallback: Gemini Search Grounding for public X threads
    const geminiPosts = await this.scanViaGeminiGrounding('x', project, 5, errors);
    if (geminiPosts.length > 0) {
      sourcesUsed.push('gemini-search');
      posts.push(...geminiPosts);
    }

    return { posts, sourcesUsed, errors };
  }

  async scanInstagramForProject(project: ProjectConfig, maxResults = 10): Promise<{
    posts: RawRedditPost[];
    sourcesUsed: RedditSourceType[];
    errors: ScanError[];
  }> {
    const posts: RawRedditPost[] = [];
    const sourcesUsed: RedditSourceType[] = [];
    const errors: ScanError[] = [];

    if (this.igAccessToken && this.igUserId && Date.now() >= this.igDisabledUntil) {
      const rawTag = (project.focusArea.split(/[\s,&/]+/)[0] || project.id).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (rawTag.length >= 2) {
        try {
          const tagRes = await axios.get('https://graph.facebook.com/v21.0/ig_hashtag_search', {
            params: {
              user_id: this.igUserId,
              q: rawTag,
              access_token: this.igAccessToken
            },
            timeout: 12000
          });
          const hashtagId = tagRes.data?.data?.[0]?.id;
          if (hashtagId) {
            const mediaRes = await axios.get(`https://graph.facebook.com/v21.0/${encodeURIComponent(hashtagId)}/recent_media`, {
              params: {
                user_id: this.igUserId,
                fields: 'id,caption,permalink,timestamp,comments_count,like_count',
                limit: Math.max(5, Math.min(20, maxResults)),
                access_token: this.igAccessToken
              },
              timeout: 12000
            });
            const items = Array.isArray(mediaRes.data?.data) ? mediaRes.data.data : [];
            for (const m of items) {
              if (!m?.id || !m?.caption || !m?.permalink) continue;
              const createdUtc = m.timestamp ? Math.floor(new Date(m.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000);
              const caption = String(m.caption).trim();
              posts.push({
                id: `ig_${m.id}`,
                title: caption.replace(/\s+/g, ' ').slice(0, 140),
                selftext: caption.slice(0, 1200),
                author: 'instagram_user',
                subreddit: `#${rawTag}`,
                score: Number(m.like_count ?? 0),
                numComments: Number(m.comments_count ?? 0),
                permalink: String(m.permalink),
                createdUtc,
                url: String(m.permalink),
                targetProjectId: project.id,
                source: 'instagram-graph',
                platform: 'instagram'
              });
            }
            if (posts.length > 0) sourcesUsed.push('instagram-graph');
            return { posts, sourcesUsed, errors };
          }
        } catch (err: any) {
          const status = err?.response?.status;
          const msg = String(err?.response?.data?.error?.message || err?.message || 'Instagram Graph API error').slice(0, 140);
          this.igDisabledUntil = Date.now() + 10 * 60 * 1000;
          this.igLastError = `Instagram ${status || 'error'}: ${msg}`;
          console.log(`[SocialAdapters] ${this.igLastError} — pausing Instagram Graph calls for 10m.`);
          errors.push({ subreddit: `#${rawTag}`, source: 'instagram-graph', status, message: msg });
        }
      }
    }

    const geminiPosts = await this.scanViaGeminiGrounding('instagram', project, 5, errors);
    if (geminiPosts.length > 0) {
      sourcesUsed.push('gemini-search');
      posts.push(...geminiPosts);
    }

    return { posts, sourcesUsed, errors };
  }

  private async scanViaGeminiGrounding(
    platform: 'x' | 'instagram',
    project: ProjectConfig,
    limit: number,
    errors: ScanError[]
  ): Promise<RawRedditPost[]> {
    const gemini = getGeminiClient();
    if (!gemini) return [];

    const siteFilter = platform === 'x' ? 'site:x.com OR site:twitter.com' : 'site:instagram.com/p';
    const keywords = project.searchQueries.slice(0, 2).join(' OR ');

    try {
      const interaction = await gemini.interactions.create({
        model: GEMINI_MODEL,
        input: `Find up to ${limit} real, recent public ${platform === 'x' ? 'X/Twitter posts' : 'Instagram posts'} (${siteFilter}) where people are asking for help, recommendations, or venting about problems relevant to "${project.name}" (${keywords}). Return a JSON array of objects with keys: url, title, excerpt, author. Only include real URLs you grounded from search.`,
        tools: [{ type: 'google_search' }],
        store: false
      });

      const raw = (interaction.output_text || '').replace(/```json/g, '').replace(/```/g, '').trim();
      if (!raw) return [];
      const match = raw.match(/\[[\s\S]*\]/);
      if (!match) return [];
      const parsed = JSON.parse(match[0]);
      if (!Array.isArray(parsed)) return [];

      const out: RawRedditPost[] = [];
      for (const item of parsed.slice(0, limit)) {
        const url = String(item?.url || '').trim();
        if (!url.startsWith('https://')) continue;
        const safeHost = platform === 'x' ? /^https:\/\/(x\.com|twitter\.com)\//i : /^https:\/\/(www\.)?instagram\.com\//i;
        if (!safeHost.test(url)) continue;

        const idSuffix = Buffer.from(url).toString('base64url').slice(0, 18);
        out.push({
          id: `${platform}_gs_${idSuffix}`,
          title: String(item?.title || item?.excerpt || '').trim().slice(0, 140),
          selftext: String(item?.excerpt || item?.title || '').trim().slice(0, 1000),
          author: String(item?.author || `${platform}_user`).replace(/^@/, '').slice(0, 48),
          subreddit: platform === 'x' ? 'x' : 'instagram',
          score: 0,
          numComments: 0,
          permalink: url,
          createdUtc: Math.floor(Date.now() / 1000),
          url,
          targetProjectId: project.id,
          source: 'gemini-search',
          platform
        });
      }
      return out;
    } catch (err: any) {
      const status = err?.status || err?.statusCode || err?.response?.status;
      const message = String(err?.message || 'Gemini grounding failed').replace(/\s+/g, ' ').slice(0, 140);
      if (status === 400 || status === 401 || status === 403 || /api key/i.test(message)) {
        markGeminiUnavailable(`Gemini (${GEMINI_MODEL}) ${status || 'error'}: ${message}`, 10 * 60 * 1000);
      }
      errors.push({ subreddit: platform, source: 'gemini-search', status, message });
      return [];
    }
  }

  private stripHtml(raw: string): string {
    return String(raw || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&#x2F;/g, '/')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private buildShortQueryTerms(project: ProjectConfig): string[] {
    const cleaned = (project.searchQueries || [])
      .map(q => q.replace(/[^a-zA-Z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(q => q.length >= 4);
    if (cleaned.length > 0) {
      return cleaned.slice(0, 2).map(q => q.split(' ').slice(0, 3).join(' '));
    }
    return [project.focusArea.split(/[,/&]+/)[0].trim()].filter(Boolean);
  }

  async scanHackerNewsForProject(project: ProjectConfig, maxResults = 8): Promise<{
    posts: RawRedditPost[];
    sourcesUsed: RedditSourceType[];
    errors: ScanError[];
  }> {
    const posts: RawRedditPost[] = [];
    const sourcesUsed: RedditSourceType[] = [];
    const errors: ScanError[] = [];

    if (Date.now() < this.hnDisabledUntil) {
      return { posts, sourcesUsed, errors };
    }

    const terms = this.buildShortQueryTerms(project);
    const seen = new Set<string>();
    const cutoffSec = Math.floor(Date.now() / 1000) - 30 * 86400;

    for (const term of terms) {
      try {
        const res = await axios.get('https://hn.algolia.com/api/v1/search_by_date', {
          params: {
            query: term,
            tags: '(story,ask_hn)',
            numericFilters: `created_at_i>${cutoffSec}`,
            hitsPerPage: Math.min(10, maxResults)
          },
          timeout: 12000
        });

        const hits = Array.isArray(res.data?.hits) ? res.data.hits : [];
        for (const h of hits) {
          const objectID = String(h?.objectID || '').trim();
          const title = String(h?.title || '').trim();
          if (!objectID || !title || seen.has(objectID)) continue;
          seen.add(objectID);

          const body = this.stripHtml(h?.story_text || '').slice(0, 1500);
          const hnUrl = `https://news.ycombinator.com/item?id=${encodeURIComponent(objectID)}`;
          const isAsk = /^ask hn:/i.test(title);
          posts.push({
            id: `hn_${objectID}`,
            title: title.slice(0, 220),
            selftext: body || (typeof h?.url === 'string' ? `Shared link: ${h.url}` : ''),
            author: String(h?.author || 'hn_user').slice(0, 60),
            subreddit: isAsk ? 'Ask HN' : 'Hacker News',
            score: Number(h?.points ?? 0),
            numComments: Number(h?.num_comments ?? 0),
            permalink: hnUrl,
            createdUtc: Number(h?.created_at_i || Math.floor(Date.now() / 1000)),
            url: typeof h?.url === 'string' && h.url.startsWith('https://') ? h.url : hnUrl,
            queryMatched: term,
            targetProjectId: project.id,
            source: 'hacker-news',
            platform: 'hn'
          });
        }
      } catch (err: any) {
        const status = err?.response?.status;
        const msg = String(err?.message || 'Hacker News API error').slice(0, 140);
        this.hnDisabledUntil = Date.now() + 5 * 60 * 1000;
        this.hnLastError = `HN ${status || 'error'}: ${msg}`;
        errors.push({ subreddit: 'Hacker News', source: 'hacker-news', status, message: msg });
        break;
      }
    }

    if (posts.length > 0) sourcesUsed.push('hacker-news');
    return { posts: posts.slice(0, maxResults), sourcesUsed, errors };
  }

  async scanGitHubIssuesForProject(project: ProjectConfig, maxResults = 6): Promise<{
    posts: RawRedditPost[];
    sourcesUsed: RedditSourceType[];
    errors: ScanError[];
  }> {
    const posts: RawRedditPost[] = [];
    const sourcesUsed: RedditSourceType[] = [];
    const errors: ScanError[] = [];

    if (Date.now() < this.ghDisabledUntil) {
      return { posts, sourcesUsed, errors };
    }

    const terms = this.buildShortQueryTerms(project);
    const term = terms[0];
    if (!term) return { posts, sourcesUsed, errors };

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'lead-sentinel-public-discovery'
    };
    const token = process.env.GITHUB_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const q = `${term} is:issue is:open`;
      const res = await axios.get('https://api.github.com/search/issues', {
        params: {
          q,
          sort: 'created',
          order: 'desc',
          per_page: Math.min(10, maxResults)
        },
        headers,
        timeout: 12000
      });

      const items = Array.isArray(res.data?.items) ? res.data.items : [];
      for (const item of items) {
        if (!item?.id || !item?.title || item?.pull_request) continue;
        const htmlUrl = String(item.html_url || '');
        if (!htmlUrl.startsWith('https://github.com/')) continue;

        const repoMatch = htmlUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\//i);
        const repoName = repoMatch ? repoMatch[1] : 'github';
        const createdUtc = item.created_at
          ? Math.floor(new Date(item.created_at).getTime() / 1000)
          : Math.floor(Date.now() / 1000);
        const body = String(item.body || '').replace(/\r\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1500);

        posts.push({
          id: `gh_${item.id}`,
          title: String(item.title).trim().slice(0, 220),
          selftext: body,
          author: String(item.user?.login || 'github_user').slice(0, 60),
          subreddit: repoName,
          score: Number(item.reactions?.total_count ?? 0),
          numComments: Number(item.comments ?? 0),
          permalink: htmlUrl,
          createdUtc,
          url: htmlUrl,
          queryMatched: term,
          targetProjectId: project.id,
          source: 'github-issues',
          platform: 'github'
        });
      }

      if (posts.length > 0) sourcesUsed.push('github-issues');
    } catch (err: any) {
      const status = err?.response?.status;
      const msg = String(err?.response?.data?.message || err?.message || 'GitHub API error').slice(0, 140);
      this.ghDisabledUntil = Date.now() + (status === 403 || status === 429 ? 15 : 5) * 60 * 1000;
      this.ghLastError = `GitHub ${status || 'error'}: ${msg}`;
      errors.push({ subreddit: 'GitHub', source: 'github-issues', status, message: msg });
    }

    return { posts: posts.slice(0, maxResults), sourcesUsed, errors };
  }
}
