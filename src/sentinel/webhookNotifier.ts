import axios from 'axios';
import { QualifiedLead } from './aiClassifier.js';

const ALLOWED_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
  'hooks.slack.com'
]);

export function validateWebhookUrl(rawUrl: string): { valid: boolean; kind?: 'discord' | 'slack'; reason?: string } {
  if (!rawUrl || !rawUrl.trim()) {
    return { valid: false, reason: 'Webhook URL is empty' };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') {
      return { valid: false, reason: 'Webhook URL must use HTTPS' };
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_WEBHOOK_HOSTS.has(host)) {
      return { valid: false, reason: 'Only Discord or Slack webhook URLs are permitted' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, reason: 'Webhook URL must not include embedded credentials' };
    }
    const kind: 'discord' | 'slack' = host === 'hooks.slack.com' ? 'slack' : 'discord';
    if (kind === 'discord' && !parsed.pathname.startsWith('/api/webhooks/')) {
      return { valid: false, reason: 'Invalid Discord webhook path' };
    }
    if (kind === 'slack' && !parsed.pathname.startsWith('/services/')) {
      return { valid: false, reason: 'Invalid Slack webhook path' };
    }
    return { valid: true, kind };
  } catch {
    return { valid: false, reason: 'Invalid webhook URL format' };
  }
}

function formatLeadLocation(l: QualifiedLead): string {
  if (l.platform === 'x') return 'X';
  if (l.platform === 'instagram') return 'Instagram';
  if (l.platform === 'hn') return l.subreddit || 'Hacker News';
  if (l.platform === 'github') return `GitHub (${l.subreddit})`;
  return `r/${l.subreddit}`;
}

export class WebhookNotifier {
  get minScore(): number {
    const raw = Number(process.env.ALERT_MIN_SCORE);
    return Number.isFinite(raw) && raw >= 50 && raw <= 100 ? raw : 85;
  }

  getConfiguredChannels(): { discord: boolean; slack: boolean; minScore: number } {
    const discordOk = validateWebhookUrl(process.env.DISCORD_WEBHOOK_URL || '').valid;
    const slackOk = validateWebhookUrl(process.env.SLACK_WEBHOOK_URL || '').valid;
    return { discord: discordOk, slack: slackOk, minScore: this.minScore };
  }

  private async postDiscord(url: string, leads: QualifiedLead[], isTest = false): Promise<void> {
    const check = validateWebhookUrl(url);
    if (!check.valid || check.kind !== 'discord') {
      throw new Error(check.reason || 'Invalid Discord webhook URL');
    }

    const content = isTest
      ? 'Test alert from Reddit Growth & Lead Sentinel — webhook connected.'
      : `**${leads.length} high-intent lead${leads.length === 1 ? '' : 's'} detected** (score ≥ ${this.minScore})`;

    const embeds = isTest
      ? []
      : leads.slice(0, 5).map(l => ({
          title: l.title.slice(0, 200),
          url: l.permalink.startsWith('https://') ? l.permalink : undefined,
          description: `${l.matchedProjectName} · ${formatLeadLocation(l)} · Score ${l.leadScore}${typeof l.opportunityScore === 'number' ? ` · Opportunity ${l.opportunityScore}` : ''}\n${(l.userPainPoint || '').slice(0, 260)}`,
          color: 0x10b981
        }));

    await axios.post(url.trim(), { content, embeds }, { timeout: 8000, maxRedirects: 0 });
  }

  private async postSlack(url: string, leads: QualifiedLead[], isTest = false): Promise<void> {
    const check = validateWebhookUrl(url);
    if (!check.valid || check.kind !== 'slack') {
      throw new Error(check.reason || 'Invalid Slack webhook URL');
    }

    const text = isTest
      ? 'Test alert from Reddit Growth & Lead Sentinel — Slack webhook connected.'
      : [
          `*${leads.length} high-intent lead${leads.length === 1 ? '' : 's'} detected* (score ≥ ${this.minScore})`,
          ...leads.slice(0, 5).map(l => {
            const loc = formatLeadLocation(l);
            const safeTitle = l.title.replace(/[<>]/g, '').slice(0, 120);
            const safeLink = l.permalink.startsWith('https://') ? `<${l.permalink}|${safeTitle}>` : safeTitle;
            return `• *${l.leadScore}* · ${l.matchedProjectName} (${loc}) — ${safeLink}`;
          })
        ].join('\n');

    await axios.post(url.trim(), { text }, { timeout: 8000, maxRedirects: 0 });
  }

  async sendHotLeadAlerts(leads: QualifiedLead[]): Promise<{ sent: number; channels: string[]; errors: string[] }> {
    const hot = leads.filter(l => (l.leadScore || 0) >= this.minScore);
    if (hot.length === 0) return { sent: 0, channels: [], errors: [] };

    const channels: string[] = [];
    const errors: string[] = [];
    const discordUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
    const slackUrl = (process.env.SLACK_WEBHOOK_URL || '').trim();

    if (discordUrl) {
      try {
        await this.postDiscord(discordUrl, hot, false);
        channels.push('discord');
      } catch (err: any) {
        errors.push(`Discord alert failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    if (slackUrl) {
      try {
        await this.postSlack(slackUrl, hot, false);
        channels.push('slack');
      } catch (err: any) {
        errors.push(`Slack alert failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    return { sent: channels.length > 0 ? Math.min(5, hot.length) : 0, channels, errors };
  }

  async sendTestAlert(): Promise<{ ok: boolean; channels: string[]; errors: string[] }> {
    const discordUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
    const slackUrl = (process.env.SLACK_WEBHOOK_URL || '').trim();
    const channels: string[] = [];
    const errors: string[] = [];

    if (!discordUrl && !slackUrl) {
      return {
        ok: false,
        channels: [],
        errors: ['No webhook URL configured. Set DISCORD_WEBHOOK_URL or SLACK_WEBHOOK_URL in Settings > Secrets.']
      };
    }

    if (discordUrl) {
      try {
        await this.postDiscord(discordUrl, [], true);
        channels.push('discord');
      } catch (err: any) {
        errors.push(`Discord test failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    if (slackUrl) {
      try {
        await this.postSlack(slackUrl, [], true);
        channels.push('slack');
      } catch (err: any) {
        errors.push(`Slack test failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    return { ok: channels.length > 0, channels, errors };
  }

  async sendDailyDigest(
    leads: QualifiedLead[],
    opts?: { maxAgeDays?: number; pinnedProjectIds?: string[]; pausedProjectIds?: string[] }
  ): Promise<{ ok: boolean; sentCount: number; channels: string[]; errors: string[] }> {
    const discordUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
    const slackUrl = (process.env.SLACK_WEBHOOK_URL || '').trim();
    if (!discordUrl && !slackUrl) {
      return {
        ok: false,
        sentCount: 0,
        channels: [],
        errors: ['No webhook URL configured. Set DISCORD_WEBHOOK_URL or SLACK_WEBHOOK_URL in Settings > Secrets.']
      };
    }

    const nowSec = Date.now() / 1000;
    const maxAgeDays = opts?.maxAgeDays ?? 14;
    const pinnedSet = new Set(opts?.pinnedProjectIds || []);
    const pausedSet = new Set(opts?.pausedProjectIds || []);

    const eligible = leads.filter(l => {
      if (l.status !== 'new') return false;
      if (pausedSet.has(l.matchedProjectId)) return false;
      if (maxAgeDays > 0 && l.createdUtc > 0 && (nowSec - l.createdUtc) / 86400 > maxAgeDays) {
        return false;
      }
      return true;
    });

    const pool = pinnedSet.size > 0
      ? eligible.filter(l => pinnedSet.has(l.matchedProjectId))
      : eligible;
    const finalPool = (pool.length > 0 ? pool : eligible)
      .sort((a, b) => (b.opportunityScore || b.leadScore) - (a.opportunityScore || a.leadScore) || (b.createdUtc || 0) - (a.createdUtc || 0))
      .slice(0, 5);

    if (finalPool.length === 0) {
      return {
        ok: false,
        sentCount: 0,
        channels: [],
        errors: ['No fresh unread leads match your digest filters right now.']
      };
    }

    const channels: string[] = [];
    const errors: string[] = [];

    if (discordUrl) {
      try {
        const check = validateWebhookUrl(discordUrl);
        if (!check.valid || check.kind !== 'discord') throw new Error(check.reason || 'Invalid Discord webhook URL');
        const embeds = finalPool.map((l, i) => ({
          title: `${i + 1}. ${l.title.slice(0, 180)}`,
          url: l.permalink.startsWith('https://') ? l.permalink : undefined,
          description: `${l.matchedProjectName} · ${formatLeadLocation(l)} · Fit ${l.opportunityScore || l.leadScore}\n${(l.userPainPoint || '').slice(0, 200)}`,
          color: 0x3b82f6
        }));
        await axios.post(
          discordUrl,
          { content: `**Daily Top ${finalPool.length} Lead Digest**`, embeds },
          { timeout: 8000, maxRedirects: 0 }
        );
        channels.push('discord');
      } catch (err: any) {
        errors.push(`Discord digest failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    if (slackUrl) {
      try {
        const check = validateWebhookUrl(slackUrl);
        if (!check.valid || check.kind !== 'slack') throw new Error(check.reason || 'Invalid Slack webhook URL');
        const lines = finalPool.map((l, i) => {
          const loc = formatLeadLocation(l);
          const safeTitle = l.title.replace(/[<>]/g, '').slice(0, 120);
          const safeLink = l.permalink.startsWith('https://') ? `<${l.permalink}|${safeTitle}>` : safeTitle;
          return `${i + 1}. *Fit ${l.opportunityScore || l.leadScore}* · ${l.matchedProjectName} (${loc}) — ${safeLink}`;
        });
        await axios.post(
          slackUrl,
          { text: `*Daily Top ${finalPool.length} Lead Digest*\n${lines.join('\n')}` },
          { timeout: 8000, maxRedirects: 0 }
        );
        channels.push('slack');
      } catch (err: any) {
        errors.push(`Slack digest failed: ${String(err?.message || 'request error').slice(0, 120)}`);
      }
    }

    return { ok: channels.length > 0, sentCount: channels.length > 0 ? finalPool.length : 0, channels, errors };
  }
}
