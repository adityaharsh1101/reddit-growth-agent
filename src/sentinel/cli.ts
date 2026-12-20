import { PROJECTS_CONFIG } from '../config/projects.js';
import { AIClassifier } from './aiClassifier.js';
import { LeadStorage } from './leadStorage.js';
import { RedditScanner, ScanReport } from './redditScanner.js';

const scanner = new RedditScanner();
const classifier = new AIClassifier();
const storage = new LeadStorage();

async function runScan(targetProjectId?: string, targetCluster?: string) {
  console.log('================================================================');
  console.log('🤖 REDDIT GROWTH & LEAD SENTINEL AGENT — SCANNER INITIATED');
  console.log(`⏰ Time: ${new Date().toISOString()}`);
  console.log(`📡 Sources: ${scanner.getConfiguredSources().join(', ')}`);
  if (targetProjectId) {
    console.log(`🎯 Target Project: ${targetProjectId.toUpperCase()}`);
  } else if (targetCluster) {
    console.log(`📂 Target Cluster: ${targetCluster.toUpperCase()}`);
  } else {
    console.log('🌐 Target: All Registered Studio Projects');
  }
  console.log('================================================================');

  const seenIds = storage.getSeenPostIds();
  let report: ScanReport;

  if (targetProjectId && PROJECTS_CONFIG[targetProjectId]) {
    const project = PROJECTS_CONFIG[targetProjectId];
    report = await scanner.scanForProjectWithReport(project, 5);
  } else if (targetCluster) {
    report = await scanner.scanClusterWithReport(targetCluster, 2);
  } else {
    report = await scanner.scanAllProjectsWithReport(2);
  }

  const unseenPosts = report.posts.filter(p => !seenIds.has(p.id));
  console.log(
    `\n📥 Total Posts Fetched: ${report.posts.length} | New Unseen: ${unseenPosts.length} | Sources Used: ${report.sourcesUsed.join(', ') || 'none'}`
  );

  if (report.errors.length > 0) {
    console.warn(`⚠️  Encountered ${report.errors.length} source error(s):`);
    for (const err of report.errors.slice(0, 10)) {
      console.warn(`   - [r/${err.subreddit} | ${err.source}${err.status ? ` ${err.status}` : ''}] ${err.message}`);
    }
  }

  const classification = await classifier.classifyBatchWithReport(unseenPosts, targetProjectId);
  const savedCount = storage.saveLeads(classification.leads);
  storage.markPostsAsSeen(unseenPosts.map(p => p.id));

  storage.saveScanState({
    lastScanTime: new Date().toISOString(),
    lastScanSummary: {
      trigger: 'cli',
      scannedCount: report.posts.length,
      unseenCount: unseenPosts.length,
      newLeadsAdded: savedCount,
      sourcesUsed: report.sourcesUsed,
      classificationModes: classification.classificationModes,
      errors: report.errors,
      aiErrors: classification.aiErrors
    }
  });

  if (report.posts.length === 0 && report.errors.length > 0) {
    console.error('\n❌ SCAN FAILED: All sources returned errors with 0 posts fetched.');
    process.exitCode = 1;
    return;
  }

  if (classification.aiErrors.length > 0) {
    console.warn(`⚠️  AI Classification warnings (${classification.aiErrors.length}):`);
    classification.aiErrors.slice(0, 5).forEach(msg => console.warn(`   - ${msg}`));
  }

  console.log('\n================================================================');
  console.log(`🎉 SCAN COMPLETED: ${savedCount} high-intent leads added to inbox!`);
  console.log(`🧠 Classification Modes: ${classification.classificationModes.join(', ') || 'none'}`);
  console.log('================================================================\n');

  printSummary();
}

function printSummary() {
  const analytics = storage.getAnalytics();
  console.log('📊 LEADS INBOX OVERVIEW:');
  console.log(`   - Total Qualified Leads: ${analytics.totalLeads}`);
  console.log(`   - 🔥 High Intent (Score >= 80): ${analytics.highIntentLeads}`);
  console.log(`   - 🕒 Newest Post Created: ${analytics.newestPostAt || 'N/A'}`);
  console.log(`   - ✉️  Replied: ${analytics.repliedLeads}`);
  console.log(`   - 📌 Bookmarked: ${analytics.bookmarkedLeads}`);
  console.log('   - Distribution by Cluster:');
  for (const [cl, count] of Object.entries(analytics.byCluster || {})) {
    console.log(`      * ${cl}: ${count} leads`);
  }
  console.log('   - Distribution by Project:');
  for (const [proj, count] of Object.entries(analytics.byProject)) {
    console.log(`      * ${proj}: ${count} leads`);
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--stats')) {
    printSummary();
    return;
  }

  let projectArg: string | undefined;
  const projectIdx = args.indexOf('--project');
  if (projectIdx !== -1 && args[projectIdx + 1]) {
    projectArg = args[projectIdx + 1].toLowerCase();
  }

  let clusterArg: string | undefined;
  const clusterIdx = args.indexOf('--cluster');
  if (clusterIdx !== -1 && args[clusterIdx + 1]) {
    clusterArg = args[clusterIdx + 1];
  }

  if (args.includes('--watch')) {
    console.log('🔄 Starting Reddit Growth Sentinel in continuous watch mode (every 30 mins)...');
    await runScan(projectArg, clusterArg);
    setInterval(async () => {
      try {
        await runScan(projectArg, clusterArg);
      } catch (err: any) {
        console.error('❌ Error during scheduled scan cycle:', err.message);
      }
    }, 30 * 60 * 1000);
  } else {
    await runScan(projectArg, clusterArg);
  }
}

main().catch(err => {
  console.error('Fatal Sentinel Error:', err);
  process.exitCode = 1;
});
