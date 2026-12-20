import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PROJECTS_CONFIG } from '../config/projects.js';
import { AIClassifier, rewriteReplyHeuristic } from '../sentinel/aiClassifier.js';
import { LeadOutcome, LeadStorage } from '../sentinel/leadStorage.js';
import { RedditScanner, ScanReport } from '../sentinel/redditScanner.js';
import { SocialAdapters } from '../sentinel/socialAdapters.js';
import { WebhookNotifier } from '../sentinel/webhookNotifier.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors());
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.resolve(__dirname, '../../public')));

const scanner = new RedditScanner();
const socialAdapters = new SocialAdapters();
const classifier = new AIClassifier();
const storage = new LeadStorage();
const webhooks = new WebhookNotifier();

const AUTO_SCAN_ENABLED = process.env.AUTO_SCAN_ENABLED !== 'false';
const AUTO_SCAN_INTERVAL_MINUTES = Math.max(
  5,
  Number(process.env.AUTO_SCAN_INTERVAL_MINUTES) || 30
);
const AUTO_SCAN_INTERVAL_MS = AUTO_SCAN_INTERVAL_MINUTES * 60 * 1000;

const persistedState = storage.getScanState();
let isScanning = false;
let lastScanTime: string | null = persistedState.lastScanTime;
let lastScanSummary = persistedState.lastScanSummary;
let subredditCursors: Record<string, number> = persistedState.subredditCursors || {};
let nextScheduledScanAt: string | null = null;

function sanitizeCsvCell(val: unknown): string {
  let str = String(val ?? '').replace(/"/g, '""');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str}"`;
}

async function executeScan(options: {
  projectId?: string;
  cluster?: string;
  trigger: 'manual' | 'scheduled';
  includeSocial?: boolean;
}) {
  if (isScanning) {
    return { busy: true as const };
  }

  const { projectId, cluster, trigger, includeSocial = true } = options;
  isScanning = true;

  try {
    const seenIds = storage.getSeenPostIds();
    const settings = storage.getWorkspaceSettings();
    const scanOpts = {
      cursors: subredditCursors,
      pausedProjectIds: settings.pausedProjectIds,
      pinnedProjectIds: settings.pinnedProjectIds,
      mutedSubreddits: settings.mutedSubreddits
    };

    let report: ScanReport;
    if (projectId && PROJECTS_CONFIG[projectId]) {
      report = await scanner.scanForProjectWithReport(PROJECTS_CONFIG[projectId], 3, 12, scanOpts);
    } else if (cluster) {
      report = await scanner.scanClusterWithReport(cluster, 1, 8);
    } else {
      report = await scanner.scanAllProjectsWithReport(1, 5, scanOpts);
    }

    if (report.nextCursors) {
      subredditCursors = report.nextCursors;
    }

    // Free public discovery (Hacker News + GitHub Issues) + optional X/Instagram adapters
    if (includeSocial) {
      const activeFallbackTargets = ['hashlilly', 'thatsmissing', 'signalpro']
        .filter(id => !settings.pausedProjectIds.includes(id) && PROJECTS_CONFIG[id])
        .map(id => PROJECTS_CONFIG[id]);
      const pinnedTargets = settings.pinnedProjectIds
        .map(id => PROJECTS_CONFIG[id])
        .filter(Boolean);
      const socialTargets = projectId && PROJECTS_CONFIG[projectId]
        ? [PROJECTS_CONFIG[projectId]]
        : (pinnedTargets.length > 0 ? pinnedTargets : activeFallbackTargets).slice(0, 2);

      for (const proj of socialTargets) {
        const [hnRes, ghRes, xRes, igRes] = await Promise.all([
          socialAdapters.scanHackerNewsForProject(proj, 6),
          socialAdapters.scanGitHubIssuesForProject(proj, 5),
          socialAdapters.scanXForProject(proj, 8),
          socialAdapters.scanInstagramForProject(proj, 6)
        ]);
        for (const res of [hnRes, ghRes, xRes, igRes]) {
          report.posts.push(...res.posts);
          report.errors.push(...res.errors);
          for (const s of res.sourcesUsed) {
            if (!report.sourcesUsed.includes(s)) report.sourcesUsed.push(s);
          }
        }
      }
    }

    const mutedSet = new Set(settings.mutedSubreddits.map(s => s.toLowerCase()));
    const mutedAuthorsSet = new Set(settings.mutedAuthors.map(a => a.toLowerCase()));
    const mutedKeywords = settings.mutedKeywords.map(k => k.toLowerCase()).filter(k => k.length >= 3);
    const maxAgeSec = settings.maxLeadAgeDays > 0 ? settings.maxLeadAgeDays * 86400 : 0;
    const nowSec = Date.now() / 1000;

    const unseen = report.posts
      .filter(p => {
        if (seenIds.has(p.id)) return false;
        if (mutedSet.has((p.subreddit || '').toLowerCase())) return false;
        if (mutedAuthorsSet.has((p.author || '').toLowerCase())) return false;
        if (maxAgeSec > 0 && p.createdUtc > 0 && nowSec - p.createdUtc > maxAgeSec) return false;
        const lower = `${p.title} ${p.selftext}`.toLowerCase();
        if (mutedKeywords.some(kw => lower.includes(kw))) return false;
        return true;
      })
      .sort((a, b) => (b.createdUtc || 0) - (a.createdUtc || 0));

    // Reserve evaluation slots for non-Reddit sources (HN / GitHub / X / IG) so high-volume Reddit doesn't crowd them out
    const unseenNonReddit = unseen.filter(p => p.platform && p.platform !== 'reddit');
    const unseenReddit = unseen.filter(p => !p.platform || p.platform === 'reddit');
    const redditCap = projectId ? 12 : 16;
    const nonRedditCap = projectId ? 10 : 12;
    const toEvaluate = [
      ...unseenNonReddit.slice(0, nonRedditCap),
      ...unseenReddit.slice(0, redditCap)
    ];
    const maxToEvaluate = Math.max(1, toEvaluate.length);

    const classification = await classifier.classifyBatchWithReport(toEvaluate, projectId, {
      concurrency: 4,
      maxPosts: maxToEvaluate,
      rules: {
        mutedAuthors: settings.mutedAuthors,
        mutedKeywords: settings.mutedKeywords,
        ventureBoostKeywords: settings.ventureBoostKeywords,
        venturePenaltyKeywords: settings.venturePenaltyKeywords
      }
    });

    const existingIds = new Set(storage.getLeads().map(l => l.redditPostId));
    const newlyDiscovered = classification.leads.filter(l => !existingIds.has(l.redditPostId));
    const addedCount = storage.saveLeads(classification.leads);

    // Mark only evaluated posts as seen so deferred posts are picked up on the next cycle
    storage.markPostsAsSeen(toEvaluate.map(p => p.id));

    // Fire Discord/Slack webhook alerts for brand-new hot leads
    let webhookResult = { sent: 0, channels: [] as string[], errors: [] as string[] };
    if (newlyDiscovered.length > 0) {
      webhookResult = await webhooks.sendHotLeadAlerts(newlyDiscovered);
    }

    lastScanTime = new Date().toISOString();
    lastScanSummary = {
      trigger,
      scannedCount: report.posts.length,
      unseenCount: toEvaluate.length,
      newLeadsAdded: addedCount,
      sourcesUsed: report.sourcesUsed,
      classificationModes: classification.classificationModes,
      errors: report.errors,
      aiErrors: [...classification.aiErrors, ...webhookResult.errors]
    };
    storage.saveScanState({ lastScanTime, subredditCursors, lastScanSummary });

    const warnings: string[] = [];
    const providerStatuses = classifier.getProviderStatuses();
    const anyConfigured =
      providerStatuses.gemini.configured ||
      providerStatuses.openrouter.configured ||
      providerStatuses.llmHub.configured;
    if (!classifier.hasAnyAIKey()) {
      warnings.push(
        anyConfigured
          ? 'Configured AI providers are currently paused due to authentication or gateway errors. Leads were scored using heuristic matching.'
          : 'No AI API key is configured (GEMINI_API_KEY / OPENROUTER_API_KEY / LLM_HUB_API_KEY). Leads were scored using heuristic matching.'
      );
    }
    if (classification.aiErrors.length > 0) {
      warnings.push(...classification.aiErrors);
    }
    if (webhookResult.errors.length > 0) {
      warnings.push(...webhookResult.errors);
    }

    const totalFailure = report.posts.length === 0 && report.errors.length > 0;

    return {
      busy: false as const,
      totalFailure,
      scannedCount: report.posts.length,
      unseenCount: unseen.length,
      newLeadsAdded: addedCount,
      alertsSent: webhookResult.sent,
      leads: classification.leads,
      sourcesUsed: report.sourcesUsed,
      classificationModes: classification.classificationModes,
      errors: report.errors,
      warnings,
      lastScanTime
    };
  } finally {
    isScanning = false;
  }
}

function scheduleNextAutoScan() {
  if (!AUTO_SCAN_ENABLED) {
    nextScheduledScanAt = null;
    return;
  }
  nextScheduledScanAt = new Date(Date.now() + AUTO_SCAN_INTERVAL_MS).toISOString();
}

function startAutoScanScheduler() {
  if (!AUTO_SCAN_ENABLED) {
    console.log('⏸️  Auto-scan scheduler disabled (AUTO_SCAN_ENABLED=false).');
    return;
  }

  scheduleNextAutoScan();
  console.log(`⏰ Auto-scan scheduler active (every ${AUTO_SCAN_INTERVAL_MINUTES} minutes).`);

  // Check on boot: only run a catch-up scan if no scan ran within the current interval
  const lastScanMs = lastScanTime ? new Date(lastScanTime).getTime() : 0;
  const sinceLastScanMs = lastScanMs > 0 ? Date.now() - lastScanMs : Infinity;

  if (sinceLastScanMs >= AUTO_SCAN_INTERVAL_MS) {
    const label = Number.isFinite(sinceLastScanMs)
      ? `${Math.round(sinceLastScanMs / 60000)}m ago`
      : 'never';
    console.log(`🔄 Last scan was ${label} — queueing initial background scan in 5s...`);
    setTimeout(async () => {
      try {
        const result = await executeScan({ trigger: 'scheduled' });
        if (!result.busy) {
          const issueSuffix = result.errors.length > 0 ? `, sourceIssues=${result.errors.length}` : '';
          console.log(
            `✅ [AutoScan] Boot catch-up finished: scanned=${result.scannedCount}, newLeads=${result.newLeadsAdded}, sources=${result.sourcesUsed.join(',') || 'none'}${issueSuffix}`
          );
        }
      } catch (err: any) {
        console.error(`❌ [AutoScan] Boot catch-up failed: ${err.message}`);
      } finally {
        scheduleNextAutoScan();
      }
    }, 5000);
  }

  setInterval(async () => {
    try {
      const result = await executeScan({ trigger: 'scheduled' });
      if (!result.busy) {
        const issueSuffix = result.errors.length > 0 ? `, sourceIssues=${result.errors.length}` : '';
        console.log(
          `✅ [AutoScan] Scheduled cycle complete: scanned=${result.scannedCount}, newLeads=${result.newLeadsAdded}, sources=${result.sourcesUsed.join(',') || 'none'}${issueSuffix}`
        );
      }
    } catch (err: any) {
      console.error(`❌ [AutoScan] Scheduled cycle failed: ${err.message}`);
    } finally {
      scheduleNextAutoScan();
    }
  }, AUTO_SCAN_INTERVAL_MS);
}

function startDailyDigestScheduler() {
  setInterval(async () => {
    try {
      const settings = storage.getWorkspaceSettings();
      if (!settings.dailyDigestEnabled) return;
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      if (settings.lastDigestSentDate === today) return;
      if (now.getHours() < settings.dailyDigestHour) return;

      const result = await webhooks.sendDailyDigest(storage.getLeads(), {
        maxAgeDays: settings.maxLeadAgeDays,
        pinnedProjectIds: settings.pinnedProjectIds,
        pausedProjectIds: settings.pausedProjectIds
      });
      if (result.ok) {
        storage.saveWorkspaceSettings({ lastDigestSentDate: today });
        console.log(`📬 [Digest] Sent top ${result.sentCount} daily digest via ${result.channels.join(', ')}.`);
      }
    } catch (err: any) {
      console.warn(`[Digest] Scheduled digest error: ${err.message}`);
    }
  }, 15 * 60 * 1000);
}

// ==============================================================================
// REST ENDPOINTS
// ==============================================================================

app.get('/api/projects', (req, res) => {
  res.json({
    success: true,
    projects: Object.values(PROJECTS_CONFIG)
  });
});

/**
 * Expose Firebase Web SDK configuration from firebase-applet-config.json or env vars
 */
app.get('/api/firebase-config', (req, res) => {
  try {
    const configPath = path.resolve(__dirname, '../../firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      if (parsed?.apiKey && parsed?.authDomain && parsed?.projectId) {
        return res.json({
          configured: true,
          config: parsed
        });
      }
    }
  } catch {
    // Fall back to env vars
  }

  const apiKey = process.env.FIREBASE_API_KEY;
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN;
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!apiKey || !authDomain || !projectId) {
    return res.json({ configured: false });
  }
  res.json({
    configured: true,
    config: {
      apiKey,
      authDomain,
      projectId,
      firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || '(default)',
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
      messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
      appId: process.env.FIREBASE_APP_ID || ''
    }
  });
});

app.get('/api/settings', (req, res) => {
  res.json({
    success: true,
    settings: storage.getWorkspaceSettings()
  });
});

app.patch('/api/settings', (req, res) => {
  const {
    pinnedProjectIds,
    pausedProjectIds,
    mutedSubreddits,
    mutedAuthors,
    mutedKeywords,
    dismissedSuggestions,
    dailyReplyLimitPerSub,
    maxLeadAgeDays,
    dailyDigestEnabled,
    dailyDigestHour
  } = req.body || {};
  const validProjectIds = new Set(Object.keys(PROJECTS_CONFIG));

  const patch: Record<string, unknown> = {};
  if (Array.isArray(pinnedProjectIds)) {
    patch.pinnedProjectIds = pinnedProjectIds.filter((id: unknown) => typeof id === 'string' && validProjectIds.has(id));
  }
  if (Array.isArray(pausedProjectIds)) {
    patch.pausedProjectIds = pausedProjectIds.filter((id: unknown) => typeof id === 'string' && validProjectIds.has(id));
  }
  if (Array.isArray(mutedSubreddits)) {
    patch.mutedSubreddits = mutedSubreddits.filter((s: unknown) => typeof s === 'string' && s.trim().length > 0);
  }
  if (Array.isArray(mutedAuthors)) {
    patch.mutedAuthors = mutedAuthors.filter((s: unknown) => typeof s === 'string' && s.trim().length > 0);
  }
  if (Array.isArray(mutedKeywords)) {
    patch.mutedKeywords = mutedKeywords.filter((s: unknown) => typeof s === 'string' && s.trim().length >= 3);
  }
  if (Array.isArray(dismissedSuggestions)) {
    patch.dismissedSuggestions = dismissedSuggestions.filter((s: unknown) => typeof s === 'string' && s.trim().length > 0);
  }
  if (dailyReplyLimitPerSub !== undefined) {
    patch.dailyReplyLimitPerSub = Number(dailyReplyLimitPerSub);
  }
  if (maxLeadAgeDays !== undefined) {
    patch.maxLeadAgeDays = Number(maxLeadAgeDays);
  }
  if (dailyDigestEnabled !== undefined) {
    patch.dailyDigestEnabled = Boolean(dailyDigestEnabled);
  }
  if (dailyDigestHour !== undefined) {
    patch.dailyDigestHour = Number(dailyDigestHour);
  }

  const settings = storage.saveWorkspaceSettings(patch);
  res.json({ success: true, settings });
});

app.get('/api/leads', (req, res) => {
  const { projectId, status, minScore, search, cluster, platform, sort } = req.query;

  const sortMode =
    sort === 'opportunity' || sort === 'intent' || sort === 'newest' ? sort : 'newest';

  let leads = storage.getLeads({
    projectId: projectId as string,
    cluster: cluster as string,
    status: status as string,
    platform: platform as string,
    minScore: minScore ? parseInt(minScore as string, 10) : undefined,
    sort: sortMode
  });

  if (search) {
    const q = (search as string).toLowerCase();
    leads = leads.filter(
      l =>
        l.title.toLowerCase().includes(q) ||
        l.selftext.toLowerCase().includes(q) ||
        l.userPainPoint.toLowerCase().includes(q) ||
        l.subreddit.toLowerCase().includes(q) ||
        l.author.toLowerCase().includes(q) ||
        (l.notes || '').toLowerCase().includes(q)
    );
  }

  res.json({
    success: true,
    total: leads.length,
    leads
  });
});

app.post('/api/scan', async (req, res) => {
  const { projectId, cluster, includeSocial } = req.body || {};

  try {
    const result = await executeScan({
      projectId,
      cluster,
      trigger: 'manual',
      includeSocial: includeSocial !== false
    });
    if (result.busy) {
      return res.status(409).json({
        success: false,
        message: 'A scan is already in progress. Please wait a moment.'
      });
    }

    if (result.totalFailure) {
      return res.status(502).json({
        success: false,
        message: 'All configured sources failed to return posts.',
        scannedCount: result.scannedCount,
        unseenCount: result.unseenCount,
        newLeadsAdded: result.newLeadsAdded,
        sourcesUsed: result.sourcesUsed,
        errors: result.errors,
        warnings: result.warnings,
        lastScanTime: result.lastScanTime
      });
    }

    res.json({
      success: true,
      scannedCount: result.scannedCount,
      unseenCount: result.unseenCount,
      newLeadsAdded: result.newLeadsAdded,
      alertsSent: result.alertsSent,
      leads: result.leads,
      sourcesUsed: result.sourcesUsed,
      classificationModes: result.classificationModes,
      errors: result.errors,
      warnings: result.warnings,
      lastScanTime: result.lastScanTime
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

app.post('/api/webhooks/test', async (req, res) => {
  try {
    const result = await webhooks.sendTestAlert();
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        error: result.errors.join(' · ') || 'Failed to send test alert'
      });
    }
    res.json({ success: true, channels: result.channels });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/digest/send', async (req, res) => {
  try {
    const settings = storage.getWorkspaceSettings();
    const result = await webhooks.sendDailyDigest(storage.getLeads(), {
      maxAgeDays: settings.maxLeadAgeDays,
      pinnedProjectIds: settings.pinnedProjectIds,
      pausedProjectIds: settings.pausedProjectIds
    });
    if (!result.ok) {
      return res.status(400).json({
        success: false,
        error: result.errors.join(' · ') || 'Failed to send daily digest'
      });
    }
    storage.saveWorkspaceSettings({ lastDigestSentDate: new Date().toISOString().slice(0, 10) });
    res.json({ success: true, sentCount: result.sentCount, channels: result.channels });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/leads/bulk', (req, res) => {
  const { action, leadIds, belowScore, olderThanDays } = req.body || {};
  if (!['dismiss', 'save', 'restore'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Invalid bulk action' });
  }

  const opts: {
    action: 'dismiss' | 'save' | 'restore';
    leadIds?: string[];
    belowScore?: number;
    olderThanDays?: number;
  } = { action };

  if (Array.isArray(leadIds)) {
    opts.leadIds = leadIds.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0).slice(0, 500);
    if (opts.leadIds.length === 0) {
      return res.status(400).json({ success: false, error: 'No valid lead IDs provided' });
    }
  } else {
    if (belowScore !== undefined) {
      const n = Number(belowScore);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return res.status(400).json({ success: false, error: 'belowScore must be between 0 and 100' });
      }
      opts.belowScore = n;
    }
    if (olderThanDays !== undefined) {
      const d = Number(olderThanDays);
      if (!Number.isFinite(d) || d < 1 || d > 365) {
        return res.status(400).json({ success: false, error: 'olderThanDays must be between 1 and 365' });
      }
      opts.olderThanDays = d;
    }
    if (opts.belowScore === undefined && opts.olderThanDays === undefined) {
      return res.status(400).json({ success: false, error: 'Provide leadIds, belowScore, or olderThanDays' });
    }
  }

  const result = storage.bulkUpdateLeads(opts);
  res.json({ success: true, ...result });
});

app.post('/api/leads/:id/reassign', (req, res) => {
  const { id } = req.params;
  const { projectId, learnKeywords } = req.body || {};
  if (typeof projectId !== 'string' || !PROJECTS_CONFIG[projectId]) {
    return res.status(400).json({ success: false, error: 'Invalid target venture ID' });
  }
  const existing = storage.getLeads().find(l => l.id === id || l.redditPostId === id);
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Lead not found' });
  }

  const replies = classifier.buildRepliesForProject(
    {
      title: existing.title,
      selftext: existing.selftext,
      author: existing.author,
      subreddit: existing.subreddit,
      platform: existing.platform
    },
    PROJECTS_CONFIG[projectId]
  );

  const updated = storage.reassignLead(id, projectId, replies, learnKeywords !== false);
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Lead not found' });
  }

  res.json({ success: true, lead: updated, settings: storage.getWorkspaceSettings() });
});

/**
 * Persist lead status, outcome funnel, edited reply draft, and private notes
 */
app.patch('/api/leads/:id', (req, res) => {
  const { id } = req.params;
  const { status, outcome, savedDraft, notes, followUpAt, snoozedUntil } = req.body || {};

  const patch: {
    status?: 'new' | 'replied' | 'bookmarked' | 'ignored';
    outcome?: LeadOutcome;
    savedDraft?: string;
    notes?: string;
    followUpAt?: string | null;
    snoozedUntil?: string | null;
  } = {};

  if (status !== undefined) {
    if (!['new', 'replied', 'bookmarked', 'ignored'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }
    patch.status = status;
  }

  if (outcome !== undefined) {
    if (!['none', 'replied', 'dm', 'signup', 'not_a_fit'].includes(outcome)) {
      return res.status(400).json({ success: false, error: 'Invalid outcome' });
    }
    patch.outcome = outcome;
  }

  if (savedDraft !== undefined) {
    if (typeof savedDraft !== 'string' || savedDraft.length > 4000) {
      return res.status(400).json({ success: false, error: 'savedDraft must be a string up to 4000 chars' });
    }
    patch.savedDraft = savedDraft;
  }

  if (notes !== undefined) {
    if (typeof notes !== 'string' || notes.length > 1500) {
      return res.status(400).json({ success: false, error: 'notes must be a string up to 1500 chars' });
    }
    patch.notes = notes;
  }

  if (followUpAt !== undefined) {
    if (followUpAt === null || followUpAt === '') {
      patch.followUpAt = null;
    } else if (typeof followUpAt === 'string' && Number.isFinite(Date.parse(followUpAt))) {
      patch.followUpAt = new Date(followUpAt).toISOString();
    } else {
      return res.status(400).json({ success: false, error: 'Invalid followUpAt date' });
    }
  }

  if (snoozedUntil !== undefined) {
    if (snoozedUntil === null || snoozedUntil === '') {
      patch.snoozedUntil = null;
    } else if (typeof snoozedUntil === 'string' && Number.isFinite(Date.parse(snoozedUntil))) {
      patch.snoozedUntil = new Date(snoozedUntil).toISOString();
    } else {
      return res.status(400).json({ success: false, error: 'Invalid snoozedUntil date' });
    }
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ success: false, error: 'No valid update fields provided' });
  }

  const updated = storage.updateLead(id, patch);
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Lead not found' });
  }

  res.json({ success: true, lead: updated });
});

app.post('/api/generate-reply', async (req, res) => {
  const { leadId, tone, customInstructions, noLink, rewriteMode, currentDraft } = req.body || {};
  const leads = storage.getLeads();
  const lead = leads.find(l => l.id === leadId || l.redditPostId === leadId);

  if (!lead) {
    return res.status(404).json({ success: false, error: 'Lead not found' });
  }

  const project = PROJECTS_CONFIG[lead.matchedProjectId];
  if (!project) {
    return res.status(404).json({ success: false, error: 'Project configuration not found' });
  }

  const validMode =
    rewriteMode === 'shorter' || rewriteMode === 'casual' || rewriteMode === 'punchier' || rewriteMode === 'no-pitch'
      ? rewriteMode
      : null;

  const baseText = typeof currentDraft === 'string' && currentDraft.trim()
    ? currentDraft.trim()
    : (lead.savedDraft || lead.draftReply || '');

  const modeInstruction = validMode === 'shorter'
    ? 'Rewrite the draft below to be much shorter (2-3 crisp sentences max), keeping the single most useful tip.'
    : validMode === 'casual'
    ? 'Rewrite the draft below to sound like a relaxed, friendly peer sharing quick experience — zero corporate tone.'
    : validMode === 'no-pitch'
    ? 'Rewrite the draft below removing ALL links, product names, and pitches. Pure helpful advice only.'
    : validMode === 'punchier'
    ? 'Rewrite the draft below to be direct, tight, and scannable with zero filler.'
    : null;

  const linkInstruction = noLink
    ? 'Do NOT include any URLs, links, or direct product promo. Offer pure actionable help and optionally invite them to ask if they want a resource.'
    : `Provide 3 actionable tips first, then subtly mention ${project.name} (${project.websiteUrl}).`;

  const customPrompt = modeInstruction
    ? `${modeInstruction} Do not use markdown asterisks (** or *).\n\nPost Title: ${lead.title}\nCurrent Draft:\n${baseText}\n\nRewritten plain-text reply:`
    : `You are replying to this ${lead.platform || 'reddit'} post as a helpful, authentic participant for "${project.name}".
Post Title: ${lead.title}
Post Content: ${lead.selftext}
Channel: ${lead.subreddit}
Author: ${lead.author}
User Pain Point: ${lead.userPainPoint}
Desired Tone: ${tone || 'Authentic Founder & Solution Expert'}
Additional Instructions: ${customInstructions || linkInstruction} Keep it 100% genuine and anti-spam. Do not use markdown asterisks (** or *).

Generate a polished plain-text reply:`;

  try {
    const { replyText, engine, errors } = await classifier.generateCustomReply(customPrompt, project.id);
    if (replyText) {
      return res.json({
        success: true,
        leadId,
        tone,
        rewriteMode: validMode,
        engine,
        warnings: errors,
        draftReply: replyText
      });
    }

    const fallbackDraft = validMode
      ? rewriteReplyHeuristic(baseText, validMode)
      : (baseText || lead.draftReply);

    res.json({
      success: true,
      leadId,
      tone,
      rewriteMode: validMode,
      engine: 'heuristic',
      warnings: errors.length > 0 ? errors : ['Using local rewrite mode while external AI keys are unavailable.'],
      draftReply: fallbackDraft
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/stats', (req, res) => {
  const analytics = storage.getAnalytics();
  res.json({
    success: true,
    isScanning,
    lastScanTime,
    lastScanSummary,
    configuredSources: scanner.getConfiguredSources(),
    socialAdapters: socialAdapters.getStatuses(),
    webhooks: webhooks.getConfiguredChannels(),
    settings: storage.getWorkspaceSettings(),
    subredditCursors,
    aiConfigured: classifier.hasAnyAIKey(),
    aiProviders: classifier.getProviderStatuses(),
    muteSuggestions: storage.getMuteSuggestions(),
    autoScanEnabled: AUTO_SCAN_ENABLED,
    autoScanIntervalMinutes: AUTO_SCAN_INTERVAL_MINUTES,
    nextScheduledScanAt,
    analytics
  });
});

app.get('/api/export/csv', (req, res) => {
  const leads = storage.getLeads();
  const headers = [
    'ID',
    'Platform',
    'Project',
    'Intent Score',
    'Opportunity Score',
    'Urgency',
    'Channel',
    'Author',
    'Title',
    'Status',
    'Outcome',
    'Notes',
    'Link',
    'Discovered At'
  ];
  const rows = leads.map(l =>
    [
      sanitizeCsvCell(l.id),
      sanitizeCsvCell(l.platform || 'reddit'),
      sanitizeCsvCell(l.matchedProjectName),
      l.leadScore,
      l.opportunityScore || 0,
      sanitizeCsvCell(l.urgency),
      sanitizeCsvCell(l.platform === 'reddit' || !l.platform ? `r/${l.subreddit}` : l.subreddit),
      sanitizeCsvCell(l.author),
      sanitizeCsvCell(l.title),
      sanitizeCsvCell(l.status),
      sanitizeCsvCell(l.outcome || 'none'),
      sanitizeCsvCell(l.notes || ''),
      sanitizeCsvCell(l.permalink),
      sanitizeCsvCell(l.discoveredAt)
    ].join(',')
  );

  const csv = [headers.join(','), ...rows].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="social_leads_export.csv"');
  res.send(csv);
});

app.get('*', (req, res) => {
  res.sendFile(path.resolve(__dirname, '../../public/index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Reddit Growth & Lead Sentinel API running on http://0.0.0.0:${PORT}`);
  console.log(`📡 Active Discovery Sources: ${scanner.getConfiguredSources().join(', ')}`);
  console.log(`🧠 AI Classifier Configured: ${classifier.hasAnyAIKey() ? 'Yes' : 'No (heuristic fallback)'}`);
  console.log(`🌿 Hashlilly Ecosystem & Venture Suite (${Object.keys(PROJECTS_CONFIG).length} projects configured)\n`);
  startAutoScanScheduler();
  startDailyDigestScheduler();
});
