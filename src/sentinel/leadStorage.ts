import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PROJECTS_CONFIG } from '../config/projects.js';
import { computeOpportunityScore, QualifiedLead } from './aiClassifier.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, '../../data');
const LEADS_FILE = path.join(DATA_DIR, 'leads.json');
const PUBLIC_LEADS_FILE = path.resolve(__dirname, '../../public/leads.json');
const SEEN_POSTS_FILE = path.join(DATA_DIR, 'seen_posts.json');
const SCAN_STATE_FILE = path.join(DATA_DIR, 'scan_state.json');
const WORKSPACE_SETTINGS_FILE = path.join(DATA_DIR, 'workspace_settings.json');

export type LeadOutcome = 'none' | 'replied' | 'dm' | 'signup' | 'not_a_fit';

export interface WorkspaceSettings {
  pinnedProjectIds: string[];
  pausedProjectIds: string[];
  mutedSubreddits: string[];
  mutedAuthors: string[];
  mutedKeywords: string[];
  dismissedSuggestions: string[];
  dailyReplyLimitPerSub: number;
  maxLeadAgeDays: number;
  dailyDigestEnabled: boolean;
  dailyDigestHour: number;
  lastDigestSentDate: string | null;
  ventureBoostKeywords: Record<string, string[]>;
  venturePenaltyKeywords: Record<string, string[]>;
}

export interface MuteSuggestions {
  subreddits: Array<{ value: string; count: number; key: string }>;
  authors: Array<{ value: string; count: number; key: string }>;
  keywords: Array<{ value: string; count: number; key: string }>;
}

const STOPWORDS = new Set([
  'about', 'after', 'again', 'been', 'before', 'being', 'best', 'both', 'could', 'does', 'doing',
  'done', 'down', 'each', 'even', 'every', 'find', 'from', 'getting', 'give', 'going', 'good',
  'great', 'have', 'having', 'help', 'here', 'into', 'just', 'keep', 'know', 'like', 'looking',
  'make', 'making', 'many', 'more', 'most', 'much', 'need', 'next', 'only', 'other', 'over',
  'people', 'please', 'really', 'right', 'same', 'should', 'some', 'someone', 'something', 'still',
  'such', 'take', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'thing',
  'things', 'think', 'this', 'those', 'time', 'today', 'want', 'what', 'when', 'where', 'which',
  'while', 'will', 'with', 'without', 'work', 'working', 'would', 'year', 'years', 'your', 'yours'
]);

export function extractSignalTokens(text: string, limit = 5): string[] {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return Array.from(new Set(words)).slice(0, limit);
}

export interface PersistedScanState {
  lastScanTime: string | null;
  subredditCursors?: Record<string, number>;
  lastScanSummary: {
    trigger: 'manual' | 'scheduled' | 'cli';
    scannedCount: number;
    unseenCount: number;
    newLeadsAdded: number;
    sourcesUsed: string[];
    classificationModes: string[];
    errors: Array<{ subreddit: string; source: string; status?: number; message: string }>;
    aiErrors: string[];
  } | null;
}

const DEFAULT_SETTINGS: WorkspaceSettings = {
  pinnedProjectIds: [],
  pausedProjectIds: [],
  mutedSubreddits: [],
  mutedAuthors: [],
  mutedKeywords: [],
  dismissedSuggestions: [],
  dailyReplyLimitPerSub: 2,
  maxLeadAgeDays: 14,
  dailyDigestEnabled: false,
  dailyDigestHour: 9,
  lastDigestSentDate: null,
  ventureBoostKeywords: {},
  venturePenaltyKeywords: {}
};

export class LeadStorage {
  constructor() {
    this.ensureDataDir();
  }

  private ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(LEADS_FILE)) {
      fs.writeFileSync(LEADS_FILE, JSON.stringify([], null, 2), 'utf-8');
    }
    if (!fs.existsSync(SEEN_POSTS_FILE)) {
      fs.writeFileSync(SEEN_POSTS_FILE, JSON.stringify([], null, 2), 'utf-8');
    }
    if (!fs.existsSync(WORKSPACE_SETTINGS_FILE)) {
      fs.writeFileSync(WORKSPACE_SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf-8');
    }
  }

  private persistLeads(leads: QualifiedLead[]) {
    fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 2), 'utf-8');
    try {
      fs.writeFileSync(PUBLIC_LEADS_FILE, JSON.stringify(leads, null, 2), 'utf-8');
    } catch {
      // Ignore if public dir not present
    }
  }

  private sanitizeKeywordMap(raw: unknown): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (PROJECTS_CONFIG[k] && Array.isArray(v)) {
        out[k] = Array.from(
          new Set(v.filter((x): x is string => typeof x === 'string').map(s => s.toLowerCase().trim()).filter(s => s.length >= 3))
        ).slice(0, 30);
      }
    }
    return out;
  }

  getWorkspaceSettings(): WorkspaceSettings {
    try {
      if (fs.existsSync(WORKSPACE_SETTINGS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(WORKSPACE_SETTINGS_FILE, 'utf-8'));
        return {
          pinnedProjectIds: Array.isArray(parsed.pinnedProjectIds)
            ? parsed.pinnedProjectIds.filter((x: unknown) => typeof x === 'string').slice(0, 10)
            : [],
          pausedProjectIds: Array.isArray(parsed.pausedProjectIds)
            ? parsed.pausedProjectIds.filter((x: unknown) => typeof x === 'string').slice(0, 30)
            : [],
          mutedSubreddits: Array.isArray(parsed.mutedSubreddits)
            ? parsed.mutedSubreddits.filter((x: unknown) => typeof x === 'string').slice(0, 80)
            : [],
          mutedAuthors: Array.isArray(parsed.mutedAuthors)
            ? parsed.mutedAuthors.filter((x: unknown) => typeof x === 'string').slice(0, 100)
            : [],
          mutedKeywords: Array.isArray(parsed.mutedKeywords)
            ? parsed.mutedKeywords.filter((x: unknown) => typeof x === 'string').slice(0, 80)
            : [],
          dismissedSuggestions: Array.isArray(parsed.dismissedSuggestions)
            ? parsed.dismissedSuggestions.filter((x: unknown) => typeof x === 'string').slice(0, 150)
            : [],
          dailyReplyLimitPerSub: Math.max(
            1,
            Math.min(10, Math.round(Number(parsed.dailyReplyLimitPerSub) || 2))
          ),
          maxLeadAgeDays:
            parsed.maxLeadAgeDays !== undefined
              ? Math.max(0, Math.min(90, Math.round(Number(parsed.maxLeadAgeDays))))
              : 14,
          dailyDigestEnabled: Boolean(parsed.dailyDigestEnabled),
          dailyDigestHour:
            parsed.dailyDigestHour !== undefined
              ? Math.max(0, Math.min(23, Math.round(Number(parsed.dailyDigestHour))))
              : 9,
          lastDigestSentDate:
            typeof parsed.lastDigestSentDate === 'string' ? parsed.lastDigestSentDate : null,
          ventureBoostKeywords: this.sanitizeKeywordMap(parsed.ventureBoostKeywords),
          venturePenaltyKeywords: this.sanitizeKeywordMap(parsed.venturePenaltyKeywords)
        };
      }
    } catch {
      // Fallback to defaults if corrupt
    }
    return { ...DEFAULT_SETTINGS, ventureBoostKeywords: {}, venturePenaltyKeywords: {} };
  }

  saveWorkspaceSettings(patch: Partial<WorkspaceSettings>): WorkspaceSettings {
    const current = this.getWorkspaceSettings();
    const next: WorkspaceSettings = {
      pinnedProjectIds: Array.isArray(patch.pinnedProjectIds)
        ? Array.from(new Set(patch.pinnedProjectIds.map(s => String(s).trim()).filter(Boolean))).slice(0, 10)
        : current.pinnedProjectIds,
      pausedProjectIds: Array.isArray(patch.pausedProjectIds)
        ? Array.from(new Set(patch.pausedProjectIds.map(s => String(s).trim()).filter(Boolean))).slice(0, 30)
        : current.pausedProjectIds,
      mutedSubreddits: Array.isArray(patch.mutedSubreddits)
        ? Array.from(new Set(patch.mutedSubreddits.map(s => String(s).replace(/^r\//i, '').trim().toLowerCase()).filter(Boolean))).slice(0, 80)
        : current.mutedSubreddits,
      mutedAuthors: Array.isArray(patch.mutedAuthors)
        ? Array.from(new Set(patch.mutedAuthors.map(s => String(s).replace(/^[u@]\//i, '').replace(/^@/, '').trim().toLowerCase()).filter(Boolean))).slice(0, 100)
        : current.mutedAuthors,
      mutedKeywords: Array.isArray(patch.mutedKeywords)
        ? Array.from(new Set(patch.mutedKeywords.map(s => String(s).trim().toLowerCase()).filter(s => s.length >= 3))).slice(0, 80)
        : current.mutedKeywords,
      dismissedSuggestions: Array.isArray(patch.dismissedSuggestions)
        ? Array.from(new Set(patch.dismissedSuggestions.map(s => String(s).trim()).filter(Boolean))).slice(0, 150)
        : current.dismissedSuggestions,
      dailyReplyLimitPerSub:
        patch.dailyReplyLimitPerSub !== undefined
          ? Math.max(1, Math.min(10, Math.round(Number(patch.dailyReplyLimitPerSub) || 2)))
          : current.dailyReplyLimitPerSub,
      maxLeadAgeDays:
        patch.maxLeadAgeDays !== undefined
          ? Math.max(0, Math.min(90, Math.round(Number(patch.maxLeadAgeDays) || 0)))
          : current.maxLeadAgeDays,
      dailyDigestEnabled:
        patch.dailyDigestEnabled !== undefined
          ? Boolean(patch.dailyDigestEnabled)
          : current.dailyDigestEnabled,
      dailyDigestHour:
        patch.dailyDigestHour !== undefined
          ? Math.max(0, Math.min(23, Math.round(Number(patch.dailyDigestHour) || 0)))
          : current.dailyDigestHour,
      lastDigestSentDate:
        patch.lastDigestSentDate !== undefined
          ? patch.lastDigestSentDate
          : current.lastDigestSentDate,
      ventureBoostKeywords:
        patch.ventureBoostKeywords !== undefined
          ? this.sanitizeKeywordMap(patch.ventureBoostKeywords)
          : current.ventureBoostKeywords,
      venturePenaltyKeywords:
        patch.venturePenaltyKeywords !== undefined
          ? this.sanitizeKeywordMap(patch.venturePenaltyKeywords)
          : current.venturePenaltyKeywords
    };

    // Ensure pinned ventures are not simultaneously paused
    const pinnedSet = new Set(next.pinnedProjectIds);
    next.pausedProjectIds = next.pausedProjectIds.filter(id => !pinnedSet.has(id));

    fs.writeFileSync(WORKSPACE_SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf-8');
    return next;
  }

  getLeads(filter?: {
    projectId?: string;
    status?: string;
    minScore?: number;
    cluster?: string;
    platform?: string;
    sort?: 'newest' | 'opportunity' | 'intent';
  }): QualifiedLead[] {
    try {
      const raw = fs.readFileSync(LEADS_FILE, 'utf-8');
      let leads: QualifiedLead[] = JSON.parse(raw);

      // Filter out legacy synthetic seeds and normalize new fields
      leads = leads
        .filter(
          l =>
            l.id !== 'lead_hl_resumes_001' &&
            l.id !== 'lead_hl_jobs_002' &&
            l.redditPostId !== '1g9x4q2' &&
            l.redditPostId !== '1ga2m8k'
        )
        .map(l => ({
          ...l,
          platform: l.platform || 'reddit',
          outcome: l.outcome || (l.status === 'replied' ? 'replied' : 'none'),
          opportunityScore: computeOpportunityScore(l.leadScore, l.createdUtc, l.numComments || 0)
        }));

      if (filter) {
        if (filter.projectId && filter.projectId !== 'all') {
          leads = leads.filter(l => l.matchedProjectId === filter.projectId);
        }
        if (filter.platform && filter.platform !== 'all') {
          leads = leads.filter(l => (l.platform || 'reddit') === filter.platform);
        }
        if (filter.cluster && filter.cluster !== 'all') {
          const normCluster = filter.cluster.toLowerCase();
          leads = leads.filter(l => {
            const proj = PROJECTS_CONFIG[l.matchedProjectId];
            return proj && proj.cluster.toLowerCase().includes(normCluster);
          });
        }
        if (filter.status && filter.status !== 'all') {
          leads = leads.filter(l => l.status === filter.status);
        }
        if (filter.minScore) {
          leads = leads.filter(l => l.leadScore >= filter.minScore!);
        }
      }

      const sortMode = filter?.sort || 'newest';
      return leads.sort((a, b) => {
        if (sortMode === 'opportunity') {
          const diff = (b.opportunityScore || 0) - (a.opportunityScore || 0);
          if (diff !== 0) return diff;
        } else if (sortMode === 'intent') {
          const diff = (b.leadScore || 0) - (a.leadScore || 0);
          if (diff !== 0) return diff;
        }
        const createdDiff = (b.createdUtc || 0) - (a.createdUtc || 0);
        if (createdDiff !== 0) return createdDiff;
        return new Date(b.discoveredAt).getTime() - new Date(a.discoveredAt).getTime();
      });
    } catch (err) {
      console.error('[LeadStorage] Error reading leads:', err);
      return [];
    }
  }

  saveLeads(newLeads: QualifiedLead[]): number {
    const existing = this.getLeads();
    const existingMap = new Map(existing.map(l => [l.redditPostId, l]));

    let addedCount = 0;
    for (const lead of newLeads) {
      if (
        lead.id === 'lead_hl_resumes_001' ||
        lead.id === 'lead_hl_jobs_002' ||
        lead.redditPostId === '1g9x4q2' ||
        lead.redditPostId === '1ga2m8k'
      ) {
        continue;
      }
      if (lead.draftReply) lead.draftReply = lead.draftReply.replace(/\*/g, '').trim();
      if (lead.alternativeReplies) {
        if (lead.alternativeReplies.founderCasual) {
          lead.alternativeReplies.founderCasual = lead.alternativeReplies.founderCasual.replace(/\*/g, '').trim();
        }
        if (lead.alternativeReplies.actionableChecklist) {
          lead.alternativeReplies.actionableChecklist = lead.alternativeReplies.actionableChecklist.replace(/\*/g, '').trim();
        }
      }
      lead.platform = lead.platform || 'reddit';
      lead.outcome = lead.outcome || 'none';
      lead.opportunityScore = computeOpportunityScore(lead.leadScore, lead.createdUtc, lead.numComments || 0);

      if (!existingMap.has(lead.redditPostId)) {
        existingMap.set(lead.redditPostId, lead);
        addedCount++;
      }
    }

    const updated = Array.from(existingMap.values()).sort(
      (a, b) => (b.createdUtc || 0) - (a.createdUtc || 0)
    );
    this.persistLeads(updated);
    this.markPostsAsSeen(newLeads.map(l => l.redditPostId));

    return addedCount;
  }

  updateLead(
    leadId: string,
    patch: {
      status?: 'new' | 'replied' | 'bookmarked' | 'ignored';
      outcome?: LeadOutcome;
      savedDraft?: string;
      notes?: string;
      repliedAt?: string;
      followUpAt?: string | null;
      snoozedUntil?: string | null;
    }
  ): QualifiedLead | null {
    const leads = this.getLeads();
    const index = leads.findIndex(l => l.id === leadId || l.redditPostId === leadId);
    if (index === -1) return null;

    const current = leads[index];
    if (patch.status !== undefined) {
      current.status = patch.status;
      if (patch.status === 'replied') {
        current.repliedAt = patch.repliedAt || new Date().toISOString();
        if (!current.outcome || current.outcome === 'none') {
          current.outcome = 'replied';
        }
      }
      if (patch.status === 'ignored') {
        current.snoozedUntil = null;
        current.followUpAt = null;
      }
    }
    if (patch.outcome !== undefined) {
      current.outcome = patch.outcome;
      if (patch.outcome === 'not_a_fit') {
        current.status = 'ignored';
        current.snoozedUntil = null;
        current.followUpAt = null;
        this.recordNotFitFeedback(current);
      } else if (patch.outcome !== 'none' && current.status === 'new') {
        current.status = 'replied';
        current.repliedAt = current.repliedAt || new Date().toISOString();
      }
    }
    if (patch.savedDraft !== undefined) {
      current.savedDraft = String(patch.savedDraft).slice(0, 4000);
    }
    if (patch.notes !== undefined) {
      current.notes = String(patch.notes).slice(0, 1500);
    }
    if (patch.repliedAt !== undefined) {
      current.repliedAt = String(patch.repliedAt).slice(0, 64);
    }
    if (patch.followUpAt !== undefined) {
      current.followUpAt = patch.followUpAt;
    }
    if (patch.snoozedUntil !== undefined) {
      current.snoozedUntil = patch.snoozedUntil;
    }

    this.persistLeads(leads);
    return current;
  }

  bulkUpdateLeads(options: {
    action: 'dismiss' | 'save' | 'restore';
    leadIds?: string[];
    belowScore?: number;
    olderThanDays?: number;
  }): { updatedCount: number; updatedIds: string[] } {
    const leads = this.getLeads();
    const idSet = Array.isArray(options.leadIds) ? new Set(options.leadIds.slice(0, 500)) : null;
    const nowSec = Date.now() / 1000;
    const updatedIds: string[] = [];

    for (const lead of leads) {
      let matched = false;
      if (idSet && idSet.size > 0) {
        matched = idSet.has(lead.id) || idSet.has(lead.redditPostId);
      } else {
        if (options.belowScore !== undefined && lead.status === 'new' && (lead.opportunityScore || lead.leadScore) < options.belowScore) {
          matched = true;
        }
        if (options.olderThanDays !== undefined && lead.status === 'new' && lead.createdUtc > 0) {
          const ageDays = (nowSec - lead.createdUtc) / 86400;
          if (ageDays > options.olderThanDays) matched = true;
        }
      }

      if (!matched) continue;

      if (options.action === 'dismiss') {
        if (lead.status !== 'ignored') {
          lead.status = 'ignored';
          lead.snoozedUntil = null;
          lead.followUpAt = null;
          updatedIds.push(lead.id);
        }
      } else if (options.action === 'save') {
        if (lead.status !== 'bookmarked') {
          lead.status = 'bookmarked';
          updatedIds.push(lead.id);
        }
      } else if (options.action === 'restore') {
        if (lead.status !== 'new') {
          lead.status = 'new';
          if (lead.outcome === 'not_a_fit') lead.outcome = 'none';
          updatedIds.push(lead.id);
        }
      }
    }

    if (updatedIds.length > 0) {
      this.persistLeads(leads);
    }
    return { updatedCount: updatedIds.length, updatedIds };
  }

  recordNotFitFeedback(lead: QualifiedLead): void {
    const settings = this.getWorkspaceSettings();
    const tokens = extractSignalTokens(lead.title, 3);
    if (tokens.length === 0 || !PROJECTS_CONFIG[lead.matchedProjectId]) return;
    const penalty = { ...settings.venturePenaltyKeywords };
    const existing = penalty[lead.matchedProjectId] || [];
    penalty[lead.matchedProjectId] = Array.from(new Set([...existing, ...tokens])).slice(-30);
    this.saveWorkspaceSettings({ venturePenaltyKeywords: penalty });
  }

  reassignLead(
    leadId: string,
    targetProjectId: string,
    replies: { draftReply: string; alternativeReplies: { founderCasual: string; actionableChecklist: string } },
    learnKeywords = true
  ): QualifiedLead | null {
    const project = PROJECTS_CONFIG[targetProjectId];
    if (!project) return null;

    const leads = this.getLeads();
    const index = leads.findIndex(l => l.id === leadId || l.redditPostId === leadId);
    if (index === -1) return null;

    const lead = leads[index];
    const previousProjectId = lead.matchedProjectId;
    lead.matchedProjectId = project.id;
    lead.matchedProjectName = project.name;
    lead.draftReply = replies.draftReply;
    lead.alternativeReplies = replies.alternativeReplies;
    lead.savedDraft = undefined;

    if (learnKeywords && previousProjectId !== project.id) {
      const settings = this.getWorkspaceSettings();
      const tokens = extractSignalTokens(lead.title, 4);
      const boost = { ...settings.ventureBoostKeywords };
      const penalty = { ...settings.venturePenaltyKeywords };
      boost[project.id] = Array.from(new Set([...(boost[project.id] || []), ...tokens])).slice(-30);
      if (PROJECTS_CONFIG[previousProjectId]) {
        penalty[previousProjectId] = Array.from(
          new Set([...(penalty[previousProjectId] || []), ...tokens.slice(0, 2)])
        ).slice(-30);
      }
      this.saveWorkspaceSettings({
        ventureBoostKeywords: boost,
        venturePenaltyKeywords: penalty
      });
    }

    this.persistLeads(leads);
    return lead;
  }

  getMuteSuggestions(): MuteSuggestions {
    const leads = this.getLeads();
    const settings = this.getWorkspaceSettings();
    const dismissedLeads = leads.filter(l => l.status === 'ignored' || l.outcome === 'not_a_fit');
    const mutedSubs = new Set(settings.mutedSubreddits.map(s => s.toLowerCase()));
    const mutedAuthors = new Set(settings.mutedAuthors.map(a => a.toLowerCase()));
    const mutedKw = new Set(settings.mutedKeywords.map(k => k.toLowerCase()));
    const dismissedKeys = new Set(settings.dismissedSuggestions);

    const subCounts = new Map<string, number>();
    const authorCounts = new Map<string, number>();
    const kwCounts = new Map<string, number>();

    for (const l of dismissedLeads) {
      const sub = (l.subreddit || '').toLowerCase();
      if (sub && !mutedSubs.has(sub) && !dismissedKeys.has(`sub:${sub}`)) {
        subCounts.set(sub, (subCounts.get(sub) || 0) + 1);
      }
      const author = (l.author || '').toLowerCase();
      if (author && author !== 'unknown' && !mutedAuthors.has(author) && !dismissedKeys.has(`author:${author}`)) {
        authorCounts.set(author, (authorCounts.get(author) || 0) + 1);
      }
      for (const tok of extractSignalTokens(l.title, 6)) {
        if (!mutedKw.has(tok) && !dismissedKeys.has(`kw:${tok}`)) {
          kwCounts.set(tok, (kwCounts.get(tok) || 0) + 1);
        }
      }
    }

    return {
      subreddits: Array.from(subCounts.entries())
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([value, count]) => ({ value, count, key: `sub:${value}` })),
      authors: Array.from(authorCounts.entries())
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([value, count]) => ({ value, count, key: `author:${value}` })),
      keywords: Array.from(kwCounts.entries())
        .filter(([, count]) => count >= 3)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([value, count]) => ({ value, count, key: `kw:${value}` }))
    };
  }

  updateLeadStatus(leadId: string, status: 'new' | 'replied' | 'bookmarked' | 'ignored'): boolean {
    return Boolean(this.updateLead(leadId, { status }));
  }

  getSeenPostIds(): Set<string> {
    try {
      const raw = fs.readFileSync(SEEN_POSTS_FILE, 'utf-8');
      return new Set(JSON.parse(raw));
    } catch {
      return new Set();
    }
  }

  markPostsAsSeen(postIds: string[]) {
    if (postIds.length === 0) return;
    const seen = this.getSeenPostIds();
    postIds.forEach(id => seen.add(id));
    fs.writeFileSync(SEEN_POSTS_FILE, JSON.stringify(Array.from(seen), null, 2), 'utf-8');
  }

  getScanState(): PersistedScanState {
    try {
      if (fs.existsSync(SCAN_STATE_FILE)) {
        return JSON.parse(fs.readFileSync(SCAN_STATE_FILE, 'utf-8'));
      }
    } catch {
      // Ignore corrupt state
    }
    return { lastScanTime: null, subredditCursors: {}, lastScanSummary: null };
  }

  saveScanState(state: PersistedScanState) {
    try {
      fs.writeFileSync(SCAN_STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
    } catch (err) {
      console.error('[LeadStorage] Error saving scan state:', err);
    }
  }

  getAnalytics() {
    const leads = this.getLeads();
    const total = leads.length;
    const highIntent = leads.filter(l => l.leadScore >= 80).length;
    const replied = leads.filter(l => l.status === 'replied').length;
    const bookmarked = leads.filter(l => l.status === 'bookmarked').length;
    const dmCount = leads.filter(l => l.outcome === 'dm').length;
    const signupCount = leads.filter(l => l.outcome === 'signup').length;

    const nowSec = Date.now() / 1000;
    const sweetSpotCount = leads.filter(l => {
      const ageH = l.createdUtc > 0 ? (nowSec - l.createdUtc) / 3600 : 999;
      return l.status === 'new' && ageH <= 48 && (l.numComments || 0) <= 10 && l.leadScore >= 70;
    }).length;

    const byProject: Record<string, number> = {};
    const bySubreddit: Record<string, number> = {};
    const byCluster: Record<string, number> = {};
    const byPlatform: Record<string, number> = {};
    const outcomesByProject: Record<string, { replied: number; dm: number; signup: number }> = {};
    const repliedTodayBySubreddit: Record<string, number> = {};

    const todayPrefix = new Date().toISOString().slice(0, 10);
    let newestPostUtc = 0;
    let newestDiscoveredAt: string | null = null;

    leads.forEach(l => {
      byProject[l.matchedProjectId] = (byProject[l.matchedProjectId] || 0) + 1;
      bySubreddit[l.subreddit] = (bySubreddit[l.subreddit] || 0) + 1;
      const plat = l.platform || 'reddit';
      byPlatform[plat] = (byPlatform[plat] || 0) + 1;
      const proj = PROJECTS_CONFIG[l.matchedProjectId];
      const cl = proj?.cluster || 'Other';
      byCluster[cl] = (byCluster[cl] || 0) + 1;

      if (!outcomesByProject[l.matchedProjectId]) {
        outcomesByProject[l.matchedProjectId] = { replied: 0, dm: 0, signup: 0 };
      }
      if (l.status === 'replied' || l.outcome === 'replied' || l.outcome === 'dm' || l.outcome === 'signup') {
        outcomesByProject[l.matchedProjectId].replied += 1;
      }
      if (l.outcome === 'dm') outcomesByProject[l.matchedProjectId].dm += 1;
      if (l.outcome === 'signup') outcomesByProject[l.matchedProjectId].signup += 1;

      if (l.status === 'replied' && l.repliedAt && l.repliedAt.startsWith(todayPrefix)) {
        const subKey = (l.subreddit || '').toLowerCase();
        repliedTodayBySubreddit[subKey] = (repliedTodayBySubreddit[subKey] || 0) + 1;
      }

      if ((l.createdUtc || 0) > newestPostUtc) newestPostUtc = l.createdUtc;
      if (l.discoveredAt && (!newestDiscoveredAt || l.discoveredAt > newestDiscoveredAt)) {
        newestDiscoveredAt = l.discoveredAt;
      }
    });

    const settings = this.getWorkspaceSettings();
    const nowMs = Date.now();
    const followUpTotalCount = leads.filter(l => Boolean(l.followUpAt) && l.status !== 'ignored').length;
    const followUpDueCount = leads.filter(l => {
      if (!l.followUpAt || l.status === 'ignored') return false;
      const ms = new Date(l.followUpAt).getTime();
      return Number.isFinite(ms) && ms <= nowMs;
    }).length;
    const snoozedCount = leads.filter(l => {
      if (!l.snoozedUntil || l.status === 'ignored') return false;
      const ms = new Date(l.snoozedUntil).getTime();
      return Number.isFinite(ms) && ms > nowMs;
    }).length;
    const staleUnreadCount = settings.maxLeadAgeDays > 0
      ? leads.filter(l => l.status === 'new' && l.createdUtc > 0 && (nowSec - l.createdUtc) / 86400 > settings.maxLeadAgeDays).length
      : 0;

    return {
      totalLeads: total,
      highIntentLeads: highIntent,
      sweetSpotCount,
      repliedLeads: replied,
      bookmarkedLeads: bookmarked,
      dmCount,
      signupCount,
      followUpTotalCount,
      followUpDueCount,
      snoozedCount,
      staleUnreadCount,
      newestPostAt: newestPostUtc > 0 ? new Date(newestPostUtc * 1000).toISOString() : null,
      newestDiscoveredAt,
      byProject,
      bySubreddit,
      byCluster,
      byPlatform,
      outcomesByProject,
      repliedTodayBySubreddit
    };
  }
}
