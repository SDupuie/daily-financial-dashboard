const SCHEDULED_WINDOW_NAMES = new Set(['morning', 'afternoon']);
const { chicagoDateParts, isIsoDate, isIsoDateTime, zonedTimeToUtc } = require('./calendar_contract');
const { yahooReutersArticleUrl } = require('./news_sources');

const NEWS_COVERAGE_REASON = 'insufficient_qualifying_fresh_coverage';
const NEWS_COVERAGE_POLICIES = Object.freeze({
  stories: Object.freeze({ label: 'stories', minimum: 9, maximum: 18 }),
  cryptoNotes: Object.freeze({ label: 'crypto.notes', minimum: 9, maximum: 15 }),
  futuresStories: Object.freeze({ label: 'futuresModule.stories', minimum: 3, maximum: 3 })
});
const MONDAY_MORNING_NEWS_START_MINUTES = 7 * 60 + 45;
const MONDAY_MORNING_NEWS_END_MINUTES = 9 * 60;

function chicagoIsoDate(date) {
  return chicagoDateParts(date).isoDate;
}

function allowedNewsDates(now = new Date()) {
  const current = chicagoDateParts(now);
  const allowed = new Set([current.isoDate, chicagoIsoDate(new Date(now.getTime() - 86400000))]);
  // During the Monday-morning time window, include Saturday so the normal
  // two-date rule does not discard still-relevant weekend coverage before review.
  if (current.weekday === 'Mon'
    && current.clockMinutes >= MONDAY_MORNING_NEWS_START_MINUTES
    && current.clockMinutes <= MONDAY_MORNING_NEWS_END_MINUTES) {
    allowed.add(chicagoIsoDate(new Date(now.getTime() - 2 * 86400000)));
  }
  return allowed;
}

function sharedFuturesDate(futures, field) {
  const dates = (Array.isArray(futures) ? futures : [])
    .filter((future) => future?.availability?.status !== 'unavailable')
    .map((future) => String(future?.raw?.[field] || '').trim());
  if (!dates.length || dates.some((date) => !isIsoDate(date))) return '';
  return new Set(dates).size === 1 ? dates[0] : '';
}

function sharedFuturesSessionDate(futures) {
  return sharedFuturesDate(futures, 'sessionDate');
}

function addIsoDays(isoDate, days) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isoDateRange(startDate, endDate) {
  if (!isIsoDate(startDate) || !isIsoDate(endDate) || startDate > endDate) return [];
  const dates = [];
  for (let date = startDate; date <= endDate; date = addIsoDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

function futuresStoryPublicationWindow(sectionTitle, editionId, now, futures) {
  const runAt = isIsoDateTime(editionId) ? new Date(editionId) : now;
  if (sectionTitle === 'Pre-Market Futures') {
    const runDate = chicagoDateParts(runAt).isoDate;
    const startDate = addIsoDays(runDate, -1);
    const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
    const start = zonedTimeToUtc({ year: startYear, month: startMonth, day: startDay, hour: 17, minute: 0 }, 'America/Chicago');
    const [endYear, endMonth, endDay] = runDate.split('-').map(Number);
    const cashOpen = zonedTimeToUtc({ year: endYear, month: endMonth, day: endDay, hour: 8, minute: 30 }, 'America/Chicago');
    const end = new Date(Math.min(runAt.getTime(), cashOpen.getTime()));
    const endDate = chicagoIsoDate(end);
    return {
      startDate,
      endDate,
      dates: isoDateRange(startDate, endDate),
      start,
      end,
      description: 'the overnight futures open and the earlier of dashboard run time or the cash open'
    };
  }
  if (sectionTitle === 'Session Futures') {
    const sessionDate = sharedFuturesSessionDate(futures);
    if (!sessionDate) return null;
    const [year, month, day] = sessionDate.split('-').map(Number);
    // The displayed futures rows own sessionDate; a late Apply should not reshape
    // story eligibility from wall-clock or edition timestamps.
    return {
      sessionDate,
      startDate: sessionDate,
      endDate: sessionDate,
      dates: [sessionDate],
      start: zonedTimeToUtc({ year, month, day, hour: 9, minute: 30 }, 'America/New_York'),
      end: zonedTimeToUtc({ year, month, day, hour: 16, minute: 0 }, 'America/New_York'),
      description: 'the displayed U.S. regular-session futures window'
    };
  }
  return null;
}

function candidateInFuturesPublicationWindow(candidate, futuresWindow) {
  if (!futuresWindow) return false;
  const publishedAt = Date.parse(candidate?.publishedAt);
  return candidate?.publishedAtVerified === true
    && isIsoDateTime(candidate?.publishedAt)
    && Number.isFinite(publishedAt)
    && publishedAt >= futuresWindow.start.getTime()
    && publishedAt <= futuresWindow.end.getTime();
}

function newsCoverageState(count, policy, now) {
  // Complete coverage is represented by absence; persist only partial coverage
  // so generated JSON does not carry a redundant "all clear" object.
  if (count >= policy.minimum) return undefined;
  return {
    status: 'partial',
    reason: NEWS_COVERAGE_REASON,
    checkedAt: now.toISOString()
  };
}

function applyNewsCoverageState(data, { now = new Date() } = {}) {
  const storiesCount = Array.isArray(data?.stories) ? data.stories.length : 0;
  const storiesCoverage = newsCoverageState(storiesCount, NEWS_COVERAGE_POLICIES.stories, now);
  if (storiesCoverage) data.storiesCoverage = storiesCoverage;
  else delete data.storiesCoverage;
  if (data?.crypto && typeof data.crypto === 'object' && !Array.isArray(data.crypto)) {
    const cryptoCount = Array.isArray(data.crypto.notes) ? data.crypto.notes.length : 0;
    const notesCoverage = newsCoverageState(cryptoCount, NEWS_COVERAGE_POLICIES.cryptoNotes, now);
    if (notesCoverage) data.crypto.notesCoverage = notesCoverage;
    else delete data.crypto.notesCoverage;
  }
  if (data?.futuresModule && typeof data.futuresModule === 'object' && !Array.isArray(data.futuresModule)) {
    const futuresCount = Array.isArray(data.futuresModule.stories) ? data.futuresModule.stories.length : 0;
    const futuresCoverage = newsCoverageState(futuresCount, NEWS_COVERAGE_POLICIES.futuresStories, now);
    if (futuresCoverage) data.futuresModule.storiesCoverage = futuresCoverage;
    else delete data.futuresModule.storiesCoverage;
  }
}

function validateNewsCoverageState(coverage, count, policy, { allowIncomplete = false } = {}) {
  const errors = [];
  const coverageLabel = policy.label === 'stories' ? 'storiesCoverage' : `${policy.label}Coverage`;
  if (count > policy.maximum) {
    errors.push(`${policy.label} must contain no more than ${policy.maximum} item${policy.maximum === 1 ? '' : 's'}.`);
  }
  if (coverage === undefined) {
    if (!allowIncomplete && count < policy.minimum) {
      errors.push(`${coverageLabel} must record updater-derived partial coverage when ${policy.label} is below its target.`);
    }
    return errors;
  }
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) {
    errors.push(`${coverageLabel} must be a recognized coverage state when present.`);
    return errors;
  }
  if (coverage.status === 'complete') {
    if (count < policy.minimum) {
      errors.push(`${coverageLabel}.status can be complete only when ${policy.label} contains at least ${policy.minimum} item${policy.minimum === 1 ? '' : 's'}.`);
    }
    if (coverage.reason !== undefined || coverage.checkedAt !== undefined) {
      errors.push(`${coverageLabel} complete state must not retain partial-coverage reason or checkedAt fields.`);
    }
    return errors;
  }
  if (coverage.status !== 'partial') {
    errors.push(`${coverageLabel}.status must be partial or a recognized complete marker.`);
    return errors;
  }
  if (count >= policy.minimum) {
    errors.push(`${coverageLabel}.status must not stay partial once ${policy.label} reaches its target minimum of ${policy.minimum}.`);
  }
  if (coverage.reason !== NEWS_COVERAGE_REASON) {
    errors.push(`${coverageLabel}.reason must be ${NEWS_COVERAGE_REASON} when coverage is partial.`);
  }
  if (!isIsoDateTime(coverage.checkedAt)) {
    errors.push(`${coverageLabel}.checkedAt must be an offset-bearing ISO timestamp when coverage is partial.`);
  }
  return errors;
}

function normalizeStoryTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function canonicalStoryUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|\.tsrc$|tsrc$|mod$)/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch (_error) {
    return '';
  }
}

function reutersArticlePublishedOn(value) {
  try {
    const match = new URL(value).pathname.match(/-(\d{4}-\d{2}-\d{2})\/?$/);
    return isIsoDate(match?.[1]) ? match[1] : '';
  } catch (_error) {
    return '';
  }
}

function httpsLink(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
  } catch (_error) {
    return null;
  }
}

function directReutersArticleUrl(value) {
  const url = httpsLink(value);
  if (!url
    || !['reuters.com', 'www.reuters.com'].includes(url.hostname)
    || !/^\/(?:[a-z0-9-]+\/)+[a-z0-9-]+\/?$/.test(url.pathname)
    || /^\/(?:arc|site-search|search|sitemap|archive|account|info-pages|ar|de|es|fr|it|ja|pt|ru|zh)\//.test(url.pathname)
    || !reutersArticlePublishedOn(url)) return '';
  return `https://www.reuters.com${url.pathname.replace(/\/$/, '')}`;
}

function verifiedReutersLink(candidate, match) {
  if (candidate?.sourceLabel !== 'Reuters' || typeof match?.headline !== 'string') return '';
  const yahooReuters = candidate.provider === 'yahoo-reuters'
    && yahooReutersArticleUrl(candidate.url)
    && isIsoDate(candidate.syndicatedPublishedOn);
  const legacyMarketScreener = /^https:\/\/www\.marketscreener\.com\/news\/[^/?#]+/.test(candidate.url)
    && candidate.publishedAtVerified === true
    && isIsoDateTime(candidate.publishedAt);
  if (!yahooReuters && !legacyMarketScreener) return '';
  const url = directReutersArticleUrl(match.url);
  const originalHeadline = normalizeStoryTitle(candidate.title);
  const foundHeadline = normalizeStoryTitle(match.headline);
  const publishedDate = yahooReuters
    ? candidate.syndicatedPublishedOn
    : new Date(candidate.publishedAt).toISOString().slice(0, 10);
  if (!url || !originalHeadline || !foundHeadline || reutersArticlePublishedOn(url) !== publishedDate) return '';
  if (originalHeadline === foundHeadline) return url;

  // Editorial verifies that a changed headline still represents the same story.
  // Apply checks that the evidence is present without fetching it.
  const { sourceUrl, note } = match.corroboration || {};
  return httpsLink(sourceUrl) && typeof note === 'string' && note.trim() ? url : '';
}

function finalizeReutersLinks(stories) {
  const preparedLinks = new Set(stories.map((story) => directReutersArticleUrl(story.url)).filter(Boolean));
  const claims = new Map();
  for (const { directReutersUrl } of stories) {
    if (directReutersUrl) claims.set(directReutersUrl, (claims.get(directReutersUrl) || 0) + 1);
  }
  const counts = { selected: 0, webSearchMatches: 0, preparedDirect: 0, fallback: 0 };
  for (const story of stories) {
    if (story.sourceLabel !== 'Reuters') continue;
    counts.selected += 1;
    const link = story.directReutersUrl;
    if (link && (preparedLinks.has(link) || claims.get(link) > 1)) delete story.directReutersUrl;
    if (story.directReutersUrl) counts.webSearchMatches += 1;
    else if (directReutersArticleUrl(story.url)) counts.preparedDirect += 1;
    else counts.fallback += 1;
  }
  return counts;
}

function storyIdentity(story) {
  const url = canonicalStoryUrl(story?.url);
  if (url) return `url:${url}`;
  const title = normalizeStoryTitle(story?.title);
  return title ? `title:${title}` : '';
}

function storyIdentitySet(stories) {
  return new Set(
    (Array.isArray(stories) ? stories : [])
      .map(storyIdentity)
      .filter(Boolean)
  );
}

function dashboardNewsItems(data) {
  return [
    ...(Array.isArray(data?.stories) ? data.stories : []),
    ...(Array.isArray(data?.crypto?.notes) ? data.crypto.notes : [])
  ];
}

function sortedDashboardNewsIds(data) {
  return [...storyIdentitySet(dashboardNewsItems(data))].sort();
}

function arrayStringSet(value) {
  return new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === 'string' && item));
}

function validScheduledWindowMarker(value) {
  if (value === null || value === undefined) return true;
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2}):(morning|afternoon)$/);
  return Boolean(match && isIsoDate(match[1]));
}

function validBaselineArray(value) {
  if (!Array.isArray(value)) return false;
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function validNewsBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.lastScheduledUpdateAt !== null
    && value.lastScheduledUpdateAt !== undefined
    && !isIsoDateTime(value.lastScheduledUpdateAt)) return false;
  if (!validScheduledWindowMarker(value.lastScheduledWindow)) return false;
  return validBaselineArray(value.previousPublishedStoryIds)
    && validBaselineArray(value.currentPublishedStoryIds);
}

function sanitizeNewsBaseline(value) {
  const baseline = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    lastScheduledUpdateAt: isIsoDateTime(baseline.lastScheduledUpdateAt)
      ? baseline.lastScheduledUpdateAt
      : null,
    lastScheduledWindow: typeof baseline.lastScheduledWindow === 'string' && validScheduledWindowMarker(baseline.lastScheduledWindow)
      ? baseline.lastScheduledWindow
      : null,
    previousPublishedStoryIds: [...arrayStringSet(baseline.previousPublishedStoryIds)].sort(),
    currentPublishedStoryIds: [...arrayStringSet(baseline.currentPublishedStoryIds)].sort()
  };
}

function applyNewsBaseline(data, previousData, { scheduled = false, scheduledWindow = '', now = new Date() } = {}) {
  // The baseline stores comparison identities only. Renderers derive the visible
  // "New" badge so individual story rows stay source-shaped.
  const editionKey = (dashboard) => {
    const edition = typeof dashboard?.masthead?.edition === 'string' ? dashboard.masthead.edition.trim() : '';
    const date = typeof dashboard?.masthead?.date === 'string' ? dashboard.masthead.date.trim() : '';
    return edition && date ? `${edition}\n${date}` : '';
  };
  const rawBaseline = previousData?.newsBaseline ?? data.newsBaseline;
  const previousBaseline = validNewsBaseline(rawBaseline)
    ? sanitizeNewsBaseline(rawBaseline)
    : sanitizeNewsBaseline(null);
  const currentEditionKey = editionKey(data);
  const repeatsPublishedEdition = currentEditionKey
    && currentEditionKey === editionKey(previousData);
  if (scheduled) {
    if (!SCHEDULED_WINDOW_NAMES.has(scheduledWindow)) {
      throw new Error('Scheduled finalization requires a staged Morning Edition or Afternoon Edition dashboard.');
    }
  }

  // A same-edition refresh keeps the comparison point so its existing New
  // pills survive. A new edition rotates it, regardless of how it was run.
  data.newsBaseline = {
    lastScheduledUpdateAt: scheduled ? now.toISOString() : previousBaseline.lastScheduledUpdateAt,
    lastScheduledWindow: scheduled
      ? `${chicagoIsoDate(now)}:${scheduledWindow}`
      : previousBaseline.lastScheduledWindow,
    previousPublishedStoryIds: repeatsPublishedEdition
      ? previousBaseline.previousPublishedStoryIds
      : sortedDashboardNewsIds(previousData),
    currentPublishedStoryIds: sortedDashboardNewsIds(data)
  };
}

module.exports = {
  NEWS_COVERAGE_POLICIES,
  NEWS_COVERAGE_REASON,
  allowedNewsDates,
  applyNewsCoverageState,
  applyNewsBaseline,
  candidateInFuturesPublicationWindow,
  canonicalStoryUrl,
  dashboardNewsItems,
  finalizeReutersLinks,
  futuresStoryPublicationWindow,
  normalizeStoryTitle,
  reutersArticlePublishedOn,
  sanitizeNewsBaseline,
  sortedDashboardNewsIds,
  storyIdentity,
  sharedFuturesSessionDate,
  validateNewsCoverageState,
  verifiedReutersLink
};
