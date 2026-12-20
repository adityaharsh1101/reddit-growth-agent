import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  collection,
  query,
  where,
  limit,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const AUTHORIZED_EMAILS = [
  'contact.adityaharsh@gmail.com',
  'aditya110197@gmail.com',
  'abhisheksingla74@gmail.com',
  'tech.hashlilly@gmail.com'
];

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
};

const state = {
  view: 'inbox',
  queue: 'new',
  projectId: 'all',
  platform: 'all',
  minScore: 0,
  sortBy: 'opportunity',
  search: '',
  projects: [],
  leads: [],
  filtered: [],
  selectedLeadId: null,
  selectedTone: 'balanced',
  noLinkMode: false,
  utmMode: true,
  draftEdits: {},
  previousDraftBackup: {},
  selectedIds: new Set(),
  bulkMode: false,
  stats: null,
  settings: {
    pinnedProjectIds: [],
    pausedProjectIds: [],
    mutedSubreddits: [],
    mutedAuthors: [],
    mutedKeywords: [],
    dismissedSuggestions: [],
    dailyReplyLimitPerSub: 2,
    maxLeadAgeDays: 14,
    dailyDigestEnabled: false,
    dailyDigestHour: 9
  },
  showAllVentures: false,
  isScanning: false,
  backendOnline: true,
  cloudUser: null
};

// Roll up suite sub-modules under their parent brand while keeping module-specific subreddits & pitches intact
const PARENT_VENTURE_MAP = {
  hashlilly: 'hashlilly',
  influenceos: 'hashlilly',
  lilypost: 'hashlilly'
};

const MODULE_LABELS = {
  hashlilly: 'Resume Engine',
  influenceos: 'Influence OS',
  lilypost: 'LilyPost'
};

const CLEAN_VENTURE_NAMES = {
  hashlilly: 'Hashlilly',
  thatsmissing: "That's Missing",
  paisa: 'Paisa',
  signalpro: 'SignalPro',
  neonstudio: 'NeonStudio',
  draftly: 'Draftly',
  soulamore: 'Soulamore',
  ayuos: 'AYUOS',
  boozedin: 'BoozedIn',
  syncnode: 'SyncNode',
  telegramdrive: 'Telegram Drive',
  terraclaw: 'TerraClaw',
  godseye: "God's Eye",
  osiris: 'OSIRIS',
  midnightskies: 'Midnight Skies',
  daybreak: 'Daybreak',
  deskai: 'DeskAI',
  saga: 'SAGA'
};

function getParentId(projectId) {
  return PARENT_VENTURE_MAP[projectId] || projectId;
}

function getMemberProjectIds(parentId) {
  const members = Object.entries(PARENT_VENTURE_MAP)
    .filter(([, parent]) => parent === parentId)
    .map(([id]) => id);
  return members.length > 0 ? members : [parentId];
}

function getCleanVentureName(id) {
  if (CLEAN_VENTURE_NAMES[id]) return CLEAN_VENTURE_NAMES[id];
  const p = state.projects.find(x => x.id === id);
  if (p) return p.name.replace(/\s*\(.*?\)\s*/g, '').trim();
  return id;
}

let fbApp = null;
let fbAuth = null;
let fbDb = null;
let toastTimer = null;
const draftSaveTimers = new Map();
const notesSaveTimers = new Map();

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: fbAuth?.currentUser?.uid,
      email: fbAuth?.currentUser?.email,
      emailVerified: fbAuth?.currentUser?.emailVerified,
      isAnonymous: fbAuth?.currentUser?.isAnonymous,
      tenantId: fbAuth?.currentUser?.tenantId,
      providerInfo: fbAuth?.currentUser?.providerData?.map(p => ({
        providerId: p.providerId,
        email: p.email
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  return errInfo;
}

async function testConnection() {
  if (!fbDb) return;
  try {
    await getDocFromServer(doc(fbDb, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function cleanReplyText(text) {
  if (!text) return '';
  return String(text).replace(/\*/g, '').trim();
}

function formatRelative(utcSec) {
  if (!utcSec) return '—';
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - utcSec));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function formatIsoRelative(iso) {
  if (!iso) return '—';
  return formatRelative(Math.floor(new Date(iso).getTime() / 1000));
}

function getPlatformLabel(lead) {
  const p = lead?.platform || 'reddit';
  if (p === 'x') return 'X';
  if (p === 'instagram') return 'Instagram';
  if (p === 'hn') return lead?.subreddit || 'Hacker News';
  if (p === 'github') return `GitHub · ${lead?.subreddit || 'issue'}`;
  return `r/${lead?.subreddit || 'all'}`;
}

function getValidThreadUrl(lead) {
  const plat = lead?.platform || 'reddit';
  const p = (lead?.permalink || '').trim();
  if (p.startsWith('https://')) {
    if (plat === 'x' && /^https:\/\/(x\.com|twitter\.com)\//i.test(p)) return p;
    if (plat === 'instagram' && /^https:\/\/(www\.)?instagram\.com\//i.test(p)) return p;
    if (plat === 'hn' && /^https:\/\/news\.ycombinator\.com\/item\?id=\d+/i.test(p)) return p;
    if (plat === 'github' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/i.test(p)) return p;
    if (plat === 'reddit' && /^https:\/\/(www\.)?reddit\.com\/r\//i.test(p)) return p;
  }
  const sub = (lead && lead.subreddit) || 'all';
  const q = encodeURIComponent((lead && lead.title) || '');
  if (plat === 'hn') return `https://hn.algolia.com/?q=${q}`;
  if (plat === 'github') return `https://github.com/search?q=${q}&type=issues`;
  return `https://www.reddit.com/r/${encodeURIComponent(sub)}/search/?q=${q}&restrict_sr=1`;
}

function getProjectById(id) {
  return state.projects.find(p => p.id === id) || null;
}

function getShortProjectName(lead) {
  const parentId = getParentId(lead.matchedProjectId);
  const parentName = getCleanVentureName(parentId);
  const moduleName = MODULE_LABELS[lead.matchedProjectId];
  return moduleName ? `${parentName} · ${moduleName}` : parentName;
}

function buildUtmUrl(baseUrl, lead) {
  if (!baseUrl || !baseUrl.startsWith('https://')) return baseUrl;
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('utm_source', lead.platform || 'reddit');
    u.searchParams.set('utm_medium', 'comment');
    u.searchParams.set('utm_campaign', lead.matchedProjectId || 'sentinel');
    u.searchParams.set('utm_content', (lead.subreddit || 'thread').replace(/[^a-zA-Z0-9_-]/g, ''));
    return u.toString();
  } catch {
    return baseUrl;
  }
}

function applyLinkModes(text, lead) {
  let out = cleanReplyText(text);
  const proj = getProjectById(lead.matchedProjectId);
  if (state.noLinkMode) {
    out = out.replace(/\s*\(https?:\/\/[^\s)]+\)/g, '');
    out = out.replace(/https?:\/\/\S+/g, '');
    out = out.replace(/\n{3,}/g, '\n\n').trim();
    if (proj && !/happy to share|dm me|if you want the/i.test(out)) {
      out += '\n\nHappy to share a free tool or template if you want to check it out.';
    }
    return out;
  }
  if (state.utmMode && proj?.websiteUrl) {
    const utm = buildUtmUrl(proj.websiteUrl, lead);
    out = out.replaceAll(proj.websiteUrl, utm);
  }
  return out;
}

function sanitizeDocId(raw) {
  const clean = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return clean || 'doc_1';
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function showNotice(type, text) {
  const bar = document.getElementById('noticeBar');
  const label = document.getElementById('noticeText');
  bar.className = `notice-bar show ${type}`;
  label.textContent = text;
}

function hideNotice() {
  document.getElementById('noticeBar').className = 'notice-bar';
}

const STORAGE_KEY = 'reddit_sentinel_leads_v3';
function saveLocalCache(leads) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(leads));
  } catch {
    // Ignore storage quota issues
  }
}
function loadLocalCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

async function pullFromFirestore(user) {
  if (!fbDb || !user?.uid || !user.emailVerified) return;
  const uid = user.uid;

  try {
    const settingsRef = doc(fbDb, 'users', uid, 'settings', 'workspace');
    const snap = await getDoc(settingsRef);
    if (snap.exists()) {
      const d = snap.data();
      const merged = {
        pinnedProjectIds: Array.isArray(d.pinnedProjectIds) ? d.pinnedProjectIds : state.settings.pinnedProjectIds,
        pausedProjectIds: Array.isArray(d.pausedProjectIds) ? d.pausedProjectIds : state.settings.pausedProjectIds,
        mutedSubreddits: Array.isArray(d.mutedSubreddits) ? d.mutedSubreddits : state.settings.mutedSubreddits,
        dailyReplyLimitPerSub: Number(d.dailyReplyLimitPerSub) || state.settings.dailyReplyLimitPerSub
      };
      state.settings = merged;
      fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(merged)
      }).catch(() => {});
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}/settings/workspace`);
  }

  try {
    const statesRef = collection(fbDb, 'users', uid, 'leadStates');
    const q = query(statesRef, where('ownerId', '==', uid), limit(200));
    const snap = await getDocs(q);
    const cloudMap = new Map();
    snap.forEach(d => cloudMap.set(d.id, d.data()));

    if (cloudMap.size > 0) {
      state.leads = state.leads.map(l => {
        const docId = sanitizeDocId(l.id);
        const cs = cloudMap.get(docId);
        if (!cs) return l;
        return {
          ...l,
          status: cs.status || l.status,
          outcome: cs.outcome || l.outcome || 'none',
          savedDraft: cs.savedDraft !== undefined ? cs.savedDraft : l.savedDraft,
          notes: cs.notes !== undefined ? cs.notes : l.notes,
          repliedAt: cs.repliedAt || l.repliedAt
        };
      });
      saveLocalCache(state.leads);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/leadStates`);
  }
}

async function syncLeadToFirestore(lead) {
  const user = state.cloudUser;
  if (!fbDb || !user?.uid || !user.emailVerified || !lead) return;
  const docId = sanitizeDocId(lead.id);
  const ref = doc(fbDb, 'users', user.uid, 'leadStates', docId);
  const path = `users/${user.uid}/leadStates/${docId}`;
  try {
    const existingSnap = await getDoc(ref);
    const payload = {
      ownerId: user.uid,
      leadId: docId,
      platform: ['reddit', 'x', 'instagram'].includes(lead.platform) ? lead.platform : 'reddit',
      projectId: sanitizeDocId(lead.matchedProjectId || 'unknown').slice(0, 64),
      subreddit: String(lead.subreddit || 'all').slice(0, 100),
      status: ['new', 'replied', 'bookmarked', 'ignored'].includes(lead.status) ? lead.status : 'new',
      outcome: ['none', 'replied', 'dm', 'signup'].includes(lead.outcome) ? lead.outcome : 'none',
      savedDraft: String(lead.savedDraft || '').slice(0, 4000),
      notes: String(lead.notes || '').slice(0, 1500),
      repliedAt: String(lead.repliedAt || '').slice(0, 64),
      updatedAt: serverTimestamp()
    };
    if (existingSnap.exists()) {
      await setDoc(ref, { ...payload, createdAt: existingSnap.data().createdAt }, { merge: false });
    } else {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

async function syncSettingsToFirestore(settings) {
  const user = state.cloudUser;
  if (!fbDb || !user?.uid || !user.emailVerified) return;
  const ref = doc(fbDb, 'users', user.uid, 'settings', 'workspace');
  const path = `users/${user.uid}/settings/workspace`;
  try {
    const existingSnap = await getDoc(ref);
    const payload = {
      ownerId: user.uid,
      pinnedProjectIds: (settings.pinnedProjectIds || []).slice(0, 10),
      pausedProjectIds: (settings.pausedProjectIds || []).slice(0, 30),
      mutedSubreddits: (settings.mutedSubreddits || []).slice(0, 50),
      dailyReplyLimitPerSub: Math.max(1, Math.min(10, Math.round(Number(settings.dailyReplyLimitPerSub) || 2))),
      updatedAt: serverTimestamp()
    };
    if (existingSnap.exists()) {
      await setDoc(ref, { ...payload, createdAt: existingSnap.data().createdAt }, { merge: false });
    } else {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

async function initAuth() {
  const authGate = document.getElementById('authGate');
  const accountRow = document.getElementById('sidebarAccount');
  const btnOpenCloudSync = document.getElementById('btnOpenCloudSync');
  const emailDisplay = document.getElementById('userEmailDisplay');
  const deniedBox = document.getElementById('authDenied');
  const deniedText = document.getElementById('deniedEmailText');
  const btnSignIn = document.getElementById('btnGoogleSignIn');

  await loadInitialData();

  let cfg = null;
  try {
    const res = await fetch('/api/firebase-config');
    if (res.ok) {
      const data = await res.json();
      if (data && data.configured && data.config) cfg = data.config;
    }
  } catch {
    cfg = null;
  }

  if (!cfg) return;

  fbApp = initializeApp(cfg);
  fbAuth = getAuth(fbApp);
  fbDb = getFirestore(fbApp, cfg.firestoreDatabaseId || '(default)');
  testConnection();

  btnOpenCloudSync.style.display = 'flex';
  btnOpenCloudSync.addEventListener('click', () => {
    authGate.classList.remove('hidden');
    deniedBox.style.display = 'none';
    btnSignIn.style.display = 'inline-flex';
  });

  authGate.addEventListener('click', e => {
    if (e.target === authGate) authGate.classList.add('hidden');
  });

  btnSignIn.addEventListener('click', async () => {
    try {
      await signInWithPopup(fbAuth, new GoogleAuthProvider());
    } catch (err) {
      showNotice('error', `Sign in failed: ${err.message}`);
    }
  });
  document.getElementById('btnSignOut').addEventListener('click', () => signOut(fbAuth));
  document.getElementById('btnDeniedSignOut').addEventListener('click', () => signOut(fbAuth));

  onAuthStateChanged(fbAuth, async user => {
    if (!user) {
      state.cloudUser = null;
      accountRow.style.display = 'none';
      btnOpenCloudSync.style.display = 'flex';
      return;
    }
    const email = (user.email || '').toLowerCase();
    if (AUTHORIZED_EMAILS.includes(email)) {
      state.cloudUser = user;
      authGate.classList.add('hidden');
      btnOpenCloudSync.style.display = 'none';
      accountRow.style.display = 'flex';
      emailDisplay.textContent = email;
      await pullFromFirestore(user);
      renderAll();
      showToast('Cloud sync connected.');
    } else {
      state.cloudUser = null;
      btnSignIn.style.display = 'none';
      deniedBox.style.display = 'block';
      deniedText.textContent = `${email} is not authorized to sync this workspace.`;
      accountRow.style.display = 'none';
    }
  });
}

async function loadInitialData() {
  await Promise.all([fetchProjects(), fetchLeads(), fetchStats()]);
  renderAll();
}

async function fetchProjects() {
  try {
    const res = await fetch('/api/projects');
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = await res.json();
      if (Array.isArray(data.projects)) {
        state.projects = data.projects;
        return;
      }
    }
  } catch {
    // Graceful fallback
  }
  state.projects = [];
}

async function fetchLeads() {
  try {
    const res = await fetch('/api/leads');
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = await res.json();
      state.leads = Array.isArray(data.leads) ? data.leads : [];
      state.backendOnline = true;
      saveLocalCache(state.leads);
      return;
    }
  } catch {
    state.backendOnline = false;
  }

  const cached = loadLocalCache();
  const cacheMap = new Map(cached.map(l => [l.id, l]));
  try {
    const staticRes = await fetch('/leads.json');
    if (staticRes.ok) {
      const staticLeads = await staticRes.json();
      if (Array.isArray(staticLeads)) {
        state.leads = staticLeads.map(item => {
          const prev = cacheMap.get(item.id);
          return prev
            ? { ...item, status: prev.status, outcome: prev.outcome, savedDraft: prev.savedDraft, notes: prev.notes, repliedAt: prev.repliedAt }
            : item;
        });
        saveLocalCache(state.leads);
        return;
      }
    }
  } catch {
    // Use cache
  }
  state.leads = cached;
}

async function fetchStats() {
  try {
    const res = await fetch('/api/stats');
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = await res.json();
      if (data.success) {
        state.stats = data;
        if (data.settings) {
          state.settings = data.settings;
        }
        if (data.lastScanSummary && data.lastScanSummary.errors?.length > 0) {
          showNotice('warn', `${data.lastScanSummary.errors.length} source issue(s) in the last scan. Check Scan History for details.`);
        }
        return;
      }
    }
  } catch {
    // Offline
  }
  state.stats = null;
}

function isStaleLead(l) {
  const maxDays = Number(state.settings.maxLeadAgeDays ?? 14);
  if (!maxDays || maxDays <= 0 || !l.createdUtc) return false;
  return (Date.now() / 1000 - l.createdUtc) / 86400 > maxDays;
}

function isSnoozedLead(l) {
  if (!l.snoozedUntil) return false;
  const ms = new Date(l.snoozedUntil).getTime();
  return Number.isFinite(ms) && ms > Date.now();
}

function isFollowUpDue(l) {
  if (!l.followUpAt || l.status === 'ignored') return false;
  const ms = new Date(l.followUpAt).getTime();
  return Number.isFinite(ms) && ms <= Date.now();
}

function isVisibleByMuteRules(l) {
  const mutedSubs = new Set((state.settings.mutedSubreddits || []).map(s => s.toLowerCase()));
  const mutedAuthors = new Set((state.settings.mutedAuthors || []).map(a => a.toLowerCase()));
  const mutedKw = (state.settings.mutedKeywords || []).map(k => k.toLowerCase()).filter(k => k.length >= 3);
  if (mutedSubs.has((l.subreddit || '').toLowerCase())) return false;
  if (mutedAuthors.has((l.author || '').toLowerCase())) return false;
  if (mutedKw.length > 0) {
    const lower = `${l.title || ''} ${l.selftext || ''}`.toLowerCase();
    if (mutedKw.some(kw => lower.includes(kw))) return false;
  }
  return true;
}

function isSweetSpot(l) {
  const ageH = l.createdUtc > 0 ? (Date.now() / 1000 - l.createdUtc) / 3600 : 999;
  return (l.status || 'new') === 'new' && !isSnoozedLead(l) && ageH <= 72 && (l.numComments || 0) <= 10 && (l.leadScore || 0) >= 70;
}

function computeFilteredLeads() {
  const q = state.search.trim().toLowerCase();
  const pinned = new Set(state.settings.pinnedProjectIds || []);
  const paused = new Set(state.settings.pausedProjectIds || []);

  const list = state.leads.filter(l => {
    if (!isVisibleByMuteRules(l)) return false;
    const status = l.status || 'new';
    if (state.queue === 'new' && (status !== 'new' || isSnoozedLead(l) || isStaleLead(l))) return false;
    if (state.queue === 'sweet' && !isSweetSpot(l)) return false;
    if (state.queue === 'followup' && (!l.followUpAt || status === 'ignored')) return false;
    if (state.queue === 'focused') {
      if (status === 'ignored' || isSnoozedLead(l)) return false;
      if (pinned.size > 0 ? !pinned.has(l.matchedProjectId) : paused.has(l.matchedProjectId)) return false;
    }
    if (state.queue === 'high' && (status === 'ignored' || (l.leadScore || 0) < 80)) return false;
    if (state.queue === 'bookmarked' && status !== 'bookmarked') return false;
    if (state.queue === 'replied' && status !== 'replied') return false;
    if (state.queue === 'ignored' && status !== 'ignored') return false;

    if (state.projectId !== 'all' && getParentId(l.matchedProjectId) !== state.projectId) return false;
    if (state.platform !== 'all' && (l.platform || 'reddit') !== state.platform) return false;
    if (state.minScore > 0 && (l.leadScore || 0) < state.minScore) return false;

    if (q) {
      const hay = [l.title, l.selftext, l.userPainPoint, l.subreddit, l.author, l.matchedProjectName, l.notes]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list.sort((a, b) => {
    if (state.sortBy === 'opportunity') {
      const diff = (b.opportunityScore || b.leadScore || 0) - (a.opportunityScore || a.leadScore || 0);
      if (diff !== 0) return diff;
    } else if (state.sortBy === 'score') {
      const diff = (b.leadScore || 0) - (a.leadScore || 0);
      if (diff !== 0) return diff;
    }
    return (b.createdUtc || 0) - (a.createdUtc || 0);
  });

  state.filtered = list;
  if (!state.selectedLeadId || !list.some(l => l.id === state.selectedLeadId)) {
    state.selectedLeadId = list[0]?.id || null;
  }
}

function renderAll() {
  computeFilteredLeads();
  renderTopbar();
  renderSidebar();
  renderQueue();
  renderDetail();
  renderVenturesView();
  renderScansView();
}

function renderTopbar() {
  document.querySelectorAll('.nav-link').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });
  document.querySelectorAll('.view').forEach(v => {
    v.classList.toggle('active', v.id === `view-${state.view}`);
  });

  const scanBtn = document.getElementById('btnRunScan');
  if (state.isScanning) {
    scanBtn.textContent = 'Scanning...';
    scanBtn.disabled = true;
  } else {
    scanBtn.textContent = 'Scan Now';
    scanBtn.disabled = false;
  }
}

function getGroupedVentures() {
  const groups = new Map();
  const sourceList = state.projects.length > 0
    ? state.projects
    : Array.from(new Set(state.leads.map(l => l.matchedProjectId))).map(id => ({ id, name: id, cluster: 'Ventures', targetSubreddits: [] }));

  for (const p of sourceList) {
    const parentId = getParentId(p.id);
    if (!groups.has(parentId)) {
      groups.set(parentId, {
        id: parentId,
        name: getCleanVentureName(parentId),
        cluster: p.cluster || '—',
        memberIds: [],
        moduleNames: [],
        targetSubreddits: []
      });
    }
    const g = groups.get(parentId);
    g.memberIds.push(p.id);
    if (MODULE_LABELS[p.id]) g.moduleNames.push(MODULE_LABELS[p.id]);
    for (const s of (p.targetSubreddits || [])) {
      if (!g.targetSubreddits.includes(s)) g.targetSubreddits.push(s);
    }
  }
  return Array.from(groups.values());
}

function renderSidebar() {
  const leads = state.leads;
  const pinned = new Set(state.settings.pinnedProjectIds || []);
  const paused = new Set(state.settings.pausedProjectIds || []);
  const muted = new Set((state.settings.mutedSubreddits || []).map(s => s.toLowerCase()));
  const visible = leads.filter(l => !muted.has((l.subreddit || '').toLowerCase()));

  const hasNonReddit = visible.some(l => (l.platform || 'reddit') !== 'reddit');
  const platEl = document.getElementById('platformFilter');
  if (platEl) {
    platEl.style.display = hasNonReddit || state.platform !== 'all' ? 'inline-block' : 'none';
  }

  document.getElementById('cnt-new').textContent = visible.filter(l => (l.status || 'new') === 'new').length;
  document.getElementById('cnt-sweet').textContent = visible.filter(isSweetSpot).length;
  const focusedCount = visible.filter(l => {
    if ((l.status || 'new') === 'ignored') return false;
    return pinned.size > 0 ? pinned.has(l.matchedProjectId) : !paused.has(l.matchedProjectId);
  }).length;
  document.getElementById('cnt-focused').textContent = focusedCount;
  const followUpTotal = visible.filter(l => Boolean(l.followUpAt) && l.status !== 'ignored').length;
  const followUpDue = visible.filter(isFollowUpDue).length;
  const ignoredCount = visible.filter(l => l.status === 'ignored').length;
  document.getElementById('cnt-bookmarked').textContent = visible.filter(l => l.status === 'bookmarked').length;
  document.getElementById('cnt-replied').textContent = visible.filter(l => l.status === 'replied').length;
  document.getElementById('cnt-all').textContent = visible.length;
  document.getElementById('cnt-ignored').textContent = ignoredCount;
  const fuCntEl = document.getElementById('cnt-followups');
  if (fuCntEl) {
    fuCntEl.textContent = followUpDue > 0 ? `${followUpDue}/${followUpTotal}` : String(followUpTotal);
    fuCntEl.classList.toggle('has-new', followUpDue > 0);
  }
  const fuBtn = document.getElementById('queueBtnFollowups');
  if (fuBtn) fuBtn.style.display = followUpTotal > 0 || state.queue === 'followup' ? 'flex' : 'none';
  document.getElementById('cnt-proj-all').textContent = visible.filter(l => (l.status || 'new') === 'new' && !isSnoozedLead(l) && !isStaleLead(l)).length;

  const focusedBtn = document.getElementById('queueBtnFocused');
  if (focusedBtn) focusedBtn.style.display = pinned.size > 0 || state.queue === 'focused' ? 'flex' : 'none';
  const ignoredBtn = document.getElementById('queueBtnIgnored');
  if (ignoredBtn) ignoredBtn.style.display = ignoredCount > 0 || state.queue === 'ignored' ? 'flex' : 'none';

  document.querySelectorAll('[data-queue]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.queue === state.queue);
  });
  document.querySelector('[data-project="all"]').classList.toggle('active', state.projectId === 'all');

  const unreadByParent = {};
  const totalByParent = {};
  for (const l of visible) {
    const pid = getParentId(l.matchedProjectId);
    totalByParent[pid] = (totalByParent[pid] || 0) + 1;
    if ((l.status || 'new') === 'new') {
      unreadByParent[pid] = (unreadByParent[pid] || 0) + 1;
    }
  }

  const grouped = getGroupedVentures();
  const isGroupPinned = g => g.memberIds.some(id => pinned.has(id));
  const isGroupPaused = g => g.memberIds.every(id => paused.has(id));

  const sorted = [...grouped].sort((a, b) => {
    const pinDiff = Number(isGroupPinned(b)) - Number(isGroupPinned(a));
    if (pinDiff !== 0) return pinDiff;
    const pauseDiff = Number(isGroupPaused(a)) - Number(isGroupPaused(b));
    if (pauseDiff !== 0) return pauseDiff;
    const diff = (unreadByParent[b.id] || 0) - (unreadByParent[a.id] || 0);
    if (diff !== 0) return diff;
    return (totalByParent[b.id] || 0) - (totalByParent[a.id] || 0);
  });

  const DEFAULT_VISIBLE = 6;
  const shown = state.showAllVentures
    ? sorted
    : sorted.filter((g, idx) => idx < DEFAULT_VISIBLE || isGroupPinned(g) || state.projectId === g.id);

  const container = document.getElementById('sidebarVentures');
  container.innerHTML = shown.map(g => {
    const unread = unreadByParent[g.id] || 0;
    const isActive = state.projectId === g.id;
    const tag = isGroupPinned(g) ? ' · Focus' : isGroupPaused(g) ? ' · Paused' : '';
    const subTitle = g.moduleNames.length > 1 ? `${g.name} (${g.moduleNames.join(', ')})` : g.name;
    return `
      <button class="sidebar-item ${isActive ? 'active' : ''} ${isGroupPaused(g) ? 'row-muted' : ''}" data-project="${escapeHtml(g.id)}" title="${escapeHtml(subTitle)}">
        <span class="sidebar-item-label">${escapeHtml(g.name)}${tag}</span>
        <span class="sidebar-count ${unread > 0 ? 'has-new' : ''}">${unread > 0 ? unread : (totalByParent[g.id] || 0)}</span>
      </button>
    `;
  }).join('');

  const toggleBtn = document.getElementById('btnToggleAllVentures');
  const toggleLbl = document.getElementById('lblToggleAllVentures');
  if (toggleBtn && toggleLbl) {
    if (sorted.length > DEFAULT_VISIBLE) {
      toggleBtn.style.display = 'flex';
      toggleLbl.textContent = state.showAllVentures ? 'Show fewer' : `Show all (${sorted.length})`;
    } else {
      toggleBtn.style.display = 'none';
    }
  }

  container.querySelectorAll('[data-project]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.projectId = btn.dataset.project;
      state.selectedLeadId = null;
      renderAll();
    });
  });
}

function getTopMuteSuggestion() {
  const sug = state.stats?.muteSuggestions;
  if (!sug) return null;
  if (sug.subreddits?.length) return { kind: 'sub', ...sug.subreddits[0] };
  if (sug.authors?.length) return { kind: 'author', ...sug.authors[0] };
  if (sug.keywords?.length) return { kind: 'kw', ...sug.keywords[0] };
  return null;
}

function renderMuteSuggestionBar() {
  const bar = document.getElementById('muteSuggestionBar');
  const textEl = document.getElementById('muteSuggestionText');
  if (!bar || !textEl) return;
  const top = getTopMuteSuggestion();
  if (!top) {
    bar.classList.remove('show');
    return;
  }
  const label = top.kind === 'sub'
    ? `r/${top.value}`
    : top.kind === 'author'
    ? `u/${top.value}`
    : `"${top.value}"`;
  textEl.textContent = `Dismissed ${top.count}x: ${label}`;
  bar.classList.add('show');
}

function renderBulkBar() {
  const bar = document.getElementById('bulkBar');
  const lbl = document.getElementById('bulkSelectedLabel');
  const selBtn = document.getElementById('btnBulkDismissSelected');
  if (!bar || !lbl || !selBtn) return;
  bar.classList.toggle('show', state.bulkMode);
  const count = state.selectedIds.size;
  lbl.textContent = `${count} selected`;
  selBtn.style.display = count > 0 ? 'inline-flex' : 'none';
  const staleBtn = document.getElementById('btnBulkDismissStale');
  if (staleBtn) {
    const days = Number(state.settings.maxLeadAgeDays || 14);
    staleBtn.textContent = `Dismiss >${days}d`;
  }
}

function renderQueue() {
  renderMuteSuggestionBar();
  renderBulkBar();

  const listEl = document.getElementById('queueList');
  const countEl = document.getElementById('queueCount');
  countEl.textContent = `${state.filtered.length} thread${state.filtered.length === 1 ? '' : 's'}`;

  if (state.filtered.length === 0) {
    listEl.innerHTML = `
      <div class="state-box">
        <h3>No threads here</h3>
        <p>Try another queue filter, lower the minimum score, or run a fresh scan.</p>
        <button class="btn btn-secondary btn-sm" id="btnEmptyReset">Reset filters</button>
      </div>
    `;
    document.getElementById('btnEmptyReset')?.addEventListener('click', () => {
      state.queue = 'all';
      state.projectId = 'all';
      state.platform = 'all';
      state.minScore = 0;
      state.search = '';
      document.getElementById('searchInput').value = '';
      document.getElementById('platformFilter').value = 'all';
      document.getElementById('scoreFilter').value = '0';
      renderAll();
    });
    return;
  }

  listEl.innerHTML = state.filtered.map(l => {
    const selected = l.id === state.selectedLeadId;
    const checked = state.selectedIds.has(l.id);
    const status = l.status || 'new';
    const score = Number(l.opportunityScore || l.leadScore || 0);
    const statusLabel = status === 'replied'
      ? (l.outcome && l.outcome !== 'none' && l.outcome !== 'replied' ? (l.outcome === 'not_a_fit' ? 'Not a fit' : l.outcome.toUpperCase()) : 'Replied')
      : status === 'bookmarked' ? 'Saved'
      : status === 'ignored' ? 'Dismissed'
      : isFollowUpDue(l) ? 'Follow up due'
      : '';
    const statusClass = status !== 'new' ? `row-status-${status}` : (isFollowUpDue(l) ? 'row-status-bookmarked' : '');
    return `
      <button class="queue-row ${selected ? 'selected' : ''} ${status === 'ignored' ? 'is-dismissed' : ''}" data-lead-id="${escapeHtml(l.id)}">
        <div class="queue-item-row">
          ${state.bulkMode ? `<input type="checkbox" class="queue-check" data-check-id="${escapeHtml(l.id)}" ${checked ? 'checked' : ''} aria-label="Select thread" />` : ''}
          <div style="flex: 1; min-width: 0;">
            <div class="row-meta">
              <span class="sub">${escapeHtml(getPlatformLabel(l))}</span>
              <span aria-hidden="true">·</span>
              <span>${formatRelative(l.createdUtc)}</span>
              <span aria-hidden="true">·</span>
              <span>${Number(l.numComments || 0)}c</span>
              <span class="score ${score < 78 ? 'mid' : ''}">${score}</span>
            </div>
            <div class="row-title">${escapeHtml(l.title)}</div>
            <div class="row-foot">
              <span>${escapeHtml(getShortProjectName(l))}</span>
              ${statusLabel ? `<span aria-hidden="true">·</span><span class="${statusClass}">${statusLabel}</span>` : ''}
            </div>
          </div>
        </div>
      </button>
    `;
  }).join('');

  listEl.querySelectorAll('.queue-check').forEach(chk => {
    chk.addEventListener('click', e => {
      e.stopPropagation();
      const id = chk.dataset.checkId;
      if (chk.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      renderBulkBar();
    });
  });

  listEl.querySelectorAll('.queue-row').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedLeadId = btn.dataset.leadId;
      state.selectedTone = 'balanced';
      document.getElementById('inboxLayout').classList.add('mobile-detail');
      renderQueue();
      renderDetail();
    });
  });
}

function getReplyTextForTone(lead, tone) {
  const key = `${lead.id}:${tone}`;
  if (state.draftEdits[key] !== undefined) return state.draftEdits[key];
  if (tone === 'balanced' && lead.savedDraft) {
    return cleanReplyText(lead.savedDraft);
  }
  if (tone === 'founder' && lead.alternativeReplies?.founderCasual) {
    return cleanReplyText(lead.alternativeReplies.founderCasual);
  }
  if (tone === 'checklist' && lead.alternativeReplies?.actionableChecklist) {
    return cleanReplyText(lead.alternativeReplies.actionableChecklist);
  }
  return cleanReplyText(lead.draftReply || '');
}

function getRepliesTodayForSub(subreddit) {
  const subKey = (subreddit || '').toLowerCase();
  const todayPrefix = new Date().toISOString().slice(0, 10);
  return state.leads.filter(l =>
    l.status === 'replied' &&
    (l.subreddit || '').toLowerCase() === subKey &&
    l.repliedAt &&
    l.repliedAt.startsWith(todayPrefix)
  ).length;
}

function renderDetail() {
  const pane = document.getElementById('detailPane');
  const lead = state.filtered.find(l => l.id === state.selectedLeadId)
    || state.leads.find(l => l.id === state.selectedLeadId);

  if (!lead) {
    pane.innerHTML = `
      <div class="state-box">
        <h3>Select a conversation</h3>
        <p>Choose a thread from the queue to read the full post and edit your reply.</p>
      </div>
    `;
    return;
  }

  const proj = getProjectById(lead.matchedProjectId);
  const url = getValidThreadUrl(lead);
  const status = lead.status || 'new';
  const outcome = lead.outcome || (status === 'replied' ? 'replied' : 'none');
  const baseReply = getReplyTextForTone(lead, state.selectedTone);
  const replyVal = applyLinkModes(baseReply, lead);
  const repliedToday = getRepliesTodayForSub(lead.subreddit);
  const limitToday = state.settings.dailyReplyLimitPerSub || 2;
  const showCooldown = (lead.platform || 'reddit') === 'reddit' && repliedToday >= limitToday;
  const openLabel = lead.platform === 'x'
    ? 'Open on X'
    : lead.platform === 'instagram'
    ? 'Open on Instagram'
    : lead.platform === 'hn'
    ? 'Open on Hacker News'
    : lead.platform === 'github'
    ? 'Open on GitHub'
    : 'Open on Reddit';
  const utmSite = proj?.websiteUrl ? buildUtmUrl(proj.websiteUrl, lead) : '';

  pane.innerHTML = `
    <div class="detail-inner">
      <button class="btn btn-secondary btn-sm mobile-back" id="btnMobileBack">Back to queue</button>

      <div class="detail-meta">
        <span class="mono">${escapeHtml(getPlatformLabel(lead))}</span>
        <span aria-hidden="true">·</span>
        <span>${lead.platform === 'reddit' || !lead.platform ? 'u/' : '@'}${escapeHtml(lead.author)}</span>
        <span aria-hidden="true">·</span>
        <span class="mono">${formatRelative(lead.createdUtc)}</span>
        <span aria-hidden="true">·</span>
        <span class="mono">${Number(lead.numComments || 0)} comments</span>
        <span aria-hidden="true">·</span>
        <span class="mono">Fit ${lead.opportunityScore || lead.leadScore}</span>
      </div>

      <h1 class="detail-title">${escapeHtml(lead.title)}</h1>

      <div class="detail-body">${escapeHtml(lead.selftext || 'No body text included with this post.')}</div>

      <div class="detail-links">
        <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="text-link">${openLabel}</a>
        ${proj?.websiteUrl ? `<a href="${escapeHtml(utmSite || proj.websiteUrl)}" target="_blank" rel="noopener noreferrer" class="text-link">${escapeHtml(getShortProjectName(lead))} site</a>` : ''}
      </div>

      <div class="detail-section">
        <div class="section-label" style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <span>Matched to</span>
          <select id="reassignVentureSelect" class="venture-select-inline" aria-label="Move thread to another venture">
            ${state.projects.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === lead.matchedProjectId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
          </select>
        </div>
        <div class="fit-summary">${escapeHtml(lead.userPainPoint || '')}</div>
        <div class="fit-meta">
          <span>${escapeHtml(lead.intentCategory || 'Seeking advice')}</span>
          <span aria-hidden="true">·</span>
          <span>${escapeHtml(lead.urgency || 'Medium')} urgency</span>
        </div>
      </div>

      <div class="detail-section">
        <div class="composer-header">
          <div class="section-label" style="margin: 0;">Reply composer</div>
          <div class="segmented" role="tablist" aria-label="Reply tone">
            <button class="seg-btn ${state.selectedTone === 'balanced' ? 'active' : ''}" data-tone="balanced">Balanced</button>
            <button class="seg-btn ${state.selectedTone === 'founder' ? 'active' : ''}" data-tone="founder">Founder Casual</button>
            <button class="seg-btn ${state.selectedTone === 'checklist' ? 'active' : ''}" data-tone="checklist">Checklist</button>
          </div>
        </div>

        ${showCooldown ? `<div class="cooldown-note">Cooldown notice: ${repliedToday} replies logged in ${escapeHtml(getPlatformLabel(lead))} today (limit ${limitToday}). Consider toggling No-Link soft reply to avoid looking promotional.</div>` : ''}

        <div class="composer-options">
          <div style="display: flex; gap: 16px; flex-wrap: wrap;">
            <label class="inline-check">
              <input type="checkbox" id="chkNoLink" ${state.noLinkMode ? 'checked' : ''} />
              <span>No-link soft reply</span>
            </label>
            <label class="inline-check">
              <input type="checkbox" id="chkUtm" ${state.utmMode && !state.noLinkMode ? 'checked' : ''} ${state.noLinkMode ? 'disabled' : ''} />
              <span>Attach UTM tag</span>
            </label>
          </div>
          <span class="save-hint" id="draftSaveHint">${lead.savedDraft ? 'Draft saved' : 'Auto-saves on edit'}</span>
        </div>

        <textarea class="reply-textarea" id="replyTextarea" aria-label="Reply draft">${escapeHtml(replyVal)}</textarea>

        <div class="rewrite-row">
          <span>Quick rewrite:</span>
          <button class="link-btn" data-rewrite="shorter">Shorter</button>
          <button class="link-btn" data-rewrite="casual">More casual</button>
          <button class="link-btn" data-rewrite="no-pitch">No pitch</button>
          ${state.previousDraftBackup[lead.id] ? `<button class="link-btn" id="btnUndoRewrite">Undo</button>` : ''}
        </div>

        <div class="regen-row">
          <input
            type="text"
            class="regen-input"
            id="regenInstruction"
            placeholder="Optional instruction (e.g., keep under 60 words, mention free tier)..."
            aria-label="Custom instruction for regenerating reply"
          />
          <button class="btn btn-secondary btn-sm" id="btnRegenerate">Regenerate</button>
          <span class="char-count" id="charCount">${replyVal.length} chars</span>
        </div>

        <div class="composer-actions">
          <div class="action-group">
            <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-link-inline" id="btnCopyOpen">Copy, Open &amp; Next</a>
            <button class="btn btn-secondary" id="btnCopyOnly">Copy</button>
          </div>
          <div class="action-group">
            <button class="btn btn-ghost ${status === 'replied' ? 'active-replied' : ''}" id="btnMarkReplied">
              ${status === 'replied' ? 'Replied' : 'Mark Replied'}
            </button>
            <button class="btn btn-ghost ${status === 'bookmarked' ? 'active-bookmarked' : ''}" id="btnBookmark">
              ${status === 'bookmarked' ? 'Saved' : 'Save'}
            </button>
            <button class="btn btn-ghost ${status === 'ignored' ? 'active-ignored' : ''}" id="btnDismiss">
              ${status === 'ignored' ? 'Dismissed' : 'Dismiss'}
            </button>
          </div>
        </div>

        <div class="outcome-bar">
          <span>Outcome:</span>
          <div class="segmented" role="group" aria-label="Track outreach outcome">
            <button class="seg-btn ${outcome === 'none' ? 'active' : ''}" data-outcome="none">None</button>
            <button class="seg-btn ${outcome === 'replied' ? 'active' : ''}" data-outcome="replied">Replied</button>
            <button class="seg-btn ${outcome === 'dm' ? 'active' : ''}" data-outcome="dm">DM</button>
            <button class="seg-btn ${outcome === 'signup' ? 'active' : ''}" data-outcome="signup">Signup</button>
            <button class="seg-btn ${outcome === 'not_a_fit' ? 'active' : ''}" data-outcome="not_a_fit">Not a fit</button>
          </div>
        </div>

        <div class="followup-row">
          <span>Remind:</span>
          <button class="link-btn" data-snooze-days="2">Snooze 2d</button>
          <button class="link-btn" data-snooze-days="7">7d</button>
          <span aria-hidden="true">·</span>
          <span>Follow up:</span>
          <input type="date" id="followUpDateInput" class="venture-select-inline" value="${lead.followUpAt ? escapeHtml(lead.followUpAt.slice(0, 10)) : ''}" aria-label="Follow-up date" />
          ${(lead.followUpAt || lead.snoozedUntil) ? `<button class="link-btn" id="btnClearReminder">Clear</button>` : ''}
        </div>
      </div>

      <div class="detail-section" style="border-bottom: none;">
        <div class="composer-header" style="margin-bottom: 4px;">
          <div class="section-label" style="margin: 0;">Private notes</div>
          <span class="save-hint" id="notesSaveHint">Stored in workspace${state.cloudUser ? ' & cloud' : ''}</span>
        </div>
        <textarea class="notes-textarea" id="notesTextarea" placeholder="Record follow-up reminders, DM context, or what objection came up...">${escapeHtml(lead.notes || '')}</textarea>
      </div>
    </div>
  `;

  document.getElementById('btnMobileBack')?.addEventListener('click', () => {
    document.getElementById('inboxLayout').classList.remove('mobile-detail');
  });

  const textarea = document.getElementById('replyTextarea');
  const charCount = document.getElementById('charCount');
  const draftHint = document.getElementById('draftSaveHint');

  textarea.addEventListener('input', () => {
    const key = `${lead.id}:${state.selectedTone}`;
    state.draftEdits[key] = textarea.value;
    lead.savedDraft = textarea.value;
    charCount.textContent = `${textarea.value.length} chars`;
    draftHint.textContent = 'Saving...';
    saveLocalCache(state.leads);

    clearTimeout(draftSaveTimers.get(lead.id));
    draftSaveTimers.set(lead.id, setTimeout(async () => {
      await persistLeadPatch(lead.id, { savedDraft: textarea.value });
      const hintEl = document.getElementById('draftSaveHint');
      if (hintEl && state.selectedLeadId === lead.id) hintEl.textContent = 'Draft saved';
    }, 900));
  });

  const notesEl = document.getElementById('notesTextarea');
  notesEl.addEventListener('input', () => {
    lead.notes = notesEl.value;
    const hintEl = document.getElementById('notesSaveHint');
    if (hintEl) hintEl.textContent = 'Saving...';
    saveLocalCache(state.leads);

    clearTimeout(notesSaveTimers.get(lead.id));
    notesSaveTimers.set(lead.id, setTimeout(async () => {
      await persistLeadPatch(lead.id, { notes: notesEl.value });
      const h = document.getElementById('notesSaveHint');
      if (h && state.selectedLeadId === lead.id) h.textContent = 'Notes saved';
    }, 900));
  });

  document.getElementById('chkNoLink').addEventListener('change', e => {
    state.noLinkMode = e.target.checked;
    renderDetail();
  });

  document.getElementById('chkUtm').addEventListener('change', e => {
    state.utmMode = e.target.checked;
    renderDetail();
  });

  pane.querySelectorAll('[data-tone]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedTone = btn.dataset.tone;
      renderDetail();
    });
  });

  pane.querySelectorAll('[data-outcome]').forEach(btn => {
    btn.addEventListener('click', () => updateLeadOutcome(lead.id, btn.dataset.outcome));
  });

  document.getElementById('btnCopyOnly').addEventListener('click', async () => {
    await copyText(cleanReplyText(textarea.value));
    showToast('Reply copied to clipboard.');
  });

  document.getElementById('reassignVentureSelect')?.addEventListener('change', async e => {
    const targetProjectId = e.target.value;
    if (!targetProjectId || targetProjectId === lead.matchedProjectId) return;
    try {
      const res = await fetch(`/api/leads/${encodeURIComponent(lead.id)}/reassign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: targetProjectId, learnKeywords: true })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showNotice('error', data.error || 'Could not move lead.');
        renderDetail();
        return;
      }
      Object.assign(lead, data.lead);
      if (data.settings) state.settings = data.settings;
      delete state.draftEdits[`${lead.id}:balanced`];
      delete state.draftEdits[`${lead.id}:founder`];
      delete state.draftEdits[`${lead.id}:checklist`];
      saveLocalCache(state.leads);
      showToast(`Moved to ${data.lead.matchedProjectName} and updated reply draft.`);
      renderAll();
    } catch (err) {
      showNotice('error', `Move failed: ${err.message}`);
    }
  });

  document.getElementById('btnCopyOpen').addEventListener('click', () => {
    copyText(cleanReplyText(textarea.value));
    persistLeadPatch(lead.id, { savedDraft: textarea.value });
    updateLeadStatus(lead.id, 'replied', { advanceNext: true });
    showToast('Copied, marked replied & moved to next.');
  });

  pane.querySelectorAll('[data-snooze-days]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const days = Number(btn.dataset.snoozeDays);
      const until = new Date(Date.now() + days * 86400 * 1000).toISOString();
      await persistLeadPatch(lead.id, { snoozedUntil: until, followUpAt: until });
      showToast(`Snoozed for ${days} days.`);
      renderAll();
    });
  });

  document.getElementById('followUpDateInput')?.addEventListener('change', async e => {
    const val = e.target.value ? new Date(`${e.target.value}T09:00:00`).toISOString() : null;
    await persistLeadPatch(lead.id, { followUpAt: val });
    showToast(val ? `Follow-up set for ${e.target.value}.` : 'Follow-up cleared.');
    renderAll();
  });

  document.getElementById('btnClearReminder')?.addEventListener('click', async () => {
    await persistLeadPatch(lead.id, { followUpAt: null, snoozedUntil: null });
    showToast('Reminder cleared.');
    renderAll();
  });

  pane.querySelectorAll('[data-rewrite]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.rewrite;
      const current = textarea.value;
      state.previousDraftBackup[lead.id] = current;
      btn.disabled = true;
      try {
        const res = await fetch('/api/generate-reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ leadId: lead.id, rewriteMode: mode, currentDraft: current })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          showNotice('error', data.error || 'Rewrite failed.');
          return;
        }
        const rewritten = cleanReplyText(data.draftReply || current);
        state.draftEdits[`${lead.id}:${state.selectedTone}`] = rewritten;
        lead.savedDraft = rewritten;
        await persistLeadPatch(lead.id, { savedDraft: rewritten });
        showToast(`Rewrote (${mode}).`);
        renderDetail();
      } catch (err) {
        showNotice('error', `Rewrite failed: ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  document.getElementById('btnUndoRewrite')?.addEventListener('click', async () => {
    const prev = state.previousDraftBackup[lead.id];
    if (!prev) return;
    delete state.previousDraftBackup[lead.id];
    state.draftEdits[`${lead.id}:${state.selectedTone}`] = prev;
    lead.savedDraft = prev;
    await persistLeadPatch(lead.id, { savedDraft: prev });
    showToast('Restored previous draft.');
    renderDetail();
  });

  document.getElementById('btnMarkReplied').addEventListener('click', () => updateLeadStatus(lead.id, 'replied'));
  document.getElementById('btnBookmark').addEventListener('click', () => updateLeadStatus(lead.id, 'bookmarked'));
  document.getElementById('btnDismiss').addEventListener('click', () => updateLeadStatus(lead.id, 'ignored'));

  document.getElementById('btnRegenerate').addEventListener('click', async () => {
    const regenBtn = document.getElementById('btnRegenerate');
    const instr = document.getElementById('regenInstruction').value.trim();
    const toneLabel = state.selectedTone === 'founder'
      ? 'Casual Founder'
      : state.selectedTone === 'checklist'
      ? 'Concise Actionable Checklist'
      : 'Balanced Helpful Expert';

    state.previousDraftBackup[lead.id] = textarea.value;
    regenBtn.disabled = true;
    regenBtn.textContent = 'Generating...';
    try {
      const res = await fetch('/api/generate-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId: lead.id,
          tone: toneLabel,
          noLink: state.noLinkMode,
          currentDraft: textarea.value,
          customInstructions: instr || undefined
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showNotice('error', `Reply regeneration failed: ${data.error || `HTTP ${res.status}`}`);
        return;
      }
      const clean = applyLinkModes(data.draftReply, lead);
      state.draftEdits[`${lead.id}:${state.selectedTone}`] = clean;
      lead.savedDraft = clean;
      textarea.value = clean;
      charCount.textContent = `${clean.length} chars`;
      await persistLeadPatch(lead.id, { savedDraft: clean });
      if (data.warnings?.length) {
        showNotice('warn', data.warnings[0]);
      } else {
        showToast(`Updated reply via ${data.engine || 'AI'}.`);
      }
    } catch (err) {
      showNotice('error', `Reply regeneration failed: ${err.message}`);
    } finally {
      regenBtn.disabled = false;
      regenBtn.textContent = 'Regenerate';
    }
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

async function persistLeadPatch(leadId, patch) {
  const lead = state.leads.find(l => l.id === leadId || l.redditPostId === leadId);
  if (lead) {
    Object.assign(lead, patch);
    saveLocalCache(state.leads);
    syncLeadToFirestore(lead);
  }
  try {
    await fetch(`/api/leads/${encodeURIComponent(leadId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
  } catch {
    // Offline fallback persists in localStorage
  }
}

async function updateLeadStatus(leadId, targetStatus, opts = {}) {
  const idx = state.leads.findIndex(l => l.id === leadId || l.redditPostId === leadId);
  if (idx === -1) return;

  const current = state.leads[idx].status || 'new';
  const next = opts.advanceNext ? targetStatus : (current === targetStatus ? 'new' : targetStatus);
  const patch = { status: next };
  if (next === 'replied') {
    patch.repliedAt = new Date().toISOString();
    if (!state.leads[idx].outcome || state.leads[idx].outcome === 'none') {
      patch.outcome = 'replied';
    }
  }
  Object.assign(state.leads[idx], patch);
  saveLocalCache(state.leads);

  if (!opts.advanceNext) {
    const label = next === 'replied' ? 'Marked as replied.'
      : next === 'bookmarked' ? 'Saved thread.'
      : next === 'ignored' ? 'Dismissed thread.'
      : 'Moved back to New.';
    showToast(label);
  }

  const prevIdx = state.filtered.findIndex(l => l.id === leadId);
  const nextCandidate = prevIdx !== -1 && prevIdx < state.filtered.length - 1
    ? state.filtered[prevIdx + 1]?.id
    : null;
  renderAll();
  if (opts.advanceNext && nextCandidate && state.filtered.some(l => l.id === nextCandidate)) {
    state.selectedLeadId = nextCandidate;
    renderQueue();
    renderDetail();
  } else if (prevIdx !== -1 && state.filtered.length > 0 && !state.filtered.some(l => l.id === state.selectedLeadId)) {
    state.selectedLeadId = state.filtered[Math.min(prevIdx, state.filtered.length - 1)].id;
    renderQueue();
    renderDetail();
  }

  await persistLeadPatch(leadId, patch);
  fetchStats();
}

async function updateLeadOutcome(leadId, outcome) {
  const lead = state.leads.find(l => l.id === leadId || l.redditPostId === leadId);
  if (!lead) return;
  const patch = { outcome };
  if (outcome === 'not_a_fit') {
    patch.status = 'ignored';
    patch.followUpAt = null;
    patch.snoozedUntil = null;
  } else if (outcome !== 'none' && (lead.status || 'new') === 'new') {
    patch.status = 'replied';
    patch.repliedAt = new Date().toISOString();
  }
  Object.assign(lead, patch);
  showToast(outcome === 'not_a_fit' ? 'Dismissed & saved feedback for future scans.' : `Outcome updated: ${outcome}.`);
  renderAll();
  await persistLeadPatch(leadId, patch);
  fetchStats();
}

async function saveWorkspaceSettings(patch) {
  try {
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    if (res.ok) {
      const data = await res.json();
      if (data.settings) {
        state.settings = data.settings;
        syncSettingsToFirestore(data.settings);
        renderAll();
        return;
      }
    }
  } catch {
    // Offline fallback
  }
  state.settings = { ...state.settings, ...patch };
  syncSettingsToFirestore(state.settings);
  renderAll();
}

function renderVenturesView() {
  const body = document.getElementById('venturesTableBody');
  if (!body) return;

  const pinned = new Set(state.settings.pinnedProjectIds || []);
  const paused = new Set(state.settings.pausedProjectIds || []);
  const byParent = {};
  let repliedAll = 0;
  let dmAll = 0;
  let signupAll = 0;

  for (const l of state.leads) {
    const pid = getParentId(l.matchedProjectId);
    if (!byParent[pid]) {
      byParent[pid] = { total: 0, unread: 0, replied: 0, dm: 0, signup: 0, latestUtc: 0 };
    }
    byParent[pid].total += 1;
    if ((l.status || 'new') === 'new') byParent[pid].unread += 1;
    if (l.status === 'replied' || ['replied', 'dm', 'signup'].includes(l.outcome)) {
      byParent[pid].replied += 1;
      repliedAll += 1;
    }
    if (l.outcome === 'dm') {
      byParent[pid].dm += 1;
      dmAll += 1;
    }
    if (l.outcome === 'signup') {
      byParent[pid].signup += 1;
      signupAll += 1;
    }
    if ((l.createdUtc || 0) > byParent[pid].latestUtc) byParent[pid].latestUtc = l.createdUtc;
  }

  const grouped = getGroupedVentures();
  const isGroupPinned = g => g.memberIds.some(id => pinned.has(id));
  const isGroupPaused = g => g.memberIds.every(id => paused.has(id));

  const pinnedCount = grouped.filter(isGroupPinned).length;
  const activeCount = grouped.filter(g => !isGroupPaused(g)).length;
  document.getElementById('vStatCount').textContent = `${pinnedCount} / ${activeCount}`;
  document.getElementById('vStatTotal').textContent = state.leads.length;
  document.getElementById('vStatReplied').textContent = repliedAll;
  document.getElementById('vStatConversions').textContent = `${dmAll} / ${signupAll}`;

  body.innerHTML = grouped.map(g => {
    const m = byParent[g.id] || { total: 0, unread: 0, replied: 0, dm: 0, signup: 0, latestUtc: 0 };
    const subs = (g.targetSubreddits || []).slice(0, 3).map(s => `r/${s}`).join(', ');
    const moreSubs = (g.targetSubreddits || []).length > 3 ? ` +${g.targetSubreddits.length - 3}` : '';
    const isPinned = isGroupPinned(g);
    const isPaused = isGroupPaused(g);
    const moduleHint = g.moduleNames.length > 1
      ? `<div style="font-size: 11.5px; color: var(--text-muted); margin-top: 2px;">${escapeHtml(g.moduleNames.join(' · '))}</div>`
      : '';
    return `
      <tr class="${isPaused ? 'row-muted' : ''}">
        <td>
          <button class="venture-name-btn" data-open-proj="${escapeHtml(g.id)}">${escapeHtml(g.name)}</button>
          ${moduleHint}
        </td>
        <td style="white-space: nowrap;">
          <button class="btn btn-ghost btn-sm" data-pin-proj="${escapeHtml(g.id)}">${isPinned ? 'Pinned' : 'Pin'}</button>
          <button class="btn btn-ghost btn-sm" data-pause-proj="${escapeHtml(g.id)}">${isPaused ? 'Resume' : 'Pause'}</button>
        </td>
        <td class="subs-cell" title="${escapeHtml((g.targetSubreddits || []).map(s => 'r/' + s).join(', '))}">${escapeHtml((subs || '—') + moreSubs)}</td>
        <td class="num" style="${m.unread > 0 ? 'color: #34D399;' : ''}">${m.unread}</td>
        <td class="num">${m.replied}</td>
        <td class="num">${m.dm} / ${m.signup}</td>
        <td class="num">${m.latestUtc ? formatRelative(m.latestUtc) : '—'}</td>
        <td class="num">
          <button class="btn btn-secondary btn-sm" data-scan-proj="${escapeHtml(g.id)}" ${state.isScanning ? 'disabled' : ''}>Scan</button>
        </td>
      </tr>
    `;
  }).join('');

  const mutedInput = document.getElementById('mutedSubsInput');
  if (mutedInput && document.activeElement !== mutedInput) {
    mutedInput.value = (state.settings.mutedSubreddits || []).join(', ');
  }
  const mutedAuthorsInput = document.getElementById('mutedAuthorsInput');
  if (mutedAuthorsInput && document.activeElement !== mutedAuthorsInput) {
    mutedAuthorsInput.value = (state.settings.mutedAuthors || []).join(', ');
  }
  const mutedKwInput = document.getElementById('mutedKeywordsInput');
  if (mutedKwInput && document.activeElement !== mutedKwInput) {
    mutedKwInput.value = (state.settings.mutedKeywords || []).join(', ');
  }
  const limitInput = document.getElementById('dailyLimitInput');
  if (limitInput && document.activeElement !== limitInput) {
    limitInput.value = String(state.settings.dailyReplyLimitPerSub || 2);
  }
  const maxAgeInput = document.getElementById('maxAgeDaysInput');
  if (maxAgeInput && document.activeElement !== maxAgeInput) {
    maxAgeInput.value = String(state.settings.maxLeadAgeDays ?? 14);
  }
  const digestChk = document.getElementById('dailyDigestEnabled');
  if (digestChk) digestChk.checked = Boolean(state.settings.dailyDigestEnabled);
  const digestHr = document.getElementById('dailyDigestHour');
  if (digestHr && document.activeElement !== digestHr) {
    digestHr.value = String(state.settings.dailyDigestHour ?? 9);
  }

  body.querySelectorAll('[data-open-proj]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.projectId = btn.dataset.openProj;
      state.queue = 'all';
      state.view = 'inbox';
      state.selectedLeadId = null;
      renderAll();
    });
  });
  body.querySelectorAll('[data-scan-proj]').forEach(btn => {
    btn.addEventListener('click', () => runScan(btn.dataset.scanProj));
  });
  body.querySelectorAll('[data-pin-proj]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const parentId = btn.dataset.pinProj;
      const members = getMemberProjectIds(parentId);
      const set = new Set(state.settings.pinnedProjectIds || []);
      const currentlyPinned = members.some(id => set.has(id));
      members.forEach(id => (currentlyPinned ? set.delete(id) : set.add(id)));
      await saveWorkspaceSettings({ pinnedProjectIds: Array.from(set) });
      showToast(!currentlyPinned ? `Pinned ${getCleanVentureName(parentId)} as focus venture.` : `Unpinned ${getCleanVentureName(parentId)}.`);
    });
  });
  body.querySelectorAll('[data-pause-proj]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const parentId = btn.dataset.pauseProj;
      const members = getMemberProjectIds(parentId);
      const set = new Set(state.settings.pausedProjectIds || []);
      const currentlyPaused = members.every(id => set.has(id));
      members.forEach(id => (currentlyPaused ? set.delete(id) : set.add(id)));
      await saveWorkspaceSettings({ pausedProjectIds: Array.from(set) });
      showToast(!currentlyPaused ? `Paused ${getCleanVentureName(parentId)} in auto-scans.` : `Resumed ${getCleanVentureName(parentId)} in auto-scans.`);
    });
  });
}

function renderScansView() {
  const s = state.stats;
  const summary = s?.lastScanSummary || null;

  document.getElementById('sLastScan').textContent = s?.lastScanTime ? formatIsoRelative(s.lastScanTime) : 'Never';
  document.getElementById('sScanned').textContent = summary ? summary.scannedCount : 0;
  document.getElementById('sAdded').textContent = summary ? summary.newLeadsAdded : 0;
  document.getElementById('sSchedule').textContent = s?.autoScanEnabled
    ? `${s.autoScanIntervalMinutes}m`
    : 'Off';

  const cfgBody = document.getElementById('scanConfigBody');
  const formatProvider = p => {
    if (!p) return '—';
    if (p.status === 'not_configured') return 'not configured';
    if (p.status === 'ready') return 'ready';
    return p.lastError ? `paused (${p.lastError})` : 'paused';
  };
  const providers = s?.aiProviders;
  const adapters = Array.isArray(s?.socialAdapters) ? s.socialAdapters : [];
  const hnAd = adapters.find(a => a.platform === 'hn');
  const ghAd = adapters.find(a => a.platform === 'github');
  const xAd = adapters.find(a => a.platform === 'x');
  const igAd = adapters.find(a => a.platform === 'instagram');
  const wh = s?.webhooks;
  const cursorCount = s?.subredditCursors ? Object.keys(s.subredditCursors).length : 0;
  const whLabel = wh
    ? [wh.discord ? 'Discord ready' : null, wh.slack ? 'Slack ready' : null].filter(Boolean).join(', ') || 'not configured (set DISCORD_WEBHOOK_URL or SLACK_WEBHOOK_URL)'
    : '—';

  const rows = [
    ['Discovery Sources', s?.configuredSources?.join(', ') || (state.backendOnline ? 'None' : 'Offline (static mode)')],
    ['Subreddit Rotation', `${cursorCount} venture cursor${cursorCount === 1 ? '' : 's'} active (round-robin)`],
    ['Hacker News Adapter', hnAd ? `${hnAd.status} · ${hnAd.method}` : '—'],
    ['GitHub Issues Adapter', ghAd ? `${ghAd.status} · ${ghAd.method}` : '—'],
    ['X (Twitter) Adapter', xAd ? `${xAd.status} · ${xAd.method}` : '—'],
    ['Instagram Adapter', igAd ? `${igAd.status} · ${igAd.method}` : '—'],
    ['Webhook Alerts', `${whLabel}${wh ? ` · threshold ≥ ${wh.minScore}` : ''}`],
    ['Sources Used (Last Run)', summary?.sourcesUsed?.join(', ') || '—'],
    ['Scoring Mode', summary?.classificationModes?.join(', ') || (s?.aiConfigured ? 'AI configured' : 'Heuristic fallback')],
    ['Gemini Provider', formatProvider(providers?.gemini)],
    ['OpenRouter Provider', formatProvider(providers?.openrouter)],
    ['LLM Hub Provider', formatProvider(providers?.llmHub)],
    ['Newest Post Stored', s?.analytics?.newestPostAt ? `${formatIsoRelative(s.analytics.newestPostAt)} (${new Date(s.analytics.newestPostAt).toLocaleString()})` : '—'],
    ['Next Scheduled Scan', s?.nextScheduledScanAt ? new Date(s.nextScheduledScanAt).toLocaleString() : '—'],
    ['Cloud Sync', state.cloudUser ? `Connected (${state.cloudUser.email})` : 'Local mode (sign in from sidebar to sync to Firestore)']
  ];
  cfgBody.innerHTML = rows.map(([k, v]) => `
    <tr>
      <td style="color: var(--text-primary); font-weight: 500; width: 240px;">${escapeHtml(k)}</td>
      <td class="mono" style="font-size: 12.5px;">${escapeHtml(String(v))}</td>
    </tr>
  `).join('');

  const errList = document.getElementById('scanErrorsList');
  const items = [];
  for (const e of (summary?.errors || [])) {
    items.push(`<div class="log-item"><span class="err-text">${escapeHtml(e.subreddit)} · ${escapeHtml(e.source)}${e.status ? ` (${e.status})` : ''}: ${escapeHtml(e.message)}</span><span class="mono" style="color: var(--text-muted);">Source</span></div>`);
  }
  for (const a of (summary?.aiErrors || [])) {
    items.push(`<div class="log-item"><span class="warn-text">${escapeHtml(a)}</span><span class="mono" style="color: var(--text-muted);">Scoring</span></div>`);
  }
  errList.innerHTML = items.length > 0
    ? items.join('')
    : `<div class="log-item"><span style="color: var(--text-muted);">No errors or warnings recorded in the last scan.</span></div>`;
}

async function runScan(projectId) {
  if (state.isScanning) return;
  state.isScanning = true;
  renderTopbar();
  renderVenturesView();
  const isAll = !projectId || projectId === 'all';
  const targetIds = isAll ? [undefined] : getMemberProjectIds(projectId);
  const displayLabel = isAll
    ? ' (rotated active subreddits)'
    : ` for ${getCleanVentureName(projectId)}${targetIds.length > 1 ? ` (${targetIds.length} modules)` : ''}`;
  showNotice('info', `Scanning live sources${displayLabel}...`);

  try {
    let scannedCount = 0;
    let newLeadsAdded = 0;
    let alertsSent = 0;
    const sourcesSet = new Set();
    const modesSet = new Set();
    const errors = [];
    const warnings = [];
    let okCount = 0;

    for (const targetId of targetIds) {
      const res = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: targetId })
      });
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) {
        showNotice('error', 'Live scanning backend is unreachable.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (Array.isArray(data.errors) && data.errors.length > 0) {
          errors.push(...data.errors);
        } else {
          errors.push({ subreddit: targetId || 'all', source: 'scan', message: data.message || data.error || `HTTP ${res.status}` });
        }
        continue;
      }
      okCount++;
      scannedCount += Number(data.scannedCount || 0);
      newLeadsAdded += Number(data.newLeadsAdded || 0);
      alertsSent += Number(data.alertsSent || 0);
      (data.sourcesUsed || []).forEach(s => sourcesSet.add(s));
      (data.classificationModes || []).forEach(m => modesSet.add(m));
      if (Array.isArray(data.errors)) errors.push(...data.errors);
      if (Array.isArray(data.warnings)) warnings.push(...data.warnings);
    }

    if (okCount === 0) {
      const detail = errors.slice(0, 2).map(e => `${e.subreddit} (${e.source}): ${e.message}`).join(' · ') || 'Unknown error';
      showNotice('error', `Scan failed: ${detail}`);
      return;
    }

    const sources = Array.from(sourcesSet).join(', ') || 'none';
    const modes = Array.from(modesSet).join(', ') || 'heuristic';
    const alertNote = alertsSent ? ` · ${alertsSent} alert${alertsSent === 1 ? '' : 's'} sent` : '';
    const summary = `Scanned ${scannedCount} posts via ${sources} · Added ${newLeadsAdded} new lead${newLeadsAdded === 1 ? '' : 's'} · Scoring: ${modes}${alertNote}`;
    if (errors.length > 0 || warnings.length > 0) {
      showNotice('warn', `${summary}. Check Scan History for warnings.`);
    } else {
      showNotice('info', summary);
    }
    showToast(`Added ${newLeadsAdded} new lead${newLeadsAdded === 1 ? '' : 's'}.`);
    await Promise.all([fetchLeads(), fetchStats()]);
  } catch (err) {
    showNotice('error', `Scan failed: ${err.message}`);
  } finally {
    state.isScanning = false;
    renderAll();
  }
}

function exportCsv() {
  const headers = ['ID', 'Platform', 'Venture', 'Intent Score', 'Opportunity Score', 'Urgency', 'Channel', 'Author', 'Title', 'Status', 'Outcome', 'Notes', 'URL', 'Created At'];
  const rows = state.leads.map(l => [
    l.id,
    l.platform || 'reddit',
    l.matchedProjectName,
    l.leadScore,
    l.opportunityScore || 0,
    l.urgency,
    getPlatformLabel(l),
    l.author,
    l.title,
    l.status || 'new',
    l.outcome || 'none',
    l.notes || '',
    getValidThreadUrl(l),
    l.createdUtc ? new Date(l.createdUtc * 1000).toISOString() : l.discoveredAt
  ].map(v => {
    let s = String(v ?? '').replace(/"/g, '""');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s}"`;
  }).join(','));

  const blob = new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `leads_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('CSV exported.');
}

function bindEvents() {
  document.querySelectorAll('.nav-link').forEach(btn => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      renderAll();
    });
  });

  document.getElementById('brandLink').addEventListener('click', e => {
    e.preventDefault();
    state.view = 'inbox';
    renderAll();
  });

  document.querySelectorAll('[data-queue]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.queue = btn.dataset.queue;
      state.selectedLeadId = null;
      renderAll();
    });
  });

  document.querySelector('[data-project="all"]').addEventListener('click', () => {
    state.projectId = 'all';
    state.selectedLeadId = null;
    renderAll();
  });

  document.getElementById('btnToggleAllVentures')?.addEventListener('click', () => {
    state.showAllVentures = !state.showAllVentures;
    renderSidebar();
  });

  let searchTimer;
  document.getElementById('searchInput').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value;
      computeFilteredLeads();
      renderQueue();
      renderDetail();
    }, 180);
  });

  document.getElementById('platformFilter').addEventListener('change', e => {
    state.platform = e.target.value;
    computeFilteredLeads();
    renderQueue();
    renderDetail();
  });

  document.getElementById('scoreFilter').addEventListener('change', e => {
    state.minScore = Number(e.target.value);
    computeFilteredLeads();
    renderQueue();
    renderDetail();
  });

  document.getElementById('sortSelect').addEventListener('change', e => {
    state.sortBy = e.target.value;
    computeFilteredLeads();
    renderQueue();
    renderDetail();
  });

  document.getElementById('btnToggleBulk')?.addEventListener('click', () => {
    state.bulkMode = !state.bulkMode;
    if (!state.bulkMode) state.selectedIds.clear();
    renderQueue();
  });

  document.getElementById('btnBulkDismissSelected')?.addEventListener('click', async () => {
    const ids = Array.from(state.selectedIds);
    if (ids.length === 0) return;
    await runBulkAction({ action: 'dismiss', leadIds: ids });
  });

  document.getElementById('btnBulkDismissLow')?.addEventListener('click', async () => {
    await runBulkAction({ action: 'dismiss', belowScore: 70 });
  });

  document.getElementById('btnBulkDismissStale')?.addEventListener('click', async () => {
    const days = Math.max(1, Number(state.settings.maxLeadAgeDays || 14));
    await runBulkAction({ action: 'dismiss', olderThanDays: days });
  });

  document.getElementById('btnAcceptMuteSuggestion')?.addEventListener('click', async () => {
    const top = getTopMuteSuggestion();
    if (!top) return;
    if (top.kind === 'sub') {
      const next = Array.from(new Set([...(state.settings.mutedSubreddits || []), top.value]));
      await saveWorkspaceSettings({ mutedSubreddits: next });
      showToast(`Muted r/${top.value}.`);
    } else if (top.kind === 'author') {
      const next = Array.from(new Set([...(state.settings.mutedAuthors || []), top.value]));
      await saveWorkspaceSettings({ mutedAuthors: next });
      showToast(`Muted u/${top.value}.`);
    } else {
      const next = Array.from(new Set([...(state.settings.mutedKeywords || []), top.value]));
      await saveWorkspaceSettings({ mutedKeywords: next });
      showToast(`Auto-skipping "${top.value}".`);
    }
    await fetchStats();
    renderAll();
  });

  document.getElementById('btnSkipMuteSuggestion')?.addEventListener('click', async () => {
    const top = getTopMuteSuggestion();
    if (!top) return;
    const next = Array.from(new Set([...(state.settings.dismissedSuggestions || []), top.key]));
    await saveWorkspaceSettings({ dismissedSuggestions: next });
    await fetchStats();
    renderAll();
  });

  document.getElementById('btnSaveSettings').addEventListener('click', async () => {
    const parseList = (id, stripPrefix) => (document.getElementById(id)?.value || '')
      .split(',')
      .map(s => (stripPrefix ? s.replace(stripPrefix, '') : s).trim().toLowerCase())
      .filter(Boolean);

    const mutedSubreddits = parseList('mutedSubsInput', /^r\//i);
    const mutedAuthors = parseList('mutedAuthorsInput', /^[u@]\//i);
    const mutedKeywords = parseList('mutedKeywordsInput', null).filter(s => s.length >= 3);
    const dailyReplyLimitPerSub = Math.max(1, Math.min(10, Number(document.getElementById('dailyLimitInput').value) || 2));
    const maxLeadAgeDays = Math.max(0, Math.min(90, Number(document.getElementById('maxAgeDaysInput').value) || 0));
    const dailyDigestEnabled = Boolean(document.getElementById('dailyDigestEnabled')?.checked);
    const dailyDigestHour = Math.max(0, Math.min(23, Number(document.getElementById('dailyDigestHour')?.value) || 0));

    await saveWorkspaceSettings({
      mutedSubreddits,
      mutedAuthors,
      mutedKeywords,
      dailyReplyLimitPerSub,
      maxLeadAgeDays,
      dailyDigestEnabled,
      dailyDigestHour
    });
    showToast('Workspace rules saved.');
  });

  const handleSendDigest = async btn => {
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const res = await fetch('/api/digest/send', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showNotice('warn', data.error || 'Could not send daily digest.');
      } else {
        showToast(`Sent top ${data.sentCount} digest to ${(data.channels || []).join(', ')}.`);
      }
    } catch (err) {
      showNotice('error', `Digest failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  };

  document.getElementById('btnSendDigestNow')?.addEventListener('click', e => handleSendDigest(e.currentTarget));
  document.getElementById('btnSendDigestTop')?.addEventListener('click', e => handleSendDigest(e.currentTarget));

  document.getElementById('btnTestWebhook').addEventListener('click', async () => {
    const btn = document.getElementById('btnTestWebhook');
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const res = await fetch('/api/webhooks/test', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showNotice('warn', data.error || 'No webhook configured.');
      } else {
        showToast(`Test alert sent to ${(data.channels || []).join(', ')}.`);
      }
    } catch (err) {
      showNotice('error', `Webhook test failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send Test Alert';
    }
  });

  document.getElementById('btnRunScan').addEventListener('click', () => runScan(state.projectId));
  document.getElementById('btnScanAllVentures').addEventListener('click', () => runScan('all'));
  document.getElementById('btnRunFullScan').addEventListener('click', () => runScan('all'));
  document.getElementById('btnExportCsv').addEventListener('click', exportCsv);
  document.getElementById('btnDismissNotice').addEventListener('click', hideNotice);

  document.addEventListener('keydown', e => {
    if (state.view !== 'inbox') return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) return;

    const idx = state.filtered.findIndex(l => l.id === state.selectedLeadId);
    if (e.key === 'j' && idx < state.filtered.length - 1) {
      state.selectedLeadId = state.filtered[idx + 1].id;
      state.selectedTone = 'balanced';
      renderQueue();
      renderDetail();
    } else if (e.key === 'k' && idx > 0) {
      state.selectedLeadId = state.filtered[idx - 1].id;
      state.selectedTone = 'balanced';
      renderQueue();
      renderDetail();
    } else if (e.key === 'r' && state.selectedLeadId) {
      updateLeadStatus(state.selectedLeadId, 'replied');
    } else if (e.key === 'b' && state.selectedLeadId) {
      updateLeadStatus(state.selectedLeadId, 'bookmarked');
    } else if (e.key === 'd' && state.selectedLeadId) {
      updateLeadStatus(state.selectedLeadId, 'ignored');
    } else if (e.key === 'c' && state.selectedLeadId) {
      const ta = document.getElementById('replyTextarea');
      if (ta) {
        copyText(cleanReplyText(ta.value));
        showToast('Reply copied to clipboard.');
      }
    } else if (e.key === 's' && state.selectedLeadId) {
      const until = new Date(Date.now() + 2 * 86400 * 1000).toISOString();
      persistLeadPatch(state.selectedLeadId, { snoozedUntil: until, followUpAt: until }).then(() => {
        showToast('Snoozed for 2 days.');
        renderAll();
      });
    }
  });
}

async function runBulkAction(payload) {
  try {
    const res = await fetch('/api/leads/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      showNotice('error', data.error || 'Bulk action failed.');
      return;
    }
    state.selectedIds.clear();
    showToast(`Updated ${data.updatedCount} lead${data.updatedCount === 1 ? '' : 's'}.`);
    await Promise.all([fetchLeads(), fetchStats()]);
    renderAll();
  } catch (err) {
    showNotice('error', `Bulk action failed: ${err.message}`);
  }
}

function initLayoutControls() {
  const KEY = 'lead_sentinel_layout_v1';
  const DEFAULTS = { sidebarW: 224, queueW: 360, uiScale: 100 };
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

  let prefs = { ...DEFAULTS };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (saved && typeof saved === 'object') {
      if (Number.isFinite(Number(saved.sidebarW))) prefs.sidebarW = clamp(Number(saved.sidebarW), 160, 340);
      if (Number.isFinite(Number(saved.queueW))) prefs.queueW = clamp(Number(saved.queueW), 240, 560);
      if (Number.isFinite(Number(saved.uiScale))) prefs.uiScale = clamp(Number(saved.uiScale), 85, 120);
    }
  } catch {
    // Ignore storage errors
  }

  const root = document.documentElement;
  const sScale = document.getElementById('sliderUiScale');
  const sSide = document.getElementById('sliderSidebarW');
  const sQueue = document.getElementById('sliderQueueW');
  const lScale = document.getElementById('lblUiScale');
  const lSide = document.getElementById('lblSidebarW');
  const lQueue = document.getElementById('lblQueueW');

  const applyPrefs = () => {
    root.style.setProperty('--sidebar-w', `${prefs.sidebarW}px`);
    root.style.setProperty('--queue-w', `${prefs.queueW}px`);
    root.style.setProperty('--ui-scale', String(prefs.uiScale / 100));
    if (sScale) sScale.value = String(prefs.uiScale);
    if (sSide) sSide.value = String(prefs.sidebarW);
    if (sQueue) sQueue.value = String(prefs.queueW);
    if (lScale) lScale.textContent = `${prefs.uiScale}%`;
    if (lSide) lSide.textContent = `${prefs.sidebarW}px`;
    if (lQueue) lQueue.textContent = `${prefs.queueW}px`;
  };

  const persistPrefs = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      // Ignore quota errors
    }
  };

  applyPrefs();

  const toggleBtn = document.getElementById('btnToggleLayout');
  const popover = document.getElementById('layoutPopover');
  toggleBtn?.addEventListener('click', e => {
    e.stopPropagation();
    popover?.classList.toggle('show');
  });
  document.addEventListener('click', e => {
    if (popover && popover.classList.contains('show') && !popover.contains(e.target) && e.target !== toggleBtn) {
      popover.classList.remove('show');
    }
  });

  sScale?.addEventListener('input', e => {
    prefs.uiScale = clamp(Number(e.target.value), 85, 120);
    applyPrefs();
    persistPrefs();
  });
  sSide?.addEventListener('input', e => {
    prefs.sidebarW = clamp(Number(e.target.value), 160, 340);
    applyPrefs();
    persistPrefs();
  });
  sQueue?.addEventListener('input', e => {
    prefs.queueW = clamp(Number(e.target.value), 240, 560);
    applyPrefs();
    persistPrefs();
  });
  document.getElementById('btnResetLayout')?.addEventListener('click', () => {
    prefs = { ...DEFAULTS };
    applyPrefs();
    persistPrefs();
    showToast('Layout reset.');
  });

  // Pointer-based drag resizers for desktop panes
  const layoutEl = document.getElementById('inboxLayout');
  const bindResizer = (el, getStart, onMove, onReset) => {
    if (!el || !layoutEl) return;
    el.addEventListener('dblclick', () => {
      onReset();
      applyPrefs();
      persistPrefs();
    });
    el.addEventListener('pointerdown', e => {
      if (window.innerWidth <= 900) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startVal = getStart();
      el.classList.add('dragging');
      layoutEl.classList.add('is-resizing');

      const handleMove = ev => {
        onMove(startVal + (ev.clientX - startX));
        applyPrefs();
      };
      const handleUp = () => {
        el.classList.remove('dragging');
        layoutEl.classList.remove('is-resizing');
        el.removeEventListener('pointermove', handleMove);
        el.removeEventListener('pointerup', handleUp);
        el.removeEventListener('pointercancel', handleUp);
        persistPrefs();
      };
      el.addEventListener('pointermove', handleMove);
      el.addEventListener('pointerup', handleUp);
      el.addEventListener('pointercancel', handleUp);
    });
  };

  bindResizer(
    document.getElementById('resizerSidebar'),
    () => prefs.sidebarW,
    val => { prefs.sidebarW = clamp(Math.round(val), 160, 340); },
    () => { prefs.sidebarW = DEFAULTS.sidebarW; }
  );
  bindResizer(
    document.getElementById('resizerQueue'),
    () => prefs.queueW,
    val => {
      const maxForViewport = Math.max(260, Math.min(560, window.innerWidth - prefs.sidebarW - 260));
      prefs.queueW = clamp(Math.round(val), 240, maxForViewport);
    },
    () => { prefs.queueW = DEFAULTS.queueW; }
  );

  // Responsive slide-over sidebar drawer for mobile / narrow viewports
  const menuBtn = document.getElementById('btnMobileSidebar');
  const backdrop = document.getElementById('drawerBackdrop');
  const sidebarEl = document.getElementById('sidebarPane');
  const closeDrawer = () => {
    layoutEl?.classList.remove('mobile-sidebar-open');
    backdrop?.classList.remove('show');
  };
  menuBtn?.addEventListener('click', () => {
    if (state.view !== 'inbox') {
      state.view = 'inbox';
      renderTopbar();
    }
    const willOpen = !layoutEl?.classList.contains('mobile-sidebar-open');
    layoutEl?.classList.toggle('mobile-sidebar-open', willOpen);
    backdrop?.classList.toggle('show', willOpen);
  });
  backdrop?.addEventListener('click', closeDrawer);
  sidebarEl?.addEventListener('click', e => {
    if (window.innerWidth <= 900 && e.target.closest('[data-queue], [data-project]')) {
      closeDrawer();
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeDrawer();
      popover?.classList.remove('show');
    }
  });
}

initLayoutControls();
bindEvents();
initAuth();
