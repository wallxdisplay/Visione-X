/**
 * Fills the LOCAL EMULATORS' demo organization ("Demo Retail (sample)", created by `npm run seed`)
 * with realistic sample content for screenshots and demos: sites, screens, media, layouts,
 * playlists, schedules, sync groups, sensors, alerts, integrations, reports, team, API keys…
 *
 *   npx tsx functions/scripts/seed-demo.ts            full run (safe to repeat: finished steps are skipped)
 *   npx tsx functions/scripts/seed-demo.ts --touch    only refresh "online now" (screens, sensors, weather cache)
 *   npx tsx functions/scripts/seed-demo.ts --watch    full run, then --touch every minute until stopped
 *
 * Screens count as offline 12.5 minutes after their last heartbeat, so run --touch (or keep
 * --watch running) right before taking screenshots.
 *
 * Wherever a service function exists it is called (valid documents + activity log entries), with
 * a clock set in the past so the history is spread over the last weeks. Device-side data that
 * needs real players (proof-of-play summaries, sensor history) is written directly.
 * Progress is remembered in demoSeed/{orgId} (emulator only).
 */
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ??= '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= '127.0.0.1:9199';

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import sharp from 'sharp';
import {
  EMERGENCY_CONFIRM_PHRASE,
  paths,
  readingBucketId,
  type AlertDoc,
  type DeviceHardware,
  type EntitlementsDoc,
  type FeatureKey,
  type MediaDoc,
  type NotificationDoc,
  type OrgDoc,
  type PlaylistDoc,
  type ScreenDoc,
  type UserProfileDoc,
} from '@wallx-play/shared';
import { setEntitlementOverrides, setFeatureRelease } from '../src/billing/plans';
import { requestBillingChange } from '../src/billing/billing';
import { saveLayout, savePlaylist } from '../src/content/layouts';
import { createMediaUpload, updateMedia, upsertFolder } from '../src/content/media';
import { saveSchedule, upsertScreenGroup } from '../src/content/schedules';
import { deviceHeartbeat, registerDevice, type ApiRequest } from '../src/devices/deviceApi';
import { saveDataSource } from '../src/integrations/dataSources';
import { staffMfa } from '../src/lib/authz';
import type { Actor, Deps } from '../src/lib/context';
import { notify } from '../src/lib/notify';
import { processUploadedMedia } from '../src/media/process';
import { acceptInvite, inviteMember } from '../src/members/members';
import { saveRole } from '../src/members/roles';
import { completeCommand, sendScreenCommand, takePendingCommands } from '../src/ops/commands';
import { endEmergency, triggerEmergency } from '../src/ops/emergency';
import { runMonitor } from '../src/ops/monitor';
import { updateOrgSettings, upsertSite } from '../src/orgs/settings';
import { createApiKey, revokeApiKey } from '../src/publicApi/keys';
import { saveWebhook } from '../src/publicApi/webhooks';
import { localDayStart } from '../src/reports/analytics';
import { dayBase, localDateHour } from '../src/reports/plays';
import { claimDevice, publishScreens, reviewPublish, updateScreen } from '../src/screens/screens';
import { saveSyncGroup } from '../src/screens/syncGroups';
import { ingestReadings } from '../src/sensors/ingest';
import { runSensorMonitor } from '../src/sensors/monitor';
import { acknowledgeAlert, saveSensorChannel, saveSensorDevice } from '../src/sensors/sensors';
import { requestSupportAccess, respondSupportRequest } from '../src/support/access';

const PROJECT_ID = 'demo-wallx-play';
const ORG_NAME = 'Demo Retail (sample)';
const OWNER_EMAIL = 'owner@wallx-play.test';
const ADMIN_EMAIL = 'superadmin@wallx-play.test';
const TZ = 'Asia/Kolkata';
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const STATS_DAYS = 30;
const PLAYER_VERSION = '0.20.0';
const TOUCH = process.argv.includes('--touch');
const WATCH = process.argv.includes('--watch');

// The emulators cannot do TOTP, so the seeded superadmin acts without a second factor.
staffMfa.required = false;

const app = initializeApp({ projectId: PROJECT_ID, storageBucket: `${PROJECT_ID}.appspot.com` });
/** Service calls run at "now − offset", so the demo history is spread over the last weeks. */
const clock = { offset: 0 };
const deps: Deps = {
  db: getFirestore(app),
  auth: getAuth(app),
  bucket: getStorage(app).bucket(),
  now: () => Date.now() - clock.offset,
  // Nothing leaves the machine: no email, and webhook addresses resolve to a public test address.
  mailer: async () => false,
  lookup: async () => ['93.184.216.34'],
};
const { db, auth, bucket } = deps;
const travel = (daysAgo: number, plusMinutes = 0) => {
  clock.offset = Math.max(0, daysAgo * DAY - plusMinutes * MIN);
};

// ---------------------------------------------------------------- org, actors, progress

const ownerUser = await auth.getUserByEmail(OWNER_EMAIL).catch(() => null);
const adminUser = await auth.getUserByEmail(ADMIN_EMAIL).catch(() => null);
if (!ownerUser || !adminUser) throw new Error('Run `npm run seed` first (test users not found in the Auth emulator).');
const profile = (await db.doc(paths.userProfile(ownerUser.uid)).get()).data() as UserProfileDoc | undefined;
const orgId = Object.entries(profile?.memberships ?? {}).find(([, m]) => m.orgName === ORG_NAME)?.[0];
if (!orgId) throw new Error(`Run \`npm run seed\` first (organization "${ORG_NAME}" not found).`);
const org = (await db.doc(paths.org(orgId)).get()).data() as OrgDoc;

const owner: Actor = { uid: ownerUser.uid, email: OWNER_EMAIL, emailVerified: true, platformRole: null };
const admin: Actor = { uid: adminUser.uid, email: ADMIN_EMAIL, emailVerified: true, platformRole: 'superadmin' };

const stateRef = db.doc(`demoSeed/${orgId}`);
const state: Record<string, unknown> = ((await stateRef.get()).data()?.steps as Record<string, unknown> | undefined) ?? {};

/** Runs a step once (at `daysAgo` on the demo clock) and remembers its result for later runs. */
async function once<T>(key: string, daysAgo: number, fn: () => Promise<T>, plusMinutes = 0): Promise<T> {
  if (state[key] !== undefined) return state[key] as T;
  travel(daysAgo, plusMinutes);
  const result = ((await fn()) ?? true) as T;
  clock.offset = 0;
  state[key] = result;
  await stateRef.set({ steps: { [key]: result }, updatedAt: Date.now() }, { merge: true });
  console.log(`  ✓ ${key}`);
  return result;
}

/** Deterministic pseudo-random numbers, so repeated runs draw the same charts. */
function rng(seed: string) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}
const noise = (key: string, t: number) => rng(`${key}:${t}`)();

// ---------------------------------------------------------------- touch mode

interface SeedScreen {
  key: string;
  screenId: string;
  deviceId: string;
  secret: string;
}

async function touch(): Promise<void> {
  const now = Date.now();
  const screens = (state.screens as SeedScreen[] | undefined) ?? [];
  const offlineKeys = new Set(SCREENS.filter((s) => s.offlineHours).map((s) => s.key));
  const batch = db.batch();
  for (const s of screens.filter((x) => !offlineKeys.has(x.key))) {
    batch.update(db.doc(paths.screen(orgId!, s.screenId)), { lastSeen: now, 'health.reportedAt': now, offlineAlertedAt: null });
    batch.update(db.doc(paths.device(s.deviceId)), { lastSeen: now });
  }
  await batch.commit();
  await refreshSensors();
  await seedProviderCache();
  console.log(`Refreshed ${screens.length - offlineKeys.size} online screens, sensors and data sources at ${new Date(now).toLocaleTimeString()}.`);
}

// ---------------------------------------------------------------- specs

const SITES = [
  { key: 'pune', name: 'Pune - Phoenix Marketcity', address: 'Phoenix Marketcity, Viman Nagar, Pune, Maharashtra 411014' },
  { key: 'mumbai', name: 'Mumbai - Palladium Lower Parel', address: 'Palladium Mall, Senapati Bapat Marg, Lower Parel, Mumbai, Maharashtra 400013' },
  { key: 'bengaluru', name: 'Bengaluru - Indiranagar Flagship', address: '100 Feet Road, Indiranagar, Bengaluru, Karnataka 560038' },
  { key: 'delhi', name: 'Delhi - Select Citywalk Saket', address: 'Select Citywalk, District Centre, Saket, New Delhi 110017' },
] as const;
type SiteKey = (typeof SITES)[number]['key'];

const GROUPS = [
  { key: 'entrance', name: 'Entrance LED walls', description: 'Large LED displays at mall and store entrances' },
  { key: 'menu', name: 'Cafe menu boards', description: 'Portrait menu boards in the in-store cafes' },
  { key: 'instore', name: 'In-store displays', description: 'Counters, window displays and kiosks inside the stores' },
] as const;
type GroupKey = (typeof GROUPS)[number]['key'];
type PlaylistKey = 'festive' | 'arrivals' | 'main' | 'cafe';

const android = (manufacturer: string, model: string, androidVersion: string, sdkInt: number, w: number, h: number): DeviceHardware => ({
  platform: 'android',
  manufacturer,
  model,
  androidVersion,
  sdkInt,
  appVersion: '0.19.0',
  display: { width: w, height: h },
});
const linux = (manufacturer: string, model: string, w: number, h: number): DeviceHardware => ({
  platform: 'linux',
  manufacturer,
  model,
  os: 'Armbian 24.5 (Debian 12) · Linux 6.6 · arm64',
  appVersion: '0.19.0',
  display: { width: w, height: h },
});

interface ScreenSpec {
  key: string;
  name: string;
  site: SiteKey;
  groups: GroupKey[];
  w: number;
  h: number;
  hw: DeviceHardware;
  /** What it mostly plays (default playlist and proof-of-play numbers). */
  playlist: PlaylistKey;
  /** Went silent this many hours ago. */
  offlineHours?: number;
  /** Online, but its player reports errors. */
  errors?: boolean;
}

const SCREENS: ScreenSpec[] = [
  { key: 'pune-entrance', name: 'Pune Phoenix Mall - Entrance LED', site: 'pune', groups: ['entrance'], w: 3840, h: 2160, hw: android('Amlogic', 'X96 Max Plus', '11', 30, 3840, 2160), playlist: 'festive' },
  { key: 'pune-window', name: 'Pune Phoenix Mall - Window Display', site: 'pune', groups: ['instore'], w: 1080, h: 1920, hw: android('Xiaomi', 'Mi Box S', '12', 31, 1920, 1080), playlist: 'cafe' },
  { key: 'pune-menu', name: 'Pune Phoenix Mall - Cafe Menu Board', site: 'pune', groups: ['menu'], w: 1080, h: 1920, hw: android('Amlogic', 'H96 Max', '11', 30, 1920, 1080), playlist: 'cafe', errors: true },
  { key: 'mumbai-entrance', name: 'Mumbai Palladium - Entrance LED', site: 'mumbai', groups: ['entrance'], w: 3840, h: 2160, hw: linux('Banana Pi', 'BPI-M5', 3840, 2160), playlist: 'festive' },
  { key: 'mumbai-counter', name: 'Mumbai Palladium - Billing Counter', site: 'mumbai', groups: ['instore'], w: 1920, h: 1080, hw: android('Xiaomi', 'Mi Box S', '12', 31, 1920, 1080), playlist: 'main', offlineHours: 5 },
  { key: 'blr-wall-1', name: 'Bengaluru Flagship - Video Wall (Top Left)', site: 'bengaluru', groups: ['instore'], w: 1920, h: 1080, hw: android('Rockchip', 'RK3568 Signage Box', '11', 30, 1920, 1080), playlist: 'arrivals' },
  { key: 'blr-wall-2', name: 'Bengaluru Flagship - Video Wall (Top Right)', site: 'bengaluru', groups: ['instore'], w: 1920, h: 1080, hw: android('Rockchip', 'RK3568 Signage Box', '11', 30, 1920, 1080), playlist: 'arrivals' },
  { key: 'blr-wall-3', name: 'Bengaluru Flagship - Video Wall (Bottom Left)', site: 'bengaluru', groups: ['instore'], w: 1920, h: 1080, hw: android('Rockchip', 'RK3568 Signage Box', '11', 30, 1920, 1080), playlist: 'arrivals' },
  { key: 'blr-wall-4', name: 'Bengaluru Flagship - Video Wall (Bottom Right)', site: 'bengaluru', groups: ['instore'], w: 1920, h: 1080, hw: android('Rockchip', 'RK3568 Signage Box', '11', 30, 1920, 1080), playlist: 'arrivals' },
  { key: 'blr-menu', name: 'Bengaluru Flagship - Cafe Menu Board', site: 'bengaluru', groups: ['menu'], w: 1080, h: 1920, hw: android('Amlogic', 'H96 Max', '11', 30, 1920, 1080), playlist: 'cafe' },
  { key: 'delhi-entrance', name: 'Delhi Select Citywalk - Entrance LED', site: 'delhi', groups: ['entrance'], w: 1920, h: 1080, hw: linux('Banana Pi', 'BPI-M5', 1920, 1080), playlist: 'festive' },
  { key: 'delhi-kiosk', name: 'Delhi Select Citywalk - Fitting Room Kiosk', site: 'delhi', groups: ['instore'], w: 1920, h: 1080, hw: android('Xiaomi', 'Mi Box S', '12', 31, 1920, 1080), playlist: 'main', offlineHours: 74 },
];

interface MediaSpec {
  key: string;
  name: string;
  w: number;
  h: number;
  colors: [string, string];
  kicker: string;
  title: string[];
  sub: string;
  folder: 'campaigns' | 'menus' | 'videos';
  tags: string[];
  /** Seconds: rendered as a short video instead of an image. */
  video?: number;
}

const MEDIA: MediaSpec[] = [
  { key: 'diwali', name: 'Diwali Sale 50% OFF.png', w: 1920, h: 1080, colors: ['#B4232A', '#F59E0B'], kicker: 'FESTIVE OFFER', title: ['Diwali Sale', '50% OFF'], sub: 'On festive wear, home decor and gifts', folder: 'campaigns', tags: ['festive', 'sale'] },
  { key: 'arrivals', name: 'New Arrivals.png', w: 1920, h: 1080, colors: ['#0F766E', '#22D3EE'], kicker: 'JUST IN', title: ['New Arrivals'], sub: 'Fresh styles in store every Friday', folder: 'campaigns', tags: ['fashion'] },
  { key: 'newyear', name: 'New Year Mega Sale.png', w: 1920, h: 1080, colors: ['#1E1B4B', '#7C3AED'], kicker: '1 - 15 JANUARY', title: ['New Year', 'Mega Sale'], sub: 'Up to 60% off across the store', folder: 'campaigns', tags: ['sale'] },
  { key: 'b2g1', name: 'Buy 2 Get 1 Free.png', w: 1920, h: 1080, colors: ['#BE185D', '#FB7185'], kicker: 'THIS WEEKEND ONLY', title: ['Buy 2', 'Get 1 Free'], sub: 'On all T-shirts and casual shirts', folder: 'campaigns', tags: ['sale', 'weekend'] },
  { key: 'loyalty', name: 'Loyalty Club - Join Today.png', w: 1920, h: 1080, colors: ['#111827', '#D97706'], kicker: 'DEMO RETAIL CLUB', title: ['Join Today,', 'Earn 2X Points'], sub: 'Ask at the billing counter', folder: 'campaigns', tags: ['loyalty'] },
  { key: 'winter', name: 'Winter Collection.png', w: 1920, h: 1080, colors: ['#1E3A8A', '#60A5FA'], kicker: 'WINTER 2026', title: ['Winter', 'Collection'], sub: 'Jackets, knits and layers from ₹999', folder: 'campaigns', tags: ['fashion', 'winter'] },
  { key: 'timings', name: 'Store Timings.png', w: 1920, h: 1080, colors: ['#064E3B', '#10B981'], kicker: 'WE ARE OPEN', title: ['10 AM - 10 PM', 'All Days'], sub: 'Extended hours till 11 PM on weekends', folder: 'campaigns', tags: ['info'] },
  { key: 'welcome', name: 'Welcome to Demo Retail.png', w: 1920, h: 1080, colors: ['#7C2D12', '#F97316'], kicker: 'NAMASTE', title: ['Welcome to', 'Demo Retail'], sub: 'Scan the QR code for today’s offers', folder: 'campaigns', tags: ['brand'] },
  { key: 'menu', name: 'Menu Board.png', w: 1080, h: 1920, colors: ['#3F2A1D', '#A16207'], kicker: 'CAFE', title: ['Menu', 'Board'], sub: 'Coffee · Chai · Snacks · Desserts', folder: 'menus', tags: ['menu', 'cafe'] },
  { key: 'coffee', name: 'Fresh Coffee Combo.png', w: 1080, h: 1920, colors: ['#431407', '#EA580C'], kicker: 'COMBO OF THE DAY', title: ['Filter Coffee', '+ Samosa', '₹99'], sub: 'Served hot till 7 PM', folder: 'menus', tags: ['menu', 'cafe', 'offer'] },
  { key: 'film', name: 'Festive Brand Film.mp4', w: 1280, h: 720, colors: ['#831843', '#F59E0B'], kicker: 'DEMO RETAIL PRESENTS', title: ['Celebrate', 'Every Day'], sub: 'Festive collection 2026', folder: 'videos', tags: ['brand', 'video'], video: 12 },
  { key: 'lookbook', name: 'Winter Lookbook.mp4', w: 1280, h: 720, colors: ['#0C4A6E', '#38BDF8'], kicker: 'LOOKBOOK', title: ['Winter', 'Lookbook'], sub: 'Now in all stores', folder: 'videos', tags: ['fashion', 'video'], video: 10 },
];

// ---------------------------------------------------------------- images and videos

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function posterSvg(m: MediaSpec): string {
  const { w, h } = m;
  const u = Math.min(w, h) / 100; // layout unit
  const portrait = h > w;
  const titleSize = (portrait ? 15 : 17) * u * (m.title.some((l) => l.length > 12) ? 0.8 : 1);
  const lineGap = titleSize * 1.08;
  const blockH = lineGap * m.title.length;
  const top = h / 2 - blockH / 2 + titleSize * 0.8;
  const cx = w / 2;
  const lines = m.title
    .map((l, i) => `<text x="${cx}" y="${top + i * lineGap}" font-size="${titleSize}" font-weight="800" text-anchor="middle" fill="#FFFFFF">${xml(l)}</text>`)
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="Segoe UI, Arial, Helvetica, sans-serif">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${m.colors[0]}"/><stop offset="1" stop-color="${m.colors[1]}"/></linearGradient>
    <radialGradient id="r" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.28"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#g)"/>
  <circle cx="${w * 0.88}" cy="${h * 0.14}" r="${u * 42}" fill="url(#r)"/>
  <circle cx="${w * 0.08}" cy="${h * 0.92}" r="${u * 34}" fill="url(#r)"/>
  <circle cx="${w * 0.9}" cy="${h * 0.86}" r="${u * 9}" fill="#FFFFFF" fill-opacity="0.12"/>
  <circle cx="${w * 0.12}" cy="${h * 0.16}" r="${u * 5}" fill="#FFFFFF" fill-opacity="0.16"/>
  <rect x="${u * 4}" y="${u * 4}" width="${w - u * 8}" height="${h - u * 8}" rx="${u * 3}" fill="none" stroke="#FFFFFF" stroke-opacity="0.35" stroke-width="${u * 0.35}"/>
  <text x="${cx}" y="${top - titleSize * 1.15}" font-size="${u * 4.2}" font-weight="700" letter-spacing="${u * 0.9}" text-anchor="middle" fill="#FFFFFF" fill-opacity="0.9">${xml(m.kicker)}</text>
  ${lines}
  <text x="${cx}" y="${top + blockH + u * 3}" font-size="${u * 4.6}" font-weight="500" text-anchor="middle" fill="#FFFFFF" fill-opacity="0.92">${xml(m.sub)}</text>
  <text x="${cx}" y="${h - u * 9}" font-size="${u * 3.2}" font-weight="700" letter-spacing="${u * 1.2}" text-anchor="middle" fill="#FFFFFF" fill-opacity="0.75">DEMO RETAIL</text>
</svg>`;
}

const posterPng = (m: MediaSpec) => sharp(Buffer.from(posterSvg(m))).png({ compressionLevel: 9 }).toBuffer();

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `${cmd} exited ${code}`))));
  });
}

/** A short clip made from the poster with a slow zoom (ffmpeg ships with the Functions workspace). */
async function posterVideo(m: MediaSpec): Promise<Buffer> {
  const { default: ffmpeg } = await import('@ffmpeg-installer/ffmpeg');
  const dir = await mkdtemp(join(tmpdir(), 'wxp-demo-'));
  try {
    const png = join(dir, 'poster.png');
    const out = join(dir, 'clip.mp4');
    await writeFile(png, await posterPng({ ...m, w: m.w * 2, h: m.h * 2 }));
    const frames = m.video! * 25;
    await run(ffmpeg.path, [
      '-y', '-loglevel', 'error', '-i', png,
      '-vf', `zoompan=z='min(zoom+0.0006,1.18)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${m.w}x${m.h}:fps=25,format=yuv420p`,
      '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', out,
    ]);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function uploadMedia(m: MediaSpec, folderId: string): Promise<string> {
  const mimeType = m.video ? 'video/mp4' : 'image/png';
  const bytes = m.video ? await posterVideo(m) : await posterPng(m);
  const { mediaId, uploadPath } = await createMediaUpload(deps, owner, { orgId: orgId!, name: m.name, mimeType, bytes: bytes.length, folderId });
  await bucket.file(uploadPath).save(bytes, { contentType: mimeType, resumable: false });
  // The Functions emulator's Storage trigger may process it too; the item is claimed by whoever is first.
  await processUploadedMedia(deps, { name: uploadPath, size: bytes.length, contentType: mimeType });
  for (let i = 0; ; i++) {
    const doc = (await db.doc(paths.media(orgId!, mediaId)).get()).data() as MediaDoc;
    if (doc.status === 'ready') break;
    if (doc.status === 'failed') throw new Error(`Processing "${m.name}" failed: ${doc.error}`);
    if (i > 240) throw new Error(`Processing "${m.name}" did not finish.`);
    await new Promise((r) => setTimeout(r, 500));
  }
  await updateMedia(deps, owner, { orgId: orgId!, mediaId, tags: m.tags });
  return mediaId;
}

// ---------------------------------------------------------------- sensors (history + live)

interface SeedSensors {
  cold: string;
  ambience: string;
  rack: string;
  /** When the still-open alerts began. */
  warmSince: number;
  humidSince: number;
}

/** Channel value at time t (deterministic, so history can be rewritten at any time). */
function sensorValue(s: SeedSensors, device: 'cold' | 'ambience' | 'rack', channel: string, t: number): number {
  const n = noise(`${device}/${channel}`, Math.floor(t / (5 * MIN))) - 0.5;
  const wave = (periodMin: number) => Math.sin((t / MIN / periodMin) * 2 * Math.PI);
  const hourIst = ((t + 5.5 * HOUR) % DAY) / HOUR;
  const open = hourIst >= 10 && hourIst < 22;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  if (device === 'cold') {
    if (channel === 'temp') return r1(4.1 + 0.9 * wave(45) + n * 0.5);
    if (channel === 'humidity') return r1((t >= s.humidSince ? 77.5 : 63) + 2 * wave(90) + n * 2);
    return 0; // door closed
  }
  if (device === 'ambience') {
    if (channel === 'temp') return r1((t >= s.warmSince ? 31.2 : 25.5) + 0.5 * wave(120) + n * 0.5);
    if (channel === 'footfall') return open ? Math.max(0, Math.round(60 + 55 * Math.sin(((hourIst - 10) / 12) * Math.PI) + n * 30)) : 0;
    return Math.round((open ? 720 : 450) + 60 * wave(180) + n * 40); // co2
  }
  return r1(27 + 1.5 * wave(60) + n);
}

const SENSOR_CHANNELS = {
  cold: ['temp', 'humidity', 'door'],
  ambience: ['temp', 'footfall', 'co2'],
  rack: ['temp'],
} as const;

/** Rewrites the last 48 hours of readings and sends a reading "now" for the sensors that are online. */
async function refreshSensors(): Promise<void> {
  const s = state.sensors as SeedSensors | undefined;
  if (!s) return;
  const now = Date.now();
  const retention = ((await db.doc(paths.orgEntitlements(orgId!)).get()).data() as EntitlementsDoc).limits.retentionDays ?? 365;
  const firstHour = Math.floor((now - 48 * HOUR) / HOUR) * HOUR;
  let batch = db.batch();
  let n = 0;
  for (const device of ['cold', 'ambience'] as const) {
    for (const channel of SENSOR_CHANNELS[device]) {
      for (let hour = firstHour; hour <= now; hour += HOUR) {
        const points: Array<{ t: number; v: number }> = [];
        for (let t = hour; t < hour + HOUR && t < now - 2 * MIN; t += 5 * MIN) points.push({ t, v: sensorValue(s, device, channel, t) });
        if (!points.length) continue;
        batch.set(db.doc(paths.sensorReading(orgId!, s[device], channel, readingBucketId(hour))), {
          hour,
          points,
          expiresAt: Timestamp.fromMillis(hour + (retention + 1) * DAY),
        });
        if (++n % 400 === 0) {
          await batch.commit();
          batch = db.batch();
        }
      }
    }
  }
  await batch.commit();
  clock.offset = 0;
  for (const device of ['cold', 'ambience'] as const) {
    const res = await ingestReadings(
      deps,
      orgId!,
      s[device],
      { fw: device === 'cold' ? '1.4.2' : '1.3.0', readings: SENSOR_CHANNELS[device].map((channel) => ({ channel, value: channel === 'door' ? false : sensorValue(s, device, channel, now) })) },
      { kind: 'http' },
    );
    if (res.status !== 200 && res.status !== 429) throw new Error(`Sensor reading rejected: ${JSON.stringify(res.body)}`);
  }
}

/** Weather, air quality and news answers, so previews and widgets work without the internet. */
async function seedProviderCache(): Promise<void> {
  const now = Date.now();
  const base = { fetchedAt: now, freshUntil: now + 12 * HOUR, retryAt: 0, error: null, expiresAt: Timestamp.fromMillis(now + DAY) };
  const day = (i: number) => new Date(now + 5.5 * HOUR + i * DAY).toISOString().slice(0, 10);
  const weather = (tempC: number, code: number, max: number, min: number) => ({
    ...base,
    rss: null,
    airQuality: null,
    weather: {
      current: { tempC, feelsLikeC: tempC + 1, humidity: 48, windKmh: 9, code, isDay: true },
      daily: [0, 1, 2, 3].map((i) => ({ date: day(i), code: [code, 2, 1, 3][i]!, maxC: max + [0, 1, -1, 0][i]!, minC: min + [0, 0, 1, -1][i]! })),
      timezone: TZ,
      attribution: 'Open-Meteo.com',
    },
  });
  const batch = db.batch();
  batch.set(db.doc(paths.providerCache('w_18.52_73.86')), weather(27, 1, 29, 14)); // Pune
  batch.set(db.doc(paths.providerCache('w_19.08_72.88')), weather(30, 2, 32, 20)); // Mumbai
  batch.set(db.doc(paths.providerCache('a_28.61_77.21')), {
    ...base,
    weather: null,
    rss: null,
    airQuality: {
      index: { code: 'ind_cpcb', name: 'NAQI (IN)', aqi: 186, display: '186', category: 'Moderate air quality', color: '#F0A000', dominantPollutant: 'PM2.5' },
      regionCode: 'in',
      measuredAt: new Date(Math.floor(now / HOUR) * HOUR).toISOString(),
      attribution: 'Google Maps',
    },
  });
  const rssKey = (state.rssCacheKey as string | undefined) ?? null;
  if (rssKey) {
    batch.set(db.doc(paths.providerCache(rssKey)), {
      ...base,
      weather: null,
      airQuality: null,
      rss: {
        feedTitle: 'Demo Retail - Store News',
        items: [
          'New Year Mega Sale starts 1 January: up to 60% off across the store',
          'Winter Collection 2026 now available in all four stores',
          'Loyalty Club members earn double points every weekend',
          'Bengaluru flagship store now open till 11 PM on Fridays and Saturdays',
          'Free gift wrapping at the billing counter this festive season',
          'Cafe combo of the day: filter coffee and samosa at ₹99',
        ].map((title, i) => ({ title, publishedAt: now - (i + 1) * 3 * HOUR })),
      },
    });
  }
  const sources = (state.dataSources as Record<string, string> | undefined) ?? {};
  for (const id of Object.values(sources)) batch.update(db.doc(paths.dataSource(orgId!, id)), { lastFetch: { at: now - 4 * MIN, ok: true, error: null } });
  await batch.commit();
}

// ---------------------------------------------------------------- run

if (TOUCH) {
  await touch();
  process.exit(0);
}

console.log(`Filling "${org.name}" (${orgId}) with demo content…`);

// ---- plan: switch on everything the demo shows (emulator data only)
await once('entitlements', 0, async () => {
  const wanted: FeatureKey[] = ['report.proofOfPlay', 'screen.diagnostics', 'api.keys', 'api.webhooks', 'screen.multiSync', 'interactive.touch', 'sensor.mqtt'];
  const catalog = ((await db.doc(paths.featureCatalog()).get()).data()?.features ?? {}) as Record<string, string>;
  for (const key of wanted) {
    if (catalog[key] !== 'ga') await setFeatureRelease(deps, admin, { key, releaseStatus: 'ga', reason: 'Demo seed: released in the local emulator' });
  }
  await setEntitlementOverrides(deps, admin, {
    orgId,
    grant: wanted,
    revoke: [],
    limits: { users: 25, storageGB: 50, sensorDevices: 10, apiCallsPerDay: 10_000, retentionDays: 90 },
    reason: 'Demo seed: full feature set for the sample organization',
  });
  const ent = (await db.doc(paths.orgEntitlements(orgId)).get()).data() as EntitlementsDoc;
  const missing = wanted.filter((k) => !ent.features.includes(k));
  if (missing.length) console.warn(`  ! Still not in the plan: ${missing.join(', ')}`);
  return { features: ent.features.length };
});

// ---- sites and groups (40 days ago)
const sites = await once('sites', 40, async () => {
  const out: Record<string, string> = {};
  for (const s of SITES) out[s.key] = (await upsertSite(deps, owner, { orgId, name: s.name, address: s.address, timezone: TZ })).siteId;
  return out;
});
const groups = await once('groups', 40, async () => {
  const out: Record<string, string> = {};
  for (const g of GROUPS) out[g.key] = (await upsertScreenGroup(deps, owner, { orgId, name: g.name, siteId: null, description: g.description })).groupId;
  return out;
}, 20);

// ---- team (39 days ago): four colleagues with different roles; a fifth is invited at the end
interface SeedMember { uid: string; email: string }
const team = await once('team', 39, async () => {
  const { roleId } = await saveRole(deps, owner, {
    orgId,
    name: 'Store Manager',
    description: 'Looks after the screens and sensors of one store',
    permissions: ['member.view', 'screen.view', 'screen.command', 'media.view', 'sensor.view', 'report.view'],
  });
  const people = [
    { key: 'priya', email: 'priya.sharma@demoretail.test', name: 'Priya Sharma', role: 'admin' as const, siteScope: [] as string[] },
    { key: 'rahul', email: 'rahul.mehta@demoretail.test', name: 'Rahul Mehta', role: 'editor' as const, siteScope: [] },
    { key: 'ananya', email: 'ananya.iyer@demoretail.test', name: 'Ananya Iyer', role: 'approver' as const, siteScope: [] },
    { key: 'vikram', email: 'vikram.singh@demoretail.test', name: 'Vikram Singh', role: 'custom' as const, siteScope: [sites.delhi!] },
  ];
  const out: Record<string, SeedMember> = {};
  for (const p of people) {
    // Emulator-only accounts with a random password nobody needs: they exist to fill the team page.
    const user = await auth.getUserByEmail(p.email).catch(() => auth.createUser({ email: p.email, password: randomBytes(18).toString('base64url'), emailVerified: true, displayName: p.name }));
    const { token } = await inviteMember(deps, owner, { orgId, email: p.email, role: p.role, siteScope: p.siteScope, ...(p.role === 'custom' ? { customRoleId: roleId } : {}) });
    clock.offset -= 3 * HOUR; // accepted a few hours later
    await acceptInvite(deps, { uid: user.uid, email: p.email, emailVerified: true, platformRole: null }, { token });
    out[p.key] = { uid: user.uid, email: p.email };
  }
  return { roleId, ...out } as { roleId: string } & Record<string, SeedMember>;
});
const actorOf = (m: SeedMember): Actor => ({ uid: m.uid, email: m.email, emailVerified: true, platformRole: null });

// ---- integrations (38 days ago)
const dataSources = await once('dataSources', 38, async () => {
  const save = async (input: Parameters<typeof saveDataSource>[2]) => (await saveDataSource(deps, owner, input)).dataSourceId;
  const rssUrl = 'https://news.demoretail.example/store-news.xml';
  const out = {
    punePlace: await save({ orgId, name: 'Weather - Pune', type: 'weather', config: { placeName: 'Pune, Maharashtra', latitude: 18.5204, longitude: 73.8567 } }),
    mumbaiPlace: await save({ orgId, name: 'Weather - Mumbai', type: 'weather', config: { placeName: 'Mumbai, Maharashtra', latitude: 19.076, longitude: 72.8777 } }),
    delhiAir: await save({ orgId, name: 'Air quality - New Delhi', type: 'air_quality', config: { placeName: 'New Delhi, Delhi', latitude: 28.6139, longitude: 77.209 } }),
    news: await save({ orgId, name: 'Store news feed', type: 'rss', config: { url: rssUrl, maxItems: 6 } }),
  };
  const { cacheKey } = await import('../src/integrations/cache');
  state.rssCacheKey = cacheKey({ type: 'rss', config: { url: rssUrl, maxItems: 6 } } as Parameters<typeof cacheKey>[0]);
  await stateRef.set({ steps: { rssCacheKey: state.rssCacheKey } }, { merge: true });
  return out;
});
await seedProviderCache();

// ---- content library (37 days ago)
const folders = await once('folders', 37, async () => ({
  campaigns: (await upsertFolder(deps, owner, { orgId, name: 'Campaigns' })).folderId,
  menus: (await upsertFolder(deps, owner, { orgId, name: 'Menu boards' })).folderId,
  videos: (await upsertFolder(deps, owner, { orgId, name: 'Brand videos' })).folderId,
}));
const media: Record<string, string> = {};
for (const [i, m] of MEDIA.entries()) {
  media[m.key] = await once(`media:${m.key}`, 37, () => uploadMedia(m, folders[m.folder]), 30 + i * 4);
}
const img = (key: string, durationSec = 10) => ({ content: { kind: 'media' as const, mediaId: media[key]! }, durationSec, transition: 'fade' as const });
const withIds = <T,>(items: T[]) => items.map((it, i) => ({ id: `i${i + 1}`, ...it }));

// ---- playlists of media (36 days ago)
const festive = await once('playlist:festive', 36, async () =>
  (await savePlaylist(deps, owner, {
    orgId,
    name: 'Festive Promotions',
    items: withIds([img('diwali'), img('film', 12), img('newyear'), img('b2g1'), img('loyalty', 8), img('welcome', 8)]),
  })).playlistId,
);
const arrivals = await once('playlist:arrivals', 36, async () =>
  (await savePlaylist(deps, owner, {
    orgId,
    name: 'New Arrivals Loop',
    items: withIds([img('arrivals'), img('lookbook', 10), img('winter'), img('timings', 8)]),
  })).playlistId,
  10,
);

// ---- layouts (36 days ago)
const text = (t: string, style: Record<string, unknown>) => ({ kind: 'widget' as const, widget: { type: 'text' as const, text: t, style } });
const layouts = await once('layouts', 36, async () => {
  const save = async (layout: Parameters<typeof saveLayout>[2]['layout']) => (await saveLayout(deps, owner, { orgId, layout })).layoutId;
  const full = await save({
    name: 'Full screen promo',
    canvas: { width: 1920, height: 1080, orientation: 'landscape', background: '#000000' },
    zones: [{ id: 'z1', name: 'Main', x: 0, y: 0, w: 1, h: 1, z: 0, content: { kind: 'playlist', playlistId: festive } }],
  });
  const split = await save({
    name: 'Two zones - offers and new arrivals',
    canvas: { width: 1920, height: 1080, orientation: 'landscape', background: '#0B1220' },
    zones: [
      { id: 'z1', name: 'Left - offer', x: 0, y: 0, w: 0.5, h: 1, z: 0, content: { kind: 'media', mediaId: media.diwali!, fit: 'cover' } },
      { id: 'z2', name: 'Right - new arrivals', x: 0.5, y: 0, w: 0.5, h: 1, z: 1, content: { kind: 'playlist', playlistId: arrivals } },
    ],
  });
  const lShape = await save({
    name: 'L-shape with ticker',
    canvas: { width: 1920, height: 1080, orientation: 'landscape', background: '#0B1220' },
    zones: [
      { id: 'z1', name: 'Main', x: 0, y: 0, w: 0.75, h: 0.85, z: 0, content: { kind: 'playlist', playlistId: festive } },
      { id: 'z2', name: 'Clock', x: 0.75, y: 0, w: 0.25, h: 0.2, z: 1, content: { kind: 'widget', widget: { type: 'clock', format: 'time', timezone: TZ, seconds: false, style: { bold: true, color: '#FFFFFF', background: '#111827', align: 'center', fontScale: 0.5 } } } },
      { id: 'z3', name: 'Weather', x: 0.75, y: 0.2, w: 0.25, h: 0.35, z: 2, content: { kind: 'widget', widget: { type: 'weather', dataSourceId: dataSources.punePlace, layout: 'forecast', style: { color: '#FFFFFF', background: '#1E3A8A' } } } },
      { id: 'z4', name: 'Scan for offers', x: 0.75, y: 0.55, w: 0.25, h: 0.3, z: 3, content: { kind: 'widget', widget: { type: 'qr', value: 'https://www.demoretail.example/offers', foreground: '#111827', background: '#FFFFFF' } } },
      { id: 'z5', name: 'Ticker', x: 0, y: 0.85, w: 1, h: 0.15, z: 4, content: { kind: 'widget', widget: { type: 'rss', dataSourceId: dataSources.news, itemDurationSec: 8, showFeedTitle: false, style: { bold: true, color: '#FFFFFF', background: '#B4232A', fontScale: 0.4 } } } },
    ],
  });
  const menu = await save({
    name: 'Portrait menu board',
    canvas: { width: 1080, height: 1920, orientation: 'portrait', background: '#1C1410' },
    zones: [
      { id: 'z1', name: 'Header', x: 0, y: 0, w: 1, h: 0.12, z: 0, content: text('Demo Retail Café', { bold: true, color: '#FDE68A', background: '#3F2A1D', align: 'center', fontScale: 0.45 }) },
      {
        id: 'z2',
        name: 'Menu',
        x: 0,
        y: 0.12,
        w: 1,
        h: 0.48,
        z: 1,
        content: {
          kind: 'widget',
          widget: {
            type: 'table',
            columns: ['Item', 'Regular', 'Large'],
            rows: [
              ['Filter Coffee', '₹60', '₹90'],
              ['Masala Chai', '₹40', '₹60'],
              ['Cappuccino', '₹140', '₹180'],
              ['Cold Coffee', '₹160', '₹200'],
              ['Samosa (2 pcs)', '₹50', '-'],
              ['Paneer Sandwich', '₹120', '-'],
              ['Chocolate Brownie', '₹110', '-'],
            ].map((cells) => ({ cells })),
            style: { color: '#FFFFFF', background: '#1C1410', fontScale: 0.06 },
          },
        },
      },
      { id: 'z3', name: 'Offer', x: 0, y: 0.6, w: 1, h: 0.4, z: 2, content: { kind: 'media', mediaId: media.coffee!, fit: 'cover' } },
    ],
  });
  return { full, split, lShape, menu };
}, 30);

// ---- playlists that use layouts (35 days ago)
const mainLoop = await once('playlist:main', 35, async () =>
  (await savePlaylist(deps, owner, {
    orgId,
    name: 'Store Main Loop',
    items: withIds([
      { content: { kind: 'layout' as const, layoutId: layouts.lShape }, durationSec: 45, transition: 'fade' as const },
      { content: { kind: 'layout' as const, layoutId: layouts.split }, durationSec: 20, transition: 'fade' as const },
      img('winter'),
      img('timings', 8),
    ]),
  })).playlistId,
);
const cafe = await once('playlist:cafe', 35, async () =>
  (await savePlaylist(deps, owner, {
    orgId,
    name: 'Cafe Menu',
    items: withIds([
      { content: { kind: 'layout' as const, layoutId: layouts.menu }, durationSec: 30, transition: 'fade' as const },
      img('menu', 12),
      img('coffee', 10),
    ]),
  })).playlistId,
  10,
);
const playlists: Record<PlaylistKey, string> = { festive, arrivals, main: mainLoop, cafe };

// ---- screens (34 days ago): real registration, pairing and first heartbeat
const req = (s: { deviceId: string; secret: string }, body: unknown): ApiRequest => ({
  method: 'POST',
  path: '',
  headers: { authorization: `Device ${s.deviceId}:${s.secret}` },
  body,
  ip: '10.20.0.1',
});
async function heartbeat(s: SeedScreen, spec: ScreenSpec, appVersion: string, errors: string[] = []): Promise<void> {
  const screen = (await db.doc(paths.screen(orgId!, s.screenId)).get()).data() as ScreenDoc;
  const r = rng(s.key);
  const playing = screen.manifestVersion > 0 ? { playlistId: playlists[spec.playlist], itemId: 'i1', source: spec.playlist === 'cafe' ? 'default' : 'schedule' } : null;
  const res = await deviceHeartbeat(
    deps,
    req(s, {
      appVersion,
      display: spec.hw.display,
      storageFreeMb: 3200 + Math.round(r() * 9000),
      playing,
      manifestVersion: screen.manifestVersion || null,
      errors,
      vitals: { memAvailMb: 700 + Math.round(r() * 1400), memTotalMb: r() > 0.5 ? 4096 : 2048, deviceUptimeMin: 2000 + Math.round(r() * 30000), appUptimeMin: 300 + Math.round(r() * 9000), network: r() > 0.4 ? 'ethernet' : 'wifi' },
    }),
  );
  if (res.status !== 200) throw new Error(`Heartbeat of ${spec.name} failed: ${JSON.stringify(res.body)}`);
}

const screens = await once('screens', 34, async () => {
  const out: SeedScreen[] = [];
  for (const [i, spec] of SCREENS.entries()) {
    const reg = await registerDevice(deps, { method: 'POST', path: '', headers: {}, body: { hardware: spec.hw }, ip: `10.20.${Math.floor(i / 10)}.${i + 10}` });
    if (reg.status !== 201) throw new Error(`Could not register a player: ${JSON.stringify(reg.body)}`);
    const { deviceId, deviceSecret, pairingCode } = reg.body as { deviceId: string; deviceSecret: string; pairingCode: string };
    const fields = {
      orgId,
      name: spec.name,
      siteId: sites[spec.site]!,
      groupIds: spec.groups.map((g) => groups[g]!),
      orientation: spec.h > spec.w ? ('portrait' as const) : ('landscape' as const),
      resolution: { width: spec.w, height: spec.h },
      rotation: 0 as const,
    };
    const { screenId } = await claimDevice(deps, owner, { ...fields, pairingCode });
    await updateScreen(deps, owner, { ...fields, screenId, defaultPlaylistId: spec.playlist === 'cafe' ? cafe : mainLoop });
    const seeded = { key: spec.key, screenId, deviceId, secret: deviceSecret };
    await heartbeat(seeded, spec, '0.19.0');
    out.push(seeded);
    clock.offset -= 25 * MIN; // installed one after the other
  }
  return out;
});
const screenOf = (key: string) => screens.find((s) => s.key === key)!;
const specOf = (key: string) => SCREENS.find((s) => s.key === key)!;

// ---- schedules and first publish (33 days ago)
const today = localDateHour(Date.now(), TZ).date;
const dateOffset = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
await once('schedules', 33, async () => {
  const base = { orgId, timezone: TZ, startDate: null, endDate: null, daysOfWeek: [] as number[], windowStart: null, windowEnd: null, enabled: true };
  return {
    allDay: (await saveSchedule(deps, owner, { ...base, name: 'All day - Store main loop', playlistId: mainLoop, target: { kind: 'all' }, priority: 10 })).scheduleId,
    morning: (await saveSchedule(deps, owner, { ...base, name: 'Morning - New arrivals (9 AM to 12 PM)', playlistId: arrivals, target: { kind: 'groups', ids: [groups.entrance!, groups.instore!] }, priority: 30, windowStart: '09:00', windowEnd: '12:00' })).scheduleId,
    evening: (await saveSchedule(deps, owner, { ...base, name: 'Evening rush - Festive promotions (5 PM to 10 PM)', playlistId: festive, target: { kind: 'sites', ids: [sites.pune!, sites.mumbai!, sites.delhi!] }, priority: 30, windowStart: '17:00', windowEnd: '22:00' })).scheduleId,
    weekend: (await saveSchedule(deps, owner, { ...base, name: 'Weekend campaign - New Year Mega Sale', playlistId: festive, target: { kind: 'all' }, priority: 60, daysOfWeek: [0, 6], startDate: dateOffset(-12), endDate: dateOffset(16) })).scheduleId,
    cafeHours: (await saveSchedule(deps, owner, { ...base, name: 'Cafe menu boards - opening hours', playlistId: cafe, target: { kind: 'groups', ids: [groups.menu!] }, priority: 40, windowStart: '08:00', windowEnd: '21:00' })).scheduleId,
    diwali: (await saveSchedule(deps, owner, { ...base, name: 'Diwali week takeover (ended)', playlistId: festive, target: { kind: 'all' }, priority: 80, startDate: dateOffset(-58), endDate: dateOffset(-50), enabled: false })).scheduleId,
  };
});
await once('publish:first', 33, async () => (await publishScreens(deps, owner, { orgId, screenIds: [] })).published, 60);

// ---- video wall and mirrored entrances (20 days ago)
await once('syncGroups', 20, async () => ({
  wall: (await saveSyncGroup(deps, owner, {
    orgId,
    name: 'Bengaluru Atrium Video Wall (2 x 2)',
    mode: 'wall',
    playlistId: arrivals,
    rows: 2,
    cols: 2,
    members: [1, 2, 3, 4].map((n, i) => ({ screenId: screenOf(`blr-wall-${n}`).screenId, row: Math.floor(i / 2), col: i % 2 })),
    enabled: true,
  })).groupId,
  mirror: (await saveSyncGroup(deps, owner, {
    orgId,
    name: 'Entrance LEDs in sync',
    mode: 'mirror',
    playlistId: festive,
    rows: 1,
    cols: 1,
    members: ['pune-entrance', 'mumbai-entrance', 'delhi-entrance'].map((k) => ({ screenId: screenOf(k).screenId, row: 0, col: 0 })),
    enabled: true,
  })).groupId,
}));

// ---- sensors (18 days ago) with a few alert episodes
const sensors = await once('sensors', 18, async () => {
  const device = async (name: string, siteId: string, offlineAfterMin: number) =>
    (await saveSensorDevice(deps, owner, { orgId, name, siteId, offlineAfterMin, enabled: true, transport: 'http', mqttBrokerId: null })).sensorDeviceId;
  const channel = (sensorDeviceId: string, channelId: string, name: string, unit: string, extra: Partial<Parameters<typeof saveSensorChannel>[2]> = {}) =>
    saveSensorChannel(deps, owner, { orgId, sensorDeviceId, channelId, isNew: true, name, unit, valueType: 'number', min: null, max: null, staleAfterSec: 3 * 86_400, alertRules: [], mqtt: null, ...extra });
  const cold = await device('Pune Cafe - Cold Room', sites.pune!, 1440);
  await channel(cold, 'temp', 'Temperature', '°C', { min: -30, max: 60, alertRules: [{ id: 'too-warm', label: 'Cold room too warm', operator: '>', value: 8, severity: 'critical', hysteresis: 0.5 }] });
  await channel(cold, 'humidity', 'Humidity', '%', { min: 0, max: 100, alertRules: [{ id: 'humid', label: 'High humidity', operator: '>', value: 75, severity: 'warning', hysteresis: 2 }] });
  await channel(cold, 'door', 'Door open', '', { valueType: 'boolean' });
  const ambience = await device('Mumbai Store - Footfall and Ambience', sites.mumbai!, 1440);
  await channel(ambience, 'temp', 'Store temperature', '°C', { min: -10, max: 60, alertRules: [{ id: 'warm', label: 'Store too warm', operator: '>', value: 30, severity: 'warning', hysteresis: 0.5 }] });
  await channel(ambience, 'footfall', 'Footfall per hour', 'people', { min: 0, max: 5000 });
  await channel(ambience, 'co2', 'CO2', 'ppm', { min: 0, max: 5000, alertRules: [{ id: 'stuffy', label: 'Poor ventilation', operator: '>', value: 1200, severity: 'warning', hysteresis: 50 }] });
  const rack = await device('Delhi Store - Server Rack', sites.delhi!, 30);
  await channel(rack, 'temp', 'Rack temperature', '°C', { min: -10, max: 90, alertRules: [{ id: 'hot', label: 'Rack overheating', operator: '>', value: 40, severity: 'critical', hysteresis: 1 }] });
  return { cold, ambience, rack, warmSince: Date.now() - 20 * HOUR, humidSince: Date.now() - 2 * HOUR } satisfies SeedSensors;
});
const send = async (sensorDeviceId: string, readings: Array<{ channel: string; value: number | boolean }>) => {
  const res = await ingestReadings(deps, orgId, sensorDeviceId, { fw: '1.4.2', readings }, { kind: 'http' });
  if (res.status !== 200) throw new Error(`Sensor reading rejected: ${JSON.stringify(res.body)}`);
};
await once('sensors:first', 17, async () => {
  await send(sensors.cold, [{ channel: 'temp', value: 4.2 }, { channel: 'humidity', value: 61 }, { channel: 'door', value: false }]);
  await send(sensors.ambience, [{ channel: 'temp', value: 25.8 }, { channel: 'footfall', value: 84 }, { channel: 'co2', value: 690 }]);
  await send(sensors.rack, [{ channel: 'temp', value: 27.4 }]);
});
// The cold room logger lost power for a day and a half; the rack sensor dropped off Wi-Fi.
await once('sensors:offline', 14, async () => runSensorMonitor(deps));
await once('sensors:back', 13, async () => {
  await send(sensors.cold, [{ channel: 'temp', value: 4.6 }, { channel: 'humidity', value: 64 }, { channel: 'door', value: false }]);
  await send(sensors.ambience, [{ channel: 'temp', value: 26.1 }, { channel: 'footfall', value: 112 }, { channel: 'co2', value: 720 }]);
  await send(sensors.rack, [{ channel: 'temp', value: 28.0 }]);
});
const openAlerts = async () => (await db.collection(paths.alerts(orgId)).where('status', '==', 'open').get()).docs.map((d) => d.data() as AlertDoc);
// Cold room door left open: critical alert, acknowledged by the admin, back to normal 40 minutes later.
await once('sensors:warm', 5, async () => {
  await send(sensors.cold, [{ channel: 'temp', value: 9.6 }, { channel: 'humidity', value: 66 }, { channel: 'door', value: true }]);
  const alert = (await openAlerts()).find((a) => a.sensorDeviceId === sensors.cold && a.ruleId === 'too-warm');
  clock.offset -= 9 * MIN;
  if (alert) await acknowledgeAlert(deps, actorOf(team.priya!), { orgId, alertId: alert.id });
  clock.offset -= 31 * MIN;
  await send(sensors.cold, [{ channel: 'temp', value: 5.1 }, { channel: 'humidity', value: 64 }, { channel: 'door', value: false }]);
});
await once('sensors:rackLast', 2, async () => send(sensors.rack, [{ channel: 'temp', value: 29.3 }]));
// Still open today: the Mumbai store is too warm (acknowledged) and the cold room is humid.
await once('sensors:mumbaiWarm', 0, async () => {
  clock.offset = 20 * HOUR;
  await send(sensors.ambience, [{ channel: 'temp', value: 31.4 }, { channel: 'footfall', value: 96 }, { channel: 'co2', value: 760 }]);
  clock.offset = 19 * HOUR;
  const alert = (await openAlerts()).find((a) => a.sensorDeviceId === sensors.ambience && a.ruleId === 'warm');
  if (alert) await acknowledgeAlert(deps, owner, { orgId, alertId: alert.id });
});

// ---- operations history
await once('support', 16, async () => {
  const { grantId } = await requestSupportAccess(deps, admin, { orgId, level: 'view', hours: 4, reason: 'Help with setting up the Bengaluru video wall' });
  clock.offset -= 35 * MIN;
  await respondSupportRequest(deps, owner, { orgId, grantId, approve: true });
  return grantId;
});
await once('playerUpdate', 12, async () => {
  for (const s of screens) {
    await heartbeat(s, specOf(s.key), PLAYER_VERSION);
    clock.offset -= 7 * MIN;
  }
});
await once('publish:second', 10, async () => (await publishScreens(deps, owner, { orgId, screenIds: [] })).published);
await once('emergency', 9, async () => {
  const { emergencyId } = await triggerEmergency(deps, owner, {
    orgId,
    name: 'Fire drill - Mumbai Palladium',
    content: { kind: 'message', text: 'Fire drill in progress. Please walk to the nearest exit and follow the staff instructions.', background: '#B91C1C', color: '#FFFFFF' },
    target: { kind: 'sites', ids: [sites.mumbai!] },
    durationMinutes: 30,
    confirm: EMERGENCY_CONFIRM_PHRASE,
  });
  clock.offset -= 14 * MIN;
  await endEmergency(deps, owner, { orgId, emergencyId });
  return emergencyId;
});
await once('approvals:on', 8, async () => updateOrgSettings(deps, owner, { orgId, name: org.name, timezone: org.timezone, requirePublishApproval: true, emailNotifications: true }));
await once('approvals:approved', 6, async () => {
  const { approvalId } = await publishScreens(deps, actorOf(team.rahul!), { orgId, screenIds: ['pune-entrance', 'pune-window', 'pune-menu'].map((k) => screenOf(k).screenId), note: 'Winter Collection creatives added for the Pune store' });
  clock.offset -= 50 * MIN;
  if (approvalId) await reviewPublish(deps, actorOf(team.ananya!), { orgId, approvalId, decision: 'approve', note: 'Looks good, approved for Pune' });
  return approvalId ?? 'published';
});
await once('approvals:rejected', 4, async () => {
  const { approvalId } = await publishScreens(deps, actorOf(team.rahul!), { orgId, screenIds: [screenOf('delhi-entrance').screenId], note: 'Clearance sale banner for Delhi' });
  clock.offset -= 2 * HOUR;
  if (approvalId) await reviewPublish(deps, actorOf(team.ananya!), { orgId, approvalId, decision: 'reject', note: 'Prices on the banner are not final yet' });
  return approvalId ?? 'published';
});

// A short outage last week on the Pune window display (history and notifications).
await once('outage', 7, async () => {
  const s = screenOf('pune-window');
  const went = deps.now();
  const back = went + 95 * MIN;
  const batch = db.batch();
  const events = db.collection(paths.screenEvents(orgId, s.screenId));
  const expiresAt = new Date(Date.now() + 30 * DAY);
  batch.create(events.doc(), { type: 'offline', at: went, message: null, expiresAt });
  batch.create(events.doc(), { type: 'online', at: back, message: null, expiresAt });
  notify(batch, db, orgId, 'screen_offline', { screen: specOf(s.key).name, lastSeen: went }, '/screens', went + 13 * MIN);
  notify(batch, db, orgId, 'screen_online', { screen: specOf(s.key).name }, '/screens', back);
  await batch.commit();
});

// ---- developers: API keys and a webhook (15 days ago)
await once('api', 15, async () => {
  const pos = await createApiKey(deps, owner, { orgId, name: 'POS integration', scopes: ['screens:read', 'reports:read'] });
  const ops = await createApiKey(deps, owner, { orgId, name: 'Mall operations dashboard', scopes: ['screens:read', 'screens:command', 'emergency:write'] });
  const old = await createApiKey(deps, owner, { orgId, name: 'Agency test key', scopes: ['content:publish'] });
  clock.offset -= 2 * DAY;
  await revokeApiKey(deps, owner, { orgId, keyId: old.keyId });
  const { webhookId } = await saveWebhook(deps, owner, {
    orgId,
    url: 'https://hooks.demoretail.example/wallx-play',
    events: ['screen.offline', 'screen.online', 'sensor.alert', 'sensor.recovered', 'emergency.started', 'emergency.ended'],
    active: true,
  });
  return { pos: pos.keyId, ops: ops.keyId, old: old.keyId, webhookId };
}).then(async (api) => {
  // Usage as the public API and the webhook sender would have recorded it.
  const now = Date.now();
  const batch = db.batch();
  batch.update(db.doc(paths.apiKey(orgId, api.pos)), { lastUsedAt: now - 6 * MIN });
  batch.update(db.doc(paths.apiKey(orgId, api.ops)), { lastUsedAt: now - 3 * HOUR });
  const day = new Date(now).toISOString().slice(0, 10);
  batch.set(db.doc(paths.apiUsage(orgId, day)), { orgId, day, calls: 1284, expiresAt: new Date(now + 40 * DAY) });
  const deliveries = [
    { event: 'ping', ago: 14 * DAY, ok: true, status: 200 },
    { event: 'emergency.started', ago: 9 * DAY, ok: true, status: 200 },
    { event: 'emergency.ended', ago: 9 * DAY - 14 * MIN, ok: true, status: 200 },
    { event: 'screen.offline', ago: 7 * DAY, ok: true, status: 200 },
    { event: 'screen.online', ago: 7 * DAY - 95 * MIN, ok: true, status: 200 },
    { event: 'sensor.alert', ago: 5 * DAY, ok: false, status: 503 },
    { event: 'sensor.recovered', ago: 5 * DAY - 40 * MIN, ok: true, status: 200 },
    { event: 'screen.offline', ago: 3 * DAY, ok: true, status: 200 },
    { event: 'sensor.alert', ago: 20 * HOUR, ok: true, status: 200 },
    { event: 'screen.offline', ago: 5 * HOUR - 13 * MIN, ok: true, status: 200 },
  ];
  deliveries.forEach((d, i) =>
    batch.set(db.doc(`${paths.webhookDeliveries(orgId, api.webhookId)}/demo-${i}`), {
      event: d.event,
      at: now - d.ago,
      ok: d.ok,
      status: d.status,
      error: d.ok ? null : 'The address answered 503 Service Unavailable.',
      attempts: d.ok ? 1 : 3,
      durationMs: 140 + Math.round(noise('hook', i) * 400),
      expiresAt: new Date(now + 14 * DAY),
    }),
  );
  const last = deliveries[deliveries.length - 1]!;
  batch.update(db.doc(paths.webhook(orgId, api.webhookId)), { failures: 0, lastDelivery: { at: now - last.ago, ok: true, status: 200, error: null } });
  await batch.commit();
});

// ---- billing: a request to WallX (3 days ago)
await once('billingRequest', 3, async () =>
  (await requestBillingChange(deps, owner, { orgId, kind: 'add_screens', quantity: 20, message: 'We are opening two more stores in Hyderabad and Chennai in February and need 8 more screens.' })).requestId,
);

// ---- latest publish and remote commands (yesterday)
await once('publish:third', 1, async () => (await publishScreens(deps, owner, { orgId, screenIds: [] })).published);
await once('commands', 1, async () => {
  const s = screenOf('pune-entrance');
  const sendAndFinish = async (target: SeedScreen, type: 'refresh' | 'screenshot' | 'diagnostics' | 'restart_app', result: Record<string, unknown> | null, jpeg: Buffer | null) => {
    const { commandId } = await sendScreenCommand(deps, owner, { orgId, screenId: target.screenId, type });
    clock.offset -= MIN;
    await takePendingCommands(deps, orgId, target.screenId);
    await completeCommand(deps, orgId, target.screenId, { id: commandId, status: 'done', result, screenshotJpegBase64: jpeg ? jpeg.toString('base64') : null });
  };
  const shot = await sharp(Buffer.from(posterSvg({ ...MEDIA[0]!, w: 1280, h: 720 }))).jpeg({ quality: 80 }).toBuffer();
  await sendAndFinish(s, 'refresh', null, null);
  await sendAndFinish(s, 'screenshot', null, shot);
  await sendAndFinish(s, 'diagnostics', { appVersion: PLAYER_VERSION, network: 'ethernet', ip: '192.168.1.42', storageFreeMb: 9120, cachedMedia: 12, cpuTempC: 51, uptimeHours: 212 }, null);
  await sendAndFinish(screenOf('pune-menu'), 'restart_app', null, null);
}, 180);

// ---- today: offline screens went silent, the others are online; one reports errors
await once('lastSeen:offline', 0, async () => {
  for (const spec of SCREENS.filter((x) => x.offlineHours)) {
    clock.offset = spec.offlineHours! * HOUR;
    await heartbeat(screenOf(spec.key), spec, PLAYER_VERSION);
  }
});
clock.offset = 0;
for (const spec of SCREENS.filter((x) => !x.offlineHours && !x.errors)) await heartbeat(screenOf(spec.key), spec, PLAYER_VERSION);
await once('errors', 0, async () => {
  const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
  await heartbeat(screenOf('pune-menu'), specOf('pune-menu'), PLAYER_VERSION, [
    `${iso(50 * MIN)} Could not download "Fresh Coffee Combo.png": connection timed out (will retry)`,
    `${iso(20 * MIN)} Low storage: 412 MB free, old media was removed from the cache`,
  ]);
});
await refreshSensors();
await once('pending', 0, async () => {
  const { approvalId } = await publishScreens(deps, actorOf(team.rahul!), { orgId, screenIds: [screenOf('blr-menu').screenId, screenOf('pune-menu').screenId], note: 'Updated cafe menu prices for January' });
  const { inviteId } = await inviteMember(deps, owner, { orgId, email: 'neha.kapoor@demoretail.test', role: 'viewer', siteScope: [] });
  return { approvalId: approvalId ?? null, inviteId };
});
// What the scheduled monitor does in production: offline alerts for silent screens and sensors.
await once('monitor', 0, async () => runMonitor(deps));
await touch();

// Older notifications were already read by the owner.
const notes = await db.collection(paths.notifications(orgId)).get();
{
  const batch = db.batch();
  for (const d of notes.docs) {
    const n = d.data() as NotificationDoc;
    if (n.createdAt < Date.now() - 2 * DAY && !n.readBy.includes(owner.uid)) batch.update(d.ref, { readBy: [...n.readBy, owner.uid] });
  }
  await batch.commit();
}

// ---- proof of play and uptime for the last 30 days (what players would have uploaded)
{
  const now = Date.now();
  const ent = (await db.doc(paths.orgEntitlements(orgId)).get()).data() as EntitlementsDoc;
  const keepDays = ent.limits.retentionDays ?? 365;
  const items: Record<string, Array<{ key: string; durationSec: number }>> = {};
  for (const [key, id] of Object.entries(playlists)) {
    const p = (await db.doc(paths.playlist(orgId, id)).get()).data() as PlaylistDoc;
    items[key] = p.items.flatMap((it) =>
      it.content.kind === 'media' ? [{ key: `media_${it.content.mediaId}`, durationSec: it.durationSec }] : it.content.kind === 'layout' ? [{ key: `layout_${it.content.layoutId}`, durationSec: it.durationSec }] : [],
    );
  }
  // Screens in a sync group play the group's playlist.
  const plays: Record<string, PlaylistKey> = Object.fromEntries(SCREENS.map((s) => [s.key, s.playlist]));
  let batch = db.batch();
  let written = 0;
  for (const spec of SCREENS) {
    const s = screenOf(spec.key);
    const doc = (await db.doc(paths.screen(orgId, s.screenId)).get()).data() as ScreenDoc;
    const silentFrom = spec.offlineHours ? now - spec.offlineHours * HOUR : Infinity;
    const list = items[plays[spec.key]!]!;
    const loopSec = list.reduce((n, it) => n + it.durationSec, 0);
    for (let back = STATS_DAYS - 1; back >= 0; back--) {
      const date = dateOffset(-back);
      const dayStart = localDayStart(date, TZ);
      const r = rng(`${spec.key}:${date}`);
      const weekend = [0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay());
      // Some days a screen loses its connection for an hour or two, or is switched off overnight.
      const outageHour = r() < 0.05 ? 10 + Math.floor(r() * 10) : -1;
      const offOvernight = r() < 0.08;
      const hours: Record<string, { plays: number; seconds: number }> = {};
      const uptime: Record<string, { on: number; online: number }> = {};
      const perItem: Record<string, { plays: number; seconds: number }> = {};
      let onSeconds = 0;
      let onlineSeconds = 0;
      for (let h = 0; h < 24; h++) {
        const start = dayStart + h * HOUR;
        if (start < doc.createdAt || start >= now || start >= silentFrom) continue;
        const part = Math.min(1, (Math.min(now, silentFrom) - start) / HOUR);
        const on = offOvernight && h < 7 ? 0 : Math.round(3600 * part);
        if (!on) continue;
        const online = h === outageHour ? Math.round(on * 0.2) : h === outageHour + 1 && r() < 0.5 ? Math.round(on * 0.6) : Math.round(on * (0.985 + r() * 0.015));
        const hh = String(h).padStart(2, '0');
        uptime[hh] = { on, online };
        onSeconds += on;
        onlineSeconds += online;
        // Content plays during opening hours (longer at weekends).
        if (h < 9 || h >= (weekend ? 23 : 22)) continue;
        const loops = (on / loopSec) * (0.92 + r() * 0.08);
        const hour = { plays: 0, seconds: 0 };
        for (const it of list) {
          const n = Math.max(1, Math.round(loops + (r() - 0.5)));
          const c = perItem[it.key] ?? { plays: 0, seconds: 0 };
          perItem[it.key] = { plays: c.plays + n, seconds: c.seconds + n * it.durationSec };
          hour.plays += n;
          hour.seconds += n * it.durationSec;
        }
        hours[hh] = hour;
      }
      if (!onSeconds) continue;
      const total = Object.values(hours).reduce((a, c) => ({ plays: a.plays + c.plays, seconds: a.seconds + c.seconds }), { plays: 0, seconds: 0 });
      const wentSilentToday = silentFrom >= dayStart && silentFrom < dayStart + DAY;
      const errors = spec.errors ? (back === 0 ? 2 : r() < 0.25 ? 1 + Math.floor(r() * 3) : 0) : r() < 0.04 ? 1 : 0;
      const offline = (outageHour >= 0 ? 1 : 0) + (wentSilentToday ? 1 : 0);
      batch.set(db.doc(paths.playStat(orgId, date, s.screenId)), {
        ...dayBase(date, s.screenId, doc.siteId, keepDays),
        ...total,
        items: perItem,
        hours,
        uptime,
        onSeconds,
        onlineSeconds,
        ...(errors ? { errors } : {}),
        ...(offline ? { offline } : {}),
        updatedAt: Math.min(now, dayStart + DAY + 10 * MIN),
      });
      if (++written % 300 === 0) {
        await batch.commit();
        batch = db.batch();
      }
    }
  }
  await batch.commit();
  console.log(`  ✓ proof of play: ${written} daily summaries`);
}

// ---------------------------------------------------------------- summary

const count = async (path: string) => (await db.collection(path).count().get()).data().count;
const entNow = (await db.doc(paths.orgEntitlements(orgId)).get()).data() as EntitlementsDoc;
const allScreens = (await db.collection(paths.screens(orgId)).get()).docs.map((d) => d.data() as ScreenDoc);
const fresh = (s: ScreenDoc) => !!s.lastSeen && Date.now() - s.lastSeen < 12.5 * MIN;
console.log('\nDemo organization is ready:');
console.table({
  sites: await count(paths.sites(orgId)),
  'screen groups': await count(paths.screenGroups(orgId)),
  screens: allScreens.length,
  'screens online': allScreens.filter(fresh).length,
  'screens offline': allScreens.filter((s) => !fresh(s)).length,
  'screens with errors': allScreens.filter((s) => s.health?.errors.length).length,
  media: await count(paths.mediaCol(orgId)),
  folders: await count(paths.folders(orgId)),
  layouts: await count(paths.layouts(orgId)),
  playlists: await count(paths.playlists(orgId)),
  schedules: await count(paths.schedules(orgId)),
  'sync groups': await count(paths.syncGroups(orgId)),
  'sensor devices': await count(paths.sensorDevices(orgId)),
  'data sources': await count(paths.dataSources(orgId)),
  alerts: await count(paths.alerts(orgId)),
  'alerts open': (await openAlerts()).length,
  notifications: notes.size,
  'play summaries': await count(paths.playStats(orgId)),
  members: await count(paths.members(orgId)),
  invites: await count(paths.invites(orgId)),
  'custom roles': await count(paths.roles(orgId)),
  'api keys': await count(paths.apiKeys(orgId)),
  webhooks: await count(paths.webhooks(orgId)),
  approvals: await count(paths.approvals(orgId)),
  emergencies: await count(paths.emergencies(orgId)),
  'billing requests': await count(paths.billingRequests(orgId)),
  'support grants': await count(paths.supportGrants(orgId)),
  'plan features': entNow.features.length,
});
console.log('Detail pages:');
console.log(`  /studio/${layouts.lShape}   (L-shape with ticker)`);
console.log(`  /studio/${layouts.menu}   (Portrait menu board)`);
console.log(`  /playlists/${mainLoop}   (Store Main Loop)`);
console.log(`  /sensors/${sensors.cold}   (Pune Cafe - Cold Room)`);
console.log(`  screen ids: ${screens.map((s) => `${s.key}=${s.screenId}`).join(', ')}`);

if (WATCH) {
  console.log('\nKeeping the screens online (Ctrl+C to stop)…');
  for (;;) {
    await new Promise((r) => setTimeout(r, 60_000));
    await touch();
  }
}
process.exit(0);
