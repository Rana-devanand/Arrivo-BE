import type { Companion } from '../domain/companion.js';
import { randomUUID } from 'node:crypto';

import type {
  JourneyPass,
  FamilyMember,
  AdminDevice,
  Meal,
  MealAnswerKind,
  PlaceAlertRecord,
  MealCheckin,
  NewPushReply,
  AdminNotificationRow,
  AdminUser,
  AuthUser,
  BillingTicket,
  Coupon,
  Household,
  PlanKey,
  Subscription,
  SystemSetting,
  Contact,
  ContactStatus,
  FollowedJourney,
  InviteInfo,
  Journey,
  JourneyStatus,
  LocationPoint,
  NewJourney,
  AppNotification,
  NewNotification,
  NewRecentPlace,
  NewSavedPlace,
  Profile,
  RecentPlace,
  SavedPlace,
  SafetyTimer,
  SosEvent,
  WatchLink,
} from '../types.js';
import type { Db, JourneyPatch, ListJourneysOptions, ProfilePatch } from './types.js';
import { phoneTaken } from '../lib/phone.js';

const OPEN: JourneyStatus[] = ['active', 'overdue'];

/**
 * In-memory Db for tests and local demos (no Supabase needed).
 * Accepts tokens of the form "dev:<name>". Refuses to run in production
 * (enforced in config).
 */
export class MemoryDb implements Db {
  profiles = new Map<string, Profile & { deletionRequested?: boolean; email?: string | null }>();
  contacts = new Map<
    string,
    Contact & {
      ownerId: string;
      contactUserId?: string | null;
      whatsapp?: { id: string; inAt: string | null; outAt: string | null };
    }
  >();
  journeys = new Map<string, Journey & { ownerId: string }>();
  points = new Map<string, LocationPoint[]>();
  links = new Map<string, WatchLink>();
  sos: (SosEvent & { ownerId: string })[] = [];
  timers = new Map<string, SafetyTimer>();
  cache = new Map<string, { at: number; value: unknown }>();
  saved = new Map<string, SavedPlace & { ownerId: string }>();
  notifications: (AppNotification & { userId: string })[] = [];
  recents = new Map<string, RecentPlace & { ownerId: string }>();
  mealCheckins: MealCheckin[] = [];
  placeAlerts: { journeyId: string; placeKey: string; title: string; sentAt: string }[] = [];
  pushReplies: (NewPushReply & { ownerId: string; createdAt: string })[] = [];
  devices = new Map<string, { ownerId: string; platform: string; id?: string; updatedAt?: string }>();
  twoStepPhones = new Map<string, string>();
  twoStepSessions = new Set<string>();

  rejectHint(token: string): string | undefined {
    return token.split('.').length === 3
      ? 'This server is running in demo (memory) mode and only accepts dev tokens. Set DB_DRIVER=supabase in backend/.env and restart it.'
      : undefined;
  }

  async authenticate(token: string): Promise<AuthUser | null> {
    if (!token.startsWith('dev:') || token.length < 5) return null;
    const name = token.slice(4);
    return { id: `dev-${name}`, email: `${name}@example.test`, emailVerified: true, displayName: name };
  }

  async upsertProfile(user: AuthUser): Promise<Profile> {
    return (await this.registerProfile(user)).profile;
  }

  async listAdminIds(): Promise<string[]> {
    return [...this.profiles.values()].filter((p) => p.role === 'ADMIN').map((p) => p.id);
  }

  async registerProfile(user: AuthUser): Promise<{ profile: Profile; created: boolean }> {
    const existing = this.profiles.get(user.id);
    if (existing) return { profile: existing, created: false };
    const p: Profile & { email: string | null } = {
      id: user.id,
      email: user.email,
      displayName: user.displayName ?? '',
      phone: null,
      avatarUrl: null,
      countryCode: null,
      role: 'USER',
      createdAt: new Date().toISOString(),
    };
    this.profiles.set(user.id, p);
    return { profile: p, created: true };
  }

  async updateProfile(id: string, patch: ProfilePatch): Promise<Profile> {
    const p = this.profiles.get(id);
    if (!p) throw new Error('profile missing');
    const digits = (s: string | null) => s?.replace(/\D/g, '');
    if (patch.phone) {
      const wanted = digits(patch.phone);
      for (const o of this.profiles.values()) {
        if (o.id !== id && !o.deletionRequested && digits(o.phone) === wanted) throw phoneTaken();
      }
    }
    if (patch.displayName !== undefined) p.displayName = patch.displayName;
    if (patch.phone !== undefined) p.phone = patch.phone;
    if (patch.avatarUrl !== undefined) p.avatarUrl = patch.avatarUrl;
    if (patch.countryCode !== undefined) p.countryCode = patch.countryCode;
    return p;
  }

  async listUsersForAdmin(): Promise<AdminUser[]> {
    const journeys = [...this.journeys.values()];
    return [...this.profiles.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ deletionRequested, email, ...p }) => {
        const mine = journeys.filter((j) => j.ownerId === p.id);
        const count = (s: JourneyStatus) => mine.filter((j) => j.status === s).length;
        return {
          ...p,
          email: email ?? null,
          deletionRequested: !!deletionRequested,
          journeys: {
            total: mine.length,
            active: count('active'),
            overdue: count('overdue'),
            completed: count('completed'),
            cancelled: count('cancelled'),
            lastStartedAt: mine.map((j) => j.startedAt).sort().at(-1) ?? null,
          },
        };
      });
  }

  async getDisplayName(id: string): Promise<string> {
    return this.profiles.get(id)?.displayName ?? '';
  }

  async requestAccountDeletion(id: string): Promise<void> {
    const p = this.profiles.get(id);
    if (p) p.deletionRequested = true;
  }

  async listContacts(ownerId: string): Promise<Contact[]> {
    return [...this.contacts.values()]
      .filter((c) => c.ownerId === ownerId && c.status !== 'removed')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => ({ ...strip(c), avatarUrl: (c.contactUserId && this.profiles.get(c.contactUserId)?.avatarUrl) || null }));
  }

  async createContact(
    ownerId: string,
    input: { name: string; phone: string | null; email: string | null; inviteCode: string },
  ): Promise<Contact> {
    const c = { id: randomUUID(), ownerId, ...input, status: 'invited' as ContactStatus, createdAt: new Date().toISOString() };
    this.contacts.set(c.id, c);
    return strip(c);
  }

  async getContact(ownerId: string, id: string): Promise<Contact | null> {
    const c = this.contacts.get(id);
    return c && c.ownerId === ownerId ? strip(c) : null;
  }

  async updateContactStatus(ownerId: string, id: string, status: ContactStatus): Promise<Contact | null> {
    const c = this.contacts.get(id);
    if (!c || c.ownerId !== ownerId) return null;
    c.status = status;
    return strip(c);
  }

  async removeContactFromOpenJourneys(ownerId: string, contactId: string): Promise<void> {
    for (const j of this.journeys.values()) {
      if (j.ownerId === ownerId && OPEN.includes(j.status)) j.contactIds = j.contactIds.filter((id) => id !== contactId);
    }
  }

  async getInviteByCode(code: string): Promise<InviteInfo | null> {
    for (const c of this.contacts.values()) {
      if (c.inviteCode === code) return { contact: strip(c) as Contact, ownerId: c.ownerId, contactUserId: c.contactUserId ?? null };
    }
    return null;
  }

  async listPendingInvitesByEmail(email: string, excludeOwnerId: string): Promise<InviteInfo[]> {
    const want = email.toLowerCase();
    return [...this.contacts.values()]
      .filter((c) => c.email?.toLowerCase() === want && c.status === 'invited' && !c.contactUserId && c.ownerId !== excludeOwnerId)
      .map((c) => ({ contact: strip(c) as Contact, ownerId: c.ownerId, contactUserId: null }));
  }

  /** Set by tests. */
  appUrl: string | null = null;
  async getAppUrl(): Promise<string | null> {
    return this.appUrl;
  }

  async answerInvite(contactId: string, userId: string, status: 'accepted' | 'declined', name?: string): Promise<Contact | null> {
    const c = this.contacts.get(contactId);
    if (!c) return null;
    c.status = status;
    c.contactUserId = userId;
    if (name) c.name = name;
    return strip(c) as Contact;
  }

  async createNotification(userId: string, n: NewNotification): Promise<void> {
    this.notifications.push({
      id: randomUUID(),
      userId,
      type: n.type,
      title: n.title,
      body: n.body,
      data: n.data ?? {},
      read: false,
      createdAt: new Date().toISOString(),
    });
  }

  async listNotifications(userId: string, limit: number): Promise<AppNotification[]> {
    return this.notifications
      .filter((n) => n.userId === userId)
      .reverse() // two saved in the same millisecond: the later one still comes first
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(({ userId: _u, ...n }) => n);
  }

  async listNotificationsForAdmin(limit: number): Promise<AdminNotificationRow[]> {
    return [...this.notifications]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((n) => ({
        id: n.id,
        userId: n.userId,
        type: n.type,
        title: n.title,
        body: n.body,
        journeyId: typeof n.data.journeyId === 'string' ? n.data.journeyId : null,
        place: typeof n.data.place === 'string' ? n.data.place : null,
        read: n.read,
        createdAt: n.createdAt,
      }));
  }

  async listJourneysForAdmin(limit: number): Promise<(Journey & { ownerId: string })[]> {
    return [...this.journeys.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit)
      .map((j) => ({ ...strip(j), ownerId: j.ownerId }));
  }

  async countUnreadNotifications(userId: string): Promise<number> {
    return this.notifications.filter((n) => n.userId === userId && !n.read).length;
  }

  async markNotificationsRead(userId: string, ids?: string[]): Promise<void> {
    for (const n of this.notifications) {
      if (n.userId === userId && (!ids || ids.includes(n.id))) n.read = true;
    }
  }

  async listContactUserIds(ownerId: string, contactIds?: string[]): Promise<string[]> {
    return [...this.contacts.values()]
      .filter((c) => c.ownerId === ownerId && c.status === 'accepted' && c.contactUserId && (!contactIds || contactIds.includes(c.id)))
      .map((c) => c.contactUserId as string);
  }

  async optInWhatsApp(inviteCode: string, waId: string, nowIso: string): Promise<InviteInfo | null> {
    for (const c of this.contacts.values()) {
      if (c.inviteCode === inviteCode && c.status !== 'removed') {
        c.whatsapp = { id: waId, inAt: nowIso, outAt: null };
        return { contact: strip(c) as Contact, ownerId: c.ownerId, contactUserId: c.contactUserId ?? null };
      }
    }
    return null;
  }

  async optOutWhatsApp(waId: string, nowIso: string): Promise<number> {
    let n = 0;
    for (const c of this.contacts.values()) {
      if (c.whatsapp?.id === waId && c.whatsapp.inAt && !c.whatsapp.outAt) {
        c.whatsapp.outAt = nowIso;
        n++;
      }
    }
    return n;
  }

  async listWhatsAppRecipients(ownerId: string, contactIds?: string[]) {
    if (contactIds && contactIds.length === 0) return [];
    return [...this.contacts.values()]
      .filter(
        (c) =>
          c.ownerId === ownerId &&
          (c.status === 'invited' || c.status === 'accepted') &&
          c.whatsapp?.inAt &&
          !c.whatsapp.outAt &&
          (!contactIds || contactIds.includes(c.id)),
      )
      .map((c) => ({ contactId: c.id, name: c.name, waId: c.whatsapp!.id }));
  }

  async listRecentPlaces(ownerId: string, limit: number): Promise<RecentPlace[]> {
    // Most recent insertion wins ties at millisecond precision.
    return [...this.recents.values()].reverse()
      .filter((p) => p.ownerId === ownerId)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .slice(0, limit)
      .map(({ ownerId: _o, ...p }) => p);
  }

  async upsertRecentPlace(ownerId: string, p: NewRecentPlace): Promise<RecentPlace> {
    const same = [...this.recents.values()].find(
      (r) =>
        r.ownerId === ownerId &&
        ((p.googlePlaceId && r.googlePlaceId === p.googlePlaceId) || (Math.abs(r.lat - p.lat) < 1e-4 && Math.abs(r.lng - p.lng) < 1e-4)),
    );
    const now = new Date().toISOString();
    if (same) {
      same.useCount += 1;
      this.recents.delete(same.id);
      this.recents.set(same.id,same);
      same.lastUsedAt = now;
      same.name = p.name;
      same.address = p.address;
      const { ownerId: _o, ...out } = same;
      return out;
    }
    const row = { ...p, id: randomUUID(), useCount: 1, lastUsedAt: now, ownerId };
    this.recents.set(row.id, row);
    const { ownerId: _o, ...out } = row;
    return out;
  }

  async clearRecentPlaces(ownerId: string): Promise<void> {
    for (const [id, p] of this.recents) if (p.ownerId === ownerId) this.recents.delete(id);
  }

  async listSavedPlaces(ownerId: string): Promise<SavedPlace[]> {
    return [...this.saved.values()]
      .filter((p) => p.ownerId === ownerId)
      .map(({ ownerId: _o, ...p }) => p);
  }

  async createSavedPlace(ownerId: string, p: NewSavedPlace): Promise<SavedPlace> {
    const row = { ...p, id: randomUUID(), createdAt: new Date().toISOString(), ownerId };
    this.saved.set(row.id, row);
    const { ownerId: _o, ...out } = row;
    return out;
  }

  async deleteSavedPlace(ownerId: string, id: string): Promise<boolean> {
    const p = this.saved.get(id);
    if (!p || p.ownerId !== ownerId) return false;
    return this.saved.delete(id);
  }

  async listTrustedBy(userId: string): Promise<{ ownerId: string; since: string }[]> {
    return [...this.contacts.values()]
      .filter((c) => c.contactUserId === userId && c.status === 'accepted')
      .map((c) => ({ ownerId: c.ownerId, since: new Date().toISOString() }));
  }

  async listFollowing(userId: string): Promise<FollowedJourney[]> {
    const mine = [...this.contacts.values()].filter((c) => c.contactUserId === userId && c.status === 'accepted');
    const out: FollowedJourney[] = [];
    for (const j of this.journeys.values()) {
      if (!OPEN.includes(j.status)) continue;
      const owner = mine.find((c) => c.ownerId === j.ownerId && j.contactIds.includes(c.id));
      if (!owner) continue;
      const last = await this.getLastLocation(j.id);
      out.push({
        journeyId: j.id,
        travellerName: this.profiles.get(j.ownerId)?.displayName ?? 'Traveller',
        travellerAvatarUrl: this.profiles.get(j.ownerId)?.avatarUrl ?? null,
        destinationName: j.destinationName,
        status: j.status,
        expectedArrival: j.expectedArrival,
        startedAt: j.startedAt,
        vehicle: j.vehicle,
        note: j.note,
        mode: j.mode,
        destinationLat: j.destinationLat,
        destinationLng: j.destinationLng,
        routePolyline: j.liveRoutePolyline ?? j.routePolyline,
        routeSteps: j.routeSteps,
        vehicleImageUrl: j.vehicleImageUrl,
        lastLocation: last ? { lat: last.lat, lng: last.lng, recordedAt: last.recordedAt } : null,
      });
    }
    return out;
  }

  async getOpenJourney(ownerId: string): Promise<Journey | null> {
    for (const j of this.journeys.values()) if (j.ownerId === ownerId && OPEN.includes(j.status)) return strip(j);
    return null;
  }

  async createJourney(ownerId: string, input: NewJourney): Promise<Journey> {
    const j = {
      id: randomUUID(),
      ownerId,
      ...input,
      status: 'active' as JourneyStatus,
      startedAt: new Date().toISOString(),
      arrivedAt: null,
      endedAt: null,
      lastProgressAt: input.updateIntervalMinutes ? new Date().toISOString() : null,
    };
    this.journeys.set(j.id, j);
    return strip(j);
  }

  async createJourneyPass(p: Omit<JourneyPass, 'id' | 'createdAt'>): Promise<{ pass: JourneyPass; created: boolean }> {
    const existing = this.passes.find((x) => x.paymentId === p.paymentId);
    if (existing) return { pass: { ...existing }, created: false };
    const pass: JourneyPass = { ...p, id: randomUUID(), createdAt: new Date().toISOString() };
    this.passes.push(pass);
    return { pass: { ...pass }, created: true };
  }

  async listJourneyPasses(userId: string): Promise<JourneyPass[]> {
    return this.passes
      .filter((p) => p.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => ({ ...p }));
  }

  async setJourneyPass(journeyId: string, passId: string | null): Promise<void> {
    const j = this.journeys.get(journeyId);
    if (j) j.passId = passId;
  }

  async countJourneysByPass(userId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const j of this.journeys.values()) {
      if (j.ownerId !== userId || !j.passId || j.status === 'cancelled') continue;
      out[j.passId] = (out[j.passId] ?? 0) + 1;
    }
    return out;
  }

  async countFreeJourneysSince(userId: string, sinceIso: string): Promise<number> {
    let n = 0;
    for (const j of this.journeys.values()) {
      if (j.ownerId === userId && !j.passId && j.status !== 'cancelled' && j.startedAt >= sinceIso) n++;
    }
    return n;
  }

  async claimProgressUpdate(journeyId: string, previous: string | null, nowIso: string): Promise<boolean> {
    const j = this.journeys.get(journeyId);
    if (!j || j.lastProgressAt !== previous) return false;
    j.lastProgressAt = nowIso;
    return true;
  }

  async getJourney(ownerId: string, id: string): Promise<Journey | null> {
    const j = this.journeys.get(id);
    return j && j.ownerId === ownerId ? strip(j) : null;
  }

  async getJourneyByTrackToken(token: string): Promise<{ journey: Journey; ownerId: string } | null> {
    for (const j of this.journeys.values()) if (j.trackToken === token) return { journey: strip(j), ownerId: j.ownerId };
    return null;
  }

  async getAvatarUrls(userIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of userIds) {
      const url = this.profiles.get(id)?.avatarUrl;
      if (url) out.set(id, url);
    }
    return out;
  }

  async getJourneyForWatch(id: string): Promise<{ journey: Journey; ownerId: string } | null> {
    const j = this.journeys.get(id);
    return j ? { journey: strip(j), ownerId: j.ownerId } : null;
  }

  async listJourneys(ownerId: string, opts: ListJourneysOptions): Promise<Journey[]> {
    return [...this.journeys.values()]
      .filter((j) => j.ownerId === ownerId)
      .filter((j) => !opts.status || opts.status.includes(j.status))
      .filter((j) => !opts.before || j.startedAt < opts.before)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, opts.limit)
      .map(strip);
  }

  async updateJourney(ownerId: string, id: string, patch: JourneyPatch, fromStatuses: JourneyStatus[]): Promise<Journey | null> {
    const j = this.journeys.get(id);
    if (!j || j.ownerId !== ownerId || !fromStatuses.includes(j.status)) return null;
    Object.assign(j, patch);
    return strip(j);
  }

  async markOverdue(nowIso: string): Promise<number> {
    let n = 0;
    for (const j of this.journeys.values()) {
      const due = new Date(j.expectedArrival).getTime() + j.graceMinutes * 60_000;
      if (j.status === 'active' && due < new Date(nowIso).getTime()) {
        j.status = 'overdue';
        n++;
      }
    }
    return n;
  }

  async listOpenJourneysForSweep(): Promise<(Journey & { ownerId: string })[]> {
    return [...this.journeys.values()].filter((j) => OPEN.includes(j.status)).map((j) => ({ ...j }));
  }

  async claimStaleAlert(journeyId: string, previous: string | null, nowIso: string): Promise<boolean> {
    const j = this.journeys.get(journeyId);
    if (!j || (j.staleAlertAt ?? null) !== previous) return false;
    j.staleAlertAt = nowIso;
    return true;
  }

  async setSharingPaused(journeyId: string, paused: boolean): Promise<void> {
    const j = this.journeys.get(journeyId);
    if (j) j.sharingPaused = paused;
  }

  async setLiveRoute(journeyId: string, polyline: string): Promise<boolean> {
    const j = this.journeys.get(journeyId);
    if (!j || j.sharingPaused || !OPEN.includes(j.status)) return false;
    j.liveRoutePolyline = polyline;
    return true;
  }

  async addLocationPoints(journeyId: string, points: LocationPoint[]): Promise<void> {
    const list = this.points.get(journeyId) ?? [];
    list.push(...points);
    this.points.set(journeyId, list);
  }

  private companions = new Map<string, Companion>();
  async companion(id: string) { return { ...(this.companions.get(id) ?? {version: 0}) }; }
  async saveCompanion(id: string, state: Companion) {
    if ((this.companions.get(id)?.version ?? 0) !== state.version) return false;
    this.companions.set(id,{...state, version: state.version + 1});
    return true;
  }
  async recentFixes(id: string, since: string) {
    return (this.points.get(id) ?? []).filter(p => p.recordedAt >= since).sort((a,b) => b.recordedAt.localeCompare(a.recordedAt));
  }
  async getLastLocation(journeyId: string): Promise<LocationPoint | null> {
    const list = this.points.get(journeyId) ?? [];
    return [...list].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))[0] ?? null;
  }

  async createWatchLink(link: Omit<WatchLink, 'revokedAt'>): Promise<WatchLink> {
    const l: WatchLink = { ...link, revokedAt: null };
    this.links.set(l.token, l);
    return l;
  }

  async revokeWatchLinks(journeyId: string, ownerId: string): Promise<string[]> {
    const off: string[] = [];
    for (const l of this.links.values()) {
      if (l.journeyId !== journeyId || l.ownerId !== ownerId || l.revokedAt) continue;
      l.revokedAt = new Date().toISOString();
      off.push(l.token);
    }
    return off;
  }

  async getWatchLink(token: string): Promise<WatchLink | null> {
    return this.links.get(token) ?? null;
  }

  async createSos(ownerId: string, input: { journeyId: string | null; lat: number | null; lng: number | null }): Promise<SosEvent> {
    const e = { id: randomUUID(), ownerId, journeyId: input.journeyId, createdAt: new Date().toISOString() };
    this.sos.push(e);
    return { id: e.id, journeyId: e.journeyId, createdAt: e.createdAt };
  }

  async setSafetyTimer(timer: Omit<SafetyTimer, 'alertedAt'>): Promise<void> {
    this.timers.set(timer.ownerId, { ...timer, alertedAt: null });
  }

  async listExpiredSafetyTimers(nowIso: string): Promise<SafetyTimer[]> {
    return [...this.timers.values()].filter((t) => !t.alertedAt && Date.parse(t.endsAt) <= Date.parse(nowIso)).map((t) => ({ ...t }));
  }

  async claimSafetyTimer(ownerId: string, endsAt: string, nowIso: string): Promise<boolean> {
    const t = this.timers.get(ownerId);
    if (!t || t.alertedAt || t.endsAt !== endsAt) return false;
    t.alertedAt = nowIso;
    return true;
  }

  async releaseSafetyTimer(ownerId: string, endsAt: string): Promise<void> {
    const t = this.timers.get(ownerId);
    if (t && t.endsAt === endsAt) t.alertedAt = null;
  }

  async getCache(key: string, maxAgeMs: number): Promise<unknown | null> {
    const hit = this.cache.get(key);
    return hit && Date.now() - hit.at <= maxAgeMs ? hit.value : null;
  }

  async setCache(key: string, value: unknown): Promise<void> {
    this.cache.set(key, { at: Date.now(), value });
  }

  async claimMealCheckin(input: { journeyId: string; ownerId: string; meal: Meal; localDay: string; askedAt: string }): Promise<MealCheckin | null> {
    if (this.mealCheckins.some((m) => m.journeyId === input.journeyId && m.meal === input.meal && m.localDay === input.localDay)) return null;
    const row: MealCheckin = { id: randomUUID(), ...input, answeredAt: null, answer: null, replyText: null, photoUrl: null };
    this.mealCheckins.push(row);
    return { ...row };
  }

  async findMealCheckin(journeyId: string, meal: Meal, localDay: string): Promise<MealCheckin | null> {
    const row = this.mealCheckins.find((m) => m.journeyId === journeyId && m.meal === meal && m.localDay === localDay);
    return row ? { ...row } : null;
  }

  async listPlaceAlerts(journeyId: string): Promise<PlaceAlertRecord[]> {
    return this.placeAlerts.filter((a) => a.journeyId === journeyId).map((a) => ({ placeKey: a.placeKey, sentAt: a.sentAt }));
  }

  async recordPlaceAlert(journeyId: string, placeKey: string, title: string, sentAt: string): Promise<boolean> {
    if (this.placeAlerts.some((a) => a.journeyId === journeyId && a.placeKey === placeKey)) return false;
    this.placeAlerts.push({ journeyId, placeKey, title, sentAt });
    return true;
  }

  async getMealCheckin(id: string): Promise<MealCheckin | null> {
    const row = this.mealCheckins.find((m) => m.id === id);
    return row ? { ...row } : null;
  }

  async recordMealAnswer(
    id: string,
    ownerId: string,
    a: { answer: MealAnswerKind; replyText: string | null; photoUrl: string | null; answeredAt: string },
  ): Promise<MealCheckin | null> {
    const row = this.mealCheckins.find((m) => m.id === id && m.ownerId === ownerId);
    if (!row) return null;
    row.answer = a.answer;
    row.answeredAt = a.answeredAt;
    row.replyText = a.replyText ?? row.replyText;
    row.photoUrl = a.photoUrl ?? row.photoUrl;
    return { ...row };
  }

  async savePushReply(ownerId: string, input: NewPushReply): Promise<void> {
    if (this.pushReplies.some((r) => r.ownerId === ownerId && r.clientId === input.clientId)) return;
    this.pushReplies.push({ ...input, ownerId, createdAt: new Date().toISOString() });
  }

  async getSafetyTimer(ownerId: string): Promise<SafetyTimer | null> {
    return this.timers.get(ownerId) ?? null;
  }

  async clearSafetyTimer(ownerId: string): Promise<SafetyTimer | null> {
    const t = this.timers.get(ownerId) ?? null;
    this.timers.delete(ownerId);
    return t;
  }

  async upsertDevice(ownerId: string, platform: 'ios' | 'android' | 'web', pushToken: string): Promise<void> {
    const known = this.devices.get(pushToken);
    this.devices.set(pushToken, { ownerId, platform, id: known?.id ?? randomUUID(), updatedAt: new Date().toISOString() });
  }

  subscriptions = new Map<string, Subscription>();
  passes: JourneyPass[] = [];
  tickets = new Map<string, BillingTicket>();
  coupons = new Map<string, Coupon>();
  checkouts: { userId: string; email: string; planKey: PlanKey; sessionId: string | null; at: string }[] = [];
  households = new Map<string, Household>();

  systemSetting: SystemSetting | null = { livePayments: false, updatedAt: new Date().toISOString(), updatedBy: null };

  async getSystemSetting(): Promise<SystemSetting | null> {
    return this.systemSetting && { ...this.systemSetting };
  }

  async setLivePayments(live: boolean, adminId: string): Promise<SystemSetting> {
    this.systemSetting = { livePayments: live, updatedAt: new Date().toISOString(), updatedBy: adminId };
    return { ...this.systemSetting };
  }

  async getSubscription(userId: string): Promise<Subscription | null> {
    return this.subscriptions.get(userId) ?? null;
  }

  async getSubscriptionByDodoId(id: string): Promise<Subscription | null> {
    return [...this.subscriptions.values()].find((s) => s.dodoSubscriptionId === id) ?? null;
  }

  async upsertSubscription(sub: Subscription): Promise<void> {
    this.subscriptions.set(sub.userId, { ...sub });
  }

  async createCoupon(c: Omit<Coupon, 'id' | 'createdAt'> & { createdBy: string }): Promise<Coupon> {
    const { createdBy: _by, ...rest } = c;
    const coupon: Coupon = { ...rest, id: randomUUID(), createdAt: new Date().toISOString() };
    this.coupons.set(coupon.id, coupon);
    return { ...coupon };
  }

  async listCoupons(): Promise<Coupon[]> {
    return [...this.coupons.values()].map((c) => ({ ...c })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getCoupon(id: string): Promise<Coupon | null> {
    const c = this.coupons.get(id);
    return c ? { ...c } : null;
  }

  async getCouponByCode(code: string): Promise<Coupon | null> {
    const c = [...this.coupons.values()].find((x) => x.code === code);
    return c ? { ...c } : null;
  }

  async endCoupon(id: string): Promise<Coupon | null> {
    const c = this.coupons.get(id);
    if (!c) return null;
    c.active = false;
    return { ...c };
  }

  async createBillingTicket(t: BillingTicket): Promise<void> {
    this.tickets.set(t.tokenHash, { ...t });
  }

  async getBillingTicket(tokenHash: string): Promise<BillingTicket | null> {
    return this.tickets.get(tokenHash) ?? null;
  }

  async deleteExpiredBillingTickets(nowIso: string): Promise<void> {
    for (const [k, t] of this.tickets) if (t.expiresAt < nowIso) this.tickets.delete(k);
  }

  async recordCheckout(c: { userId: string; email: string; planKey: PlanKey; sessionId: string | null }): Promise<void> {
    this.checkouts.push({ ...c, at: new Date().toISOString() });
  }

  async findLatestCheckoutByEmail(email: string, sinceIso: string): Promise<{ userId: string; planKey: PlanKey } | null> {
    const found = this.checkouts
      .filter((c) => c.email.toLowerCase() === email.toLowerCase() && c.at >= sinceIso)
      .sort((a, b) => b.at.localeCompare(a.at))[0];
    return found ? { userId: found.userId, planKey: found.planKey } : null;
  }

  family = new Map<string, FamilyMember>();

  async listFamilyMembers(ownerId: string): Promise<FamilyMember[]> {
    return [...this.family.values()]
      .filter((m) => m.ownerId === ownerId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((m) => ({ ...m }));
  }

  async addFamilyMember(ownerId: string, email: string): Promise<FamilyMember> {
    const m: FamilyMember = {
      id: randomUUID(),
      ownerId,
      email: email.toLowerCase(),
      memberUserId: null,
      status: 'invited',
      createdAt: new Date().toISOString(),
      acceptedAt: null,
    };
    this.family.set(m.id, m);
    return { ...m };
  }

  async getFamilyMember(id: string): Promise<FamilyMember | null> {
    const m = this.family.get(id);
    return m ? { ...m } : null;
  }

  async listFamilyInvitesByEmail(email: string): Promise<FamilyMember[]> {
    return [...this.family.values()]
      .filter((m) => m.status === 'invited' && m.email === email.toLowerCase())
      .map((m) => ({ ...m }));
  }

  async getFamilyMembershipOf(userId: string): Promise<FamilyMember | null> {
    const m = [...this.family.values()].find((x) => x.status === 'accepted' && x.memberUserId === userId);
    return m ? { ...m } : null;
  }

  async answerFamilyInvite(id: string, userId: string, status: 'accepted' | 'declined'): Promise<FamilyMember | null> {
    const m = this.family.get(id);
    if (!m || m.status !== 'invited') return null;
    m.status = status;
    m.memberUserId = userId;
    m.acceptedAt = status === 'accepted' ? new Date().toISOString() : null;
    return { ...m };
  }

  async cancelFamilyInvite(ownerId: string, id: string): Promise<FamilyMember | null> {
    const m = this.family.get(id);
    if (!m || m.ownerId !== ownerId || m.status !== 'invited') return null;
    m.status = 'cancelled';
    return { ...m };
  }

  async getHousehold(ownerId: string): Promise<Household | null> {
    const h = this.households.get(ownerId);
    return h ? { ...h, contactIds: [...h.contactIds] } : null;
  }

  async saveHousehold(ownerId: string, name: string, contactIds: string[]): Promise<Household> {
    const h: Household = { name, contactIds: [...new Set(contactIds)], updatedAt: new Date().toISOString() };
    this.households.set(ownerId, h);
    return { ...h, contactIds: [...h.contactIds] };
  }

  async deleteHousehold(ownerId: string): Promise<void> {
    this.households.delete(ownerId);
  }

  async listPushTokens(ownerId: string): Promise<string[]> {
    return [...this.devices].filter(([, d]) => d.ownerId === ownerId).map(([token]) => token);
  }

  async listDevicesForAdmin(ownerId: string): Promise<AdminDevice[]> {
    return [...this.devices]
      .filter(([, d]) => d.ownerId === ownerId)
      .map(([token, d]) => ({
        id: d.id ?? token,
        platform: d.platform as AdminDevice['platform'],
        updatedAt: d.updatedAt ?? new Date(0).toISOString(),
        pushToken: token,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async deletePushToken(pushToken: string, ownerId?: string): Promise<void> {
    const d = this.devices.get(pushToken);
    if (d && (ownerId === undefined || d.ownerId === ownerId)) this.devices.delete(pushToken);
  }

  async getTwoStepPhone(userId: string): Promise<string | null> {
    return this.twoStepPhones.get(userId) ?? null;
  }

  async saveTwoStepPhone(userId: string, phone: string): Promise<void> {
    if (!this.twoStepPhones.has(userId)) this.twoStepPhones.set(userId, phone);
  }

  async isTwoStepConfirmed(userId: string, sessionKey: string): Promise<boolean> {
    return this.twoStepSessions.has(`${userId}:${sessionKey}`);
  }

  async confirmTwoStep(userId: string, sessionKey: string): Promise<void> {
    this.twoStepSessions.add(`${userId}:${sessionKey}`);
  }
}

function strip<T extends { ownerId?: string; whatsapp?: { inAt: string | null; outAt: string | null } }>(
  v: T,
): Omit<T, 'ownerId' | 'whatsapp'> & { whatsappOptedIn?: boolean } {
  const { ownerId: _ownerId, whatsapp, ...rest } = v;
  // The number itself stays on the server; the app only learns whether the contact is on.
  return whatsapp === undefined ? rest : { ...rest, whatsappOptedIn: !!whatsapp.inAt && !whatsapp.outAt };
}
