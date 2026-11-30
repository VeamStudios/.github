const { releaseSchema, targetFilter } = require('./presentation');
const { AppStoreConnectClient, AppStoreVerificationError, normalizeVersion } = require('./app-store-client.js');
const { clients, allPages, text, rich, hash, verificationProperties, record, git } = require('./record.js');
const { ownedOnly, OWNERS, effectiveObservation, previousObservation } = require('./ledger-columns');

const DISTRIBUTION_STATES = ['READY_FOR_DISTRIBUTION', 'READY_FOR_SALE'];
const WITHDRAWN_STATES = ['DEVELOPER_REMOVED_FROM_SALE', 'REMOVED_FROM_SALE'];
const SUPERSEDED_STATE = 'REPLACED_WITH_NEW_VERSION';
const SUPERSEDED_HOLD = 'App Store version was replaced by a newer version; historical delivery evidence is retained';
function presentFields(attributes, fields) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(attributes, key)).map(key => [key, attributes[key]]));
}
function matchingSupersession(previous, manifest, bundleId) {
  const s = previous?.superseded;
  return previous?.verificationStatus === 'superseded' && s?.state === SUPERSEDED_STATE && s.manifestHash === hash(manifest) &&
    s.version === normalizeVersion(manifest.version).split('-')[0] && s.build === manifest.build && s.commit === manifest.commit &&
    s.bundleId === bundleId && typeof s.appStoreVersionId === 'string' && Boolean(s.appStoreVersionId.trim()) &&
    (!previous.verification?.appStoreVersionId || s.appStoreVersionId === previous.verification.appStoreVersionId) &&
    Number.isFinite(Date.parse(s.checkedAt)) && previous.verificationAttempt?.at === s.checkedAt && Boolean(previous.verificationError);
}

async function observeStore(manifest, bundleId, apple, now = () => new Date().toISOString()) {
  const app = await apple.findAppByBundleId(bundleId);
  if (!app?.id || !app.attributes?.bundleId) throw new AppStoreVerificationError('App Store bundle identity is missing or malformed');
  if (app.attributes.bundleId !== bundleId) throw new AppStoreVerificationError(`App Store bundle identity differs: expected ${bundleId}, received ${app.attributes.bundleId}`, 'conflict');
  // Exact filtered version + platform, then its related build. Never infer a build from the latest upload.
  const versionString = normalizeVersion(manifest.version).split('-')[0];
  const result = await apple.get(`/apps/${app.id}/appStoreVersions`, { 'filter[versionString]': versionString, 'filter[platform]': 'IOS', limit: 200 }, result => {
    if (!Array.isArray(result?.data) || result.data.some(v => !v?.attributes?.versionString || !v.attributes.platform)) throw new AppStoreVerificationError('App Store version evidence is malformed');
    if (result.links?.next) throw new AppStoreVerificationError('App Store version query is incomplete');
    const versions = result.data.filter(v => v.attributes.versionString === versionString && v.attributes.platform === 'IOS');
    if (versions.length > 1) throw new AppStoreVerificationError('App Store version is ambiguous', 'conflict');
    if (!versions.length && result.data.length) throw new AppStoreVerificationError('App Store version evidence does not match the requested version/platform', 'conflict');
    const version = versions[0];
    if (version) {
      if (typeof version.id !== 'string' || !version.id.trim()) throw new AppStoreVerificationError('App Store version identity is missing');
      const state = version.attributes.appVersionState ?? version.attributes.appStoreState;
      if (typeof state !== 'string' || !state) throw new AppStoreVerificationError('App Store version state is missing');
    }
    return result;
  });
  const version = result.data.find(v => v.attributes.versionString === versionString && v.attributes.platform === 'IOS');
  const source = `https://appstoreconnect.apple.com/apps/${app.id}/distribution/ios/version/inflight`;
  const pending = version => ({ phase: 'uploaded', source, verification: {
    kind: 'app-store', bundleId, appId: app.id, version: versionString, platform: 'IOS',
    ...(version ? { appStoreVersionId: version.id, state: version.attributes.appVersionState ?? version.attributes.appStoreState } : {}),
    checkedAt: now(), evidence: `https://api.appstoreconnect.apple.com/v1/apps/${app.id}/appStoreVersions`,
  } });
  // An uploaded TestFlight build can precede creation of its store version.
  // A successful, explicitly empty query means waiting, never live evidence.
  if (!version) return pending();
  // Prefer Apple's current state field; retain both raw fields for auditing.
  const state = version.attributes.appVersionState ?? version.attributes.appStoreState;
  if (!DISTRIBUTION_STATES.includes(state) && !WITHDRAWN_STATES.includes(state) && state !== SUPERSEDED_STATE) return pending(version);
  await apple.get(`/appStoreVersions/${version.id}/build`, {}, build => {
    if (!build?.data?.attributes?.version) throw new AppStoreVerificationError('App Store build evidence is missing or malformed');
    if (String(build.data.attributes.version) !== manifest.build) throw new AppStoreVerificationError(`App Store build differs from recorded shipped build: expected ${manifest.build}, received ${build.data.attributes.version}`, 'conflict');
    return build;
  });
  const verification = {
    kind: 'app-store', version: versionString, platform: 'IOS', build: manifest.build, commit: manifest.commit,
    bundleId, appId: app.id, appStoreVersionId: version.id, state,
    ...presentFields(version.attributes, ['appStoreState', 'appVersionState', 'downloadable']),
    evidence: `https://api.appstoreconnect.apple.com/v1/appStoreVersions/${version.id}/build`,
  };
  if (state === SUPERSEDED_STATE) {
    const observedAt = now();
    return { phase: 'superseded', source, verification: { ...verification, checkedAt: observedAt } };
  }
  // A confirmed withdrawal/non-downloadable version is fresh negative evidence,
  // not a failed lookup or an invented completed phased release.
  if (WITHDRAWN_STATES.includes(state) || version.attributes.downloadable === false) {
    const observedAt = now();
    return { phase: 'withdrawn', source, verification: { ...verification, checkedAt: observedAt } };
  }
  // The related resource can return 404 when no phased release exists. Only an
  // explicit null relationship proves absence; failed lookups remain errors.
  const relationship = await apple.get(`/appStoreVersions/${version.id}/relationships/appStoreVersionPhasedRelease`, {}, relationship => {
    const linked = relationship?.data;
    if (linked !== null && (linked?.type !== 'appStoreVersionPhasedReleases' || typeof linked.id !== 'string' || !linked.id.trim())) throw new AppStoreVerificationError('App Store phased-release relationship is missing or malformed');
    return relationship;
  });
  let limited = false;
  if (relationship?.data === null) {
    // NONE is our explicit absence marker, never an Apple phased state inferred from HTTP 404.
    verification.phasedReleaseState = 'NONE';
    verification.phasedReleaseId = null;
    verification.phasedReleaseEvidence = `https://api.appstoreconnect.apple.com/v1/appStoreVersions/${version.id}/relationships/appStoreVersionPhasedRelease`;
  } else {
    const linked = relationship?.data;
    const phased = await apple.get(`/appStoreVersions/${version.id}/appStoreVersionPhasedRelease`, {}, phased => {
      const data = phased?.data, phasedState = data?.attributes?.phasedReleaseState;
      if (!data?.id || !data.type || typeof phasedState !== 'string' || !phasedState.trim()) throw new AppStoreVerificationError('App Store phased-release evidence is missing or inconsistent');
      if (data.id !== linked.id || data.type !== linked.type) throw new AppStoreVerificationError('App Store phased-release evidence is missing or inconsistent', 'conflict');
      return phased;
    });
    const phasedState = phased?.data?.attributes?.phasedReleaseState;
    limited = phasedState !== 'COMPLETE';
    Object.assign(verification, presentFields(phased.data.attributes, ['phasedReleaseState', 'currentDayNumber', 'totalPauseDuration', 'startDate']), {
      phasedReleaseId: linked.id,
      phasedReleaseEvidence: `https://api.appstoreconnect.apple.com/v1/appStoreVersions/${version.id}/appStoreVersionPhasedRelease`,
    });
  }
  const observedAt = now();
  // ASC createdDate is not the actual release time. Record first observed live time explicitly.
  return { phase: limited ? 'rollout' : 'live', source, releasedAt: observedAt, timeBasis: 'first-observed', verification: { ...verification, checkedAt: observedAt } };
}
// Releases built and uploaded from Xcode never pass through Deploy Production, so nothing
// records them and they never post. The App Store is the truth for what is live: when it
// distributes a version newer than anything in the ledger, record it from the repo tag
// that holds that exact marketing version. The loop below then verifies it like any row.
const DISCOVERED_PRODUCTS = { 'VeamStudios/SiteAuditPro-iOS': 'Site Audit Pro', 'VeamStudios/ChecklistInspectorPro-iOS': 'Checklist Inspector Pro' };
const semver = v => /^v?\d+\.\d+\.\d+$/.test(v || '') ? v.replace(/^v/, '').split('.').map(Number) : null;
const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };
async function liveStoreVersion(bundleId, apple) {
  const app = await apple.findAppByBundleId(bundleId);
  if (!app?.id || app.attributes?.bundleId !== bundleId) throw new AppStoreVerificationError('App Store bundle identity is missing or differs');
  // An app's version history passes 200 entries over time, so follow every page.
  const versions = [];
  for (let page = 0, cursor; ; page++) {
    if (page >= 20) throw new AppStoreVerificationError('App Store version list is incomplete');
    const result = await apple.get(`/apps/${app.id}/appStoreVersions`, { 'filter[platform]': 'IOS', limit: 200, cursor }, result => {
      if (!Array.isArray(result?.data) || result.data.some(v => !v?.id || !v.attributes?.versionString)) throw new AppStoreVerificationError('App Store version list is malformed');
      return result;
    });
    versions.push(...result.data);
    if (!result.links?.next) break;
    cursor = new URL(result.links.next).searchParams.get('cursor');
    if (!cursor) throw new AppStoreVerificationError('App Store version list is incomplete');
  }
  const live = versions.filter(v => DISTRIBUTION_STATES.includes(v.attributes.appVersionState ?? v.attributes.appStoreState));
  // Apple keeps older version records in a distributable state (seen on SAP iOS, 30 Nov 2026).
  // Versions only move forward, so the highest distributable version is the one customers get.
  const ranked = live.map(v => ({ v, parts: semver(v.attributes.versionString) })).filter(x => x.parts).sort((a, b) => newer(a.parts, b.parts) ? -1 : newer(b.parts, a.parts) ? 1 : 0);
  if (!ranked.length) return null;
  if (ranked.length > 1 && !newer(ranked[0].parts, ranked[1].parts)) throw new AppStoreVerificationError(`More than one App Store record for ${ranked[0].v.attributes.versionString} is distributing`, 'conflict');
  const current = ranked[0].v;
  const build = await apple.get(`/appStoreVersions/${current.id}/build`, {}, build => {
    if (!build?.data?.attributes?.version) throw new AppStoreVerificationError('App Store build evidence is missing or malformed');
    return build;
  });
  return { version: current.attributes.versionString, build: String(build.data.attributes.version) };
}
// The tag is the developer's record of the commit they archived, as it is for Deploy
// Production; git alone cannot prove which commit Xcode built. Accepted names: X.Y.Z.<build>
// (GitHub releases made by hand, which name the build) and vX.Y.Z or X.Y.Z when the commit
// also sets CURRENT_PROJECT_VERSION to the live build. Every tag must also set MARKETING_VERSION
// to the live version, so a release created against the wrong commit is rejected.
function releaseCommit(version, build, gitFn = git) {
  const names = new Set([`v${version}`, version, `${version}.${build}`]);
  const tags = gitFn('tag', '-l').split('\n').filter(t => names.has(t));
  const projects = sha => gitFn('ls-tree', '-r', '--name-only', sha).split('\n').filter(f => f.endsWith('.xcodeproj/project.pbxproj')).map(f => gitFn('show', `${sha}:${f}`));
  const matching = [...new Set(tags.filter(tag => {
    const files = projects(gitFn('rev-parse', `refs/tags/${tag}^{commit}`));
    return files.some(f => f.includes(`MARKETING_VERSION = ${version};`)) &&
      (tag === `${version}.${build}` || files.some(f => f.includes(`CURRENT_PROJECT_VERSION = ${build};`)));
  }).map(tag => gitFn('rev-parse', `refs/tags/${tag}^{commit}`)))];
  if (matching.length !== 1) throw new Error(`App Store is distributing ${version} (build ${build}) but no single tag v${version} or ${version}.${build} points at a commit with MARKETING_VERSION ${version}; tag the archived commit so it can be recorded`);
  return matching[0];
}
async function discoverLive(config, api, apple, rows, { gitFn = git, recorder = record } = {}) {
  if (config.target !== 'ios-consumer' || !DISCOVERED_PRODUCTS[config.repo]) return null;
  const live = await liveStoreVersion(config.bundleId, apple);
  const current = semver(live?.version);
  if (!current) return null;
  const recorded = rows.map(row => { try { return JSON.parse(text(row.properties.Manifest)).version; } catch { return null; } });
  // Only a version newer than everything recorded; older gaps are history, not new releases.
  if (recorded.some(v => semver(v) && !newer(current, semver(v)))) return null;
  const entry = { version: `v${live.version}`, build: live.build, commit: releaseCommit(live.version, live.build, gitFn), recording: config.dryRun ? 'preview' : 'complete' };
  if (!config.dryRun) await recorder({ ...config, product: DISCOVERED_PRODUCTS[config.repo], version: entry.version, build: entry.build, commit: entry.commit, phase: 'uploaded', event: 'release', source: `https://github.com/${config.repo}/actions/runs/${process.env.GITHUB_RUN_ID || ''}` }, api);
  return entry;
}
// Without the shared lock, an overlapping run that checked earlier must not
// overwrite evidence a newer check has already written.
async function writeIfNewest(api, row, properties, checkedAt) {
  const current = await api.notion(`/pages/${row.id}`);
  // A malformed column is not newer evidence; never report it as a store failure.
  let latest; try { latest = JSON.parse(text(current?.properties?.[OWNERS.store.observation]) || 'null'); } catch { latest = null; }
  if (latest && Date.parse(latest.recordedAt) > Date.parse(checkedAt)) return false;
  await api.notion(`/pages/${row.id}`, 'PATCH', { properties });
  return true;
}
async function monitor(config, api, apple, now = () => new Date().toISOString(), discovery = {}) {
  const schema = await releaseSchema(api.notion, config.releasesId);
  const query = () => allPages(api.notion, `/data_sources/${config.releasesId}/query`, { filter: { and: [{ property: 'Repository', rich_text: { equals: config.repo } }, targetFilter(schema, config.target)] } });
  let rows = await query();
  const errors = []; let observed = 0; let skippedHistorical = 0; let discovered = null;
  try {
    discovered = await discoverLive(config, api, apple, rows, discovery);
    if (discovered && !config.dryRun) rows = await query();
  } catch (e) { errors.push(`discover: ${e.message}`); }
  for (const row of rows) {
    let previous; let checkingStore = false;
    try {
      const m = JSON.parse(text(row.properties.Manifest));
      if (m.target !== config.target || m.repository !== config.repo || hash(m) !== text(row.properties['Manifest Hash'])) { errors.push(`${row.id}: invalid manifest`); continue; }
      // Imported history deliberately has no verified build. Preserve it as
      // Unverified; it is not a pending upload for the store monitor to resolve.
      // Keep integrity checks above this exception and validate current releases.
      if (!m.build && m.event === 'baseline' && row.properties.Historical?.checkbox === true) { skippedHistorical++; continue; }
      if (!m.build) { errors.push(`${row.id}: invalid manifest`); continue; }
      previous = previousObservation(row.properties);
      if (previous?.phase === 'withdrawn' || matchingSupersession(previous, m, config.bundleId)) continue;
      // Refresh released rows too: live is an observation, not a permanent exemption.
      checkingStore = true;
      const observation = await observeStore(m, config.bundleId, apple, now);
      if (observation.phase === 'uploaded' && ['live', 'rollout'].includes(previous?.phase)) throw new AppStoreVerificationError(`App Store no longer confirms distribution for the recorded version/build${observation.verification.state ? ': ' + observation.verification.state : ': version query is empty'}`, observation.verification.state ? 'conflict' : 'unavailable');
      checkingStore = false;
      const observedAt = observation.verification.checkedAt;
      if (observation.phase === 'superseded') {
        // Supersession is expected terminal negative evidence, not an API error
        // or a withdrawal of the frozen historical delivery/baseline proof.
        observed++;
        const terminal = { ...previous, phase: previous?.phase || 'uploaded', superseded: { ...observation.verification, manifestHash: hash(m) }, verificationStatus: 'superseded', verificationError: SUPERSEDED_HOLD, verificationAttempt: { source: observation.source, at: observedAt } };
        if (!config.dryRun) {
          const properties = verificationProperties({ phase: terminal.phase, source: observation.source, verification: observation.verification }, previous, row.properties, observedAt);
          Object.assign(properties, { Observation: rich(JSON.stringify(terminal)), 'Observed At': { date: { start: observedAt } } });
          await writeIfNewest(api, row, { ...ownedOnly('store', properties, observedAt, row.properties), [OWNERS.store.error]: rich('') }, observedAt);
        }
        continue;
      }
      if (['live', 'rollout', 'withdrawn'].includes(previous?.phase)) observation.releasedAt = previous.releasedAt || effectiveObservation(row.properties)?.releasedAt || row.properties['Released At']?.date?.start || observation.releasedAt;
      observed++;
      if (!config.dryRun) {
        const properties = verificationProperties(observation, previous, row.properties, observedAt);
        properties.Observation = rich(JSON.stringify({ ...previous, ...observation, releasedAt: observation.releasedAt, superseded: undefined, verificationStatus: undefined, verificationError: undefined, verificationAttempt: undefined }));
        Object.assign(properties, { 'Observed At': { date: { start: observedAt } }, 'Availability Evidence': { url: observation.verification.evidence } });
        if (observation.releasedAt) properties['Released At'] = { date: { start: observation.releasedAt } };
        await writeIfNewest(api, row, { ...ownedOnly('store', properties, observedAt, row.properties), [OWNERS.store.error]: rich('') }, observedAt);
      }
    } catch (e) {
      errors.push(`${row.id}: ${e.message}`);
      // Retain the last raw proof and its old checkedAt for diagnostics. A failed
      // current check must explicitly block eligibility, even before it goes stale.
      if (checkingStore && !config.dryRun) {
        const attemptedAt = now();
        const observation = { ...previous, phase: previous?.phase || 'uploaded', verificationStatus: e.verificationStatus || 'error', verificationError: e.message, verificationAttempt: { source: previous?.source || '', at: attemptedAt } };
        try {
          const properties = { Observation: rich(JSON.stringify(observation)), 'Observed At': { date: { start: attemptedAt } } };
          if (!text(row.properties.Error) || text(row.properties.Error) === previous?.verificationError) properties.Error = rich(e.message);
          // The owned error always reflects this check, even when the shared Error holds another writer's message.
          await writeIfNewest(api, row, { ...ownedOnly('store', properties, attemptedAt, row.properties), [OWNERS.store.error]: rich(e.message) }, attemptedAt);
        } catch (writeError) { errors.push(`${row.id}: could not persist verification error: ${writeError.message}`); }
      }
    }
  }
  return { checked: rows.length, observed, skippedHistorical, ...(discovered ? { discovered } : {}), errors };
}
async function main() {
  const config = { repo: process.env.GITHUB_REPOSITORY, target: process.env.INPUT_TARGET, bundleId: process.env.INPUT_BUNDLE_ID, releasesId: process.env.INPUT_RELEASES_ID, githubToken: process.env.INPUT_GITHUB_TOKEN, notionToken: process.env.INPUT_NOTION_TOKEN, dryRun: process.env.INPUT_DRY_RUN === 'true' };
  for (const [key, value] of Object.entries(config)) if (key !== 'dryRun' && !value) throw new Error(`Missing ${key}`);
  const apple = new AppStoreConnectClient({ keyId: process.env.APP_STORE_CONNECT_API_KEY_ID, issuerId: process.env.APP_STORE_CONNECT_ISSUER_ID, privateKey: process.env.APP_STORE_CONNECT_API_KEY_CONTENT });
  const api = clients(config);
  // Owned columns replace the shared lock: no other writer sends these properties.
  const result = await monitor(config, api, apple);
  console.log(JSON.stringify(result));
  if (result.errors.length) throw new Error('App Store evidence requires attention; no availability was inferred for failed records');
}
module.exports = { observeStore, monitor, discoverLive, releaseCommit };
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
