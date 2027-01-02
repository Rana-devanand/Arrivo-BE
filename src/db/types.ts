import type { Companion } from '../domain/companion.js';
import type {
  FamilyMember,
  AdminDevice,
  MealAnswerKind,
  PlaceAlertRecord,
  MealCheckin,
  Meal,
  NewPushReply,
  AdminNotificationRow,
  AdminUser,
  AuthUser,
  BillingTicket,
  Coupon,
  Household,
  PlanKey,
  JourneyPass,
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

export interface ProfilePatch {
  displayName?: string;
  phone?: string | null;
  avatarUrl?: string | null;
  countryCode?: string | null;
}

export interface JourneyPatch {
  status?: JourneyStatus;
  expectedArrival?: string;
  arrivedAt?: string | null;
  endedAt?: string | null;
}

export interface ListJourneysOptions {
  status?: JourneyStatus[];
  limit: number;
  /** ISO timestamp: only journeys started before this. */
  before?: string;
}

/**
 * Everything the API needs from storage. Authorization is enforced by always
 * scoping to `ownerId`. Implemented by Supabase (real) and memory (demo/tests).
 */
export interface Db {
  authenticate(token: string): Promise<AuthUser | null>;

  upsertProfile(user: AuthUser): Promise<Profile>;
  /**
   * Like `upsertProfile`, and also says whether this very call created the profile: the person's first ever
   * sign-in. Exactly one call reports `created` for a person, even when several requests arrive together.
   */
  registerProfile(user: AuthUser): Promise<{ profile: Profile; created: boolean }>;
  /** The ids of everyone with the ADMIN role. */
  listAdminIds(): Promise<string[]>;
  /** Throws 409 `phone_taken` when the number belongs to another account. */
  updateProfile(id: string, patch: ProfilePatch): Promise<Profile>;
  /** Everyone, newest first, with journey counts. Only the admin routes call this. */
  listUsersForAdmin(): Promise<AdminUser[]>;
  /** Everyone's notifications, newest first. Admin routes only. */
  listNotificationsForAdmin(limit: number): Promise<AdminNotificationRow[]>;
  /** Everyone's journeys, newest first. Admin routes only. */
  listJourneysForAdmin(limit: number): Promise<(Journey & { ownerId: string })[]>;
  getDisplayName(id: string): Promise<string>;
  requestAccountDeletion(id: string): Promise<void>;

  listContacts(ownerId: string): Promise<Contact[]>;
  createContact(
    ownerId: string,
    input: { name: string; phone: string | null; email: string | null; inviteCode: string },
  ): Promise<Contact>;
  getContact(ownerId: string, id: string): Promise<Contact | null>;
  updateContactStatus(ownerId: string, id: string, status: ContactStatus): Promise<Contact | null>;
  removeContactFromOpenJourneys(ownerId: string, contactId: string): Promise<void>;
  getInviteByCode(code: string): Promise<InviteInfo | null>;
  /** Open invitations addressed to this email that nobody has answered yet. */
  listPendingInvitesByEmail(email: string, excludeOwnerId: string): Promise<InviteInfo[]>;
  /** Links the invited person to the contact and sets accepted or declined. [name] replaces the contact's name. */
  answerInvite(contactId: string, userId: string, status: 'accepted' | 'declined', name?: string): Promise<Contact | null>;
  /** Where people get the app: the `arrivo_app_url` secret in Supabase Vault. Null when it is not set. */
  getAppUrl(): Promise<string | null>;
  listFollowing(userId: string): Promise<FollowedJourney[]>;
  /** People whose trusted contact I am (they invited me and I accepted). */
  listTrustedBy(userId: string): Promise<{ ownerId: string; since: string }[]>;

  listSavedPlaces(ownerId: string): Promise<SavedPlace[]>;
  createSavedPlace(ownerId: string, input: NewSavedPlace): Promise<SavedPlace>;
  deleteSavedPlace(ownerId: string, id: string): Promise<boolean>;

  createNotification(userId: string, n: NewNotification): Promise<void>;
  listNotifications(userId: string, limit: number): Promise<AppNotification[]>;
  countUnreadNotifications(userId: string): Promise<number>;
  /** Marks the given ids read, or everything when [ids] is not given. */
  markNotificationsRead(userId: string, ids?: string[]): Promise<void>;
  /** User ids of accepted contacts that have the app. Limited to [contactIds] when given. */
  listContactUserIds(ownerId: string, contactIds?: string[]): Promise<string[]>;
  /**
   * The contact with this invite code agrees to WhatsApp updates from [waId] (the number WhatsApp
   * reports, digits only). Null when no contact has the code.
   */
  optInWhatsApp(inviteCode: string, waId: string, nowIso: string): Promise<InviteInfo | null>;
  /** Switches WhatsApp updates off for every contact that uses this number. Returns how many were on. */
  optOutWhatsApp(waId: string, nowIso: string): Promise<number>;
  /** Contacts that agreed to WhatsApp updates and have not stopped them. Limited to [contactIds] when given. */
  listWhatsAppRecipients(ownerId: string, contactIds?: string[]): Promise<{ contactId: string; name: string; waId: string }[]>;

  listRecentPlaces(ownerId: string, limit: number): Promise<RecentPlace[]>;
  /** Adds the place, or bumps its use count when it is already there. */
  upsertRecentPlace(ownerId: string, p: NewRecentPlace): Promise<RecentPlace>;
  clearRecentPlaces(ownerId: string): Promise<void>;

  getOpenJourney(ownerId: string): Promise<Journey | null>;
  createJourney(ownerId: string, input: NewJourney): Promise<Journey>;
  getJourney(ownerId: string, id: string): Promise<Journey | null>;
  getJourneyByTrackToken(token: string): Promise<{ journey: Journey; ownerId: string } | null>;
  /** Profile photos by user id (only users that have one). */
  getAvatarUrls(userIds: string[]): Promise<Map<string, string>>;
  getJourneyForWatch(id: string): Promise<{ journey: Journey; ownerId: string } | null>;
  listJourneys(ownerId: string, opts: ListJourneysOptions): Promise<Journey[]>;
  /** Applies the patch only if the journey is currently in one of `fromStatuses`. Returns null otherwise. */
  updateJourney(ownerId: string, id: string, patch: JourneyPatch, fromStatuses: JourneyStatus[]): Promise<Journey | null>;
  markOverdue(nowIso: string): Promise<number>;
  /** Every journey in progress (any owner), for the scheduled sweep. */
  listOpenJourneysForSweep(): Promise<(Journey & { ownerId: string })[]>;
  /** Compare-and-set like [claimProgressUpdate], so one quiet spell is reported once. */
  claimStaleAlert(journeyId: string, previous: string | null, nowIso: string): Promise<boolean>;
  setSharingPaused(journeyId: string, paused: boolean): Promise<void>;
  /** Saves the route contacts see. False (and nothing saved) while sharing is paused or once the journey ended. */
  setLiveRoute(journeyId: string, polyline: string): Promise<boolean>;
  /**
   * Takes the right to send the next progress update: succeeds only if
   * `lastProgressAt` still equals [previous], so concurrent callers send once.
   */
  claimProgressUpdate(journeyId: string, previous: string | null, nowIso: string): Promise<boolean>;

  addLocationPoints(journeyId: string, points: LocationPoint[]): Promise<void>;
  companion(id: string): Promise<Companion>;
  saveCompanion(id: string, state: Companion): Promise<boolean>;
  recentFixes(id: string, since: string): Promise<LocationPoint[]>;
  getLastLocation(journeyId: string): Promise<LocationPoint | null>;

  createWatchLink(link: Omit<WatchLink, 'revokedAt'>): Promise<WatchLink>;
  /** Turns the links off and returns the tokens that were on. */
  revokeWatchLinks(journeyId: string, ownerId: string): Promise<string[]>;
  getWatchLink(token: string): Promise<WatchLink | null>;

  createSos(ownerId: string, input: { journeyId: string | null; lat: number | null; lng: number | null }): Promise<SosEvent>;

  /** Shared lookup cache (places and areas, never people). Null when missing or older than [maxAgeMs]. */
  getCache(key: string, maxAgeMs: number): Promise<unknown | null>;
  setCache(key: string, value: unknown): Promise<void>;

  /** Starts it, in place of an earlier one. */
  setSafetyTimer(timer: Omit<SafetyTimer, 'alertedAt'>): Promise<void>;
  getSafetyTimer(ownerId: string): Promise<SafetyTimer | null>;
  /** Removes it and returns what it was, so the caller knows whether the contacts had been told. */
  clearSafetyTimer(ownerId: string): Promise<SafetyTimer | null>;
  /** Timers that ran out and whose contacts were not told yet. */
  listExpiredSafetyTimers(nowIso: string): Promise<SafetyTimer[]>;
  /** Marks the contacts as told. False when it was stopped, restarted or claimed meanwhile. */
  claimSafetyTimer(ownerId: string, endsAt: string, nowIso: string): Promise<boolean>;
  /** Undoes a claim, when nobody could be told. */
  releaseSafetyTimer(ownerId: string, endsAt: string): Promise<void>;

  upsertDevice(ownerId: string, platform: 'ios' | 'android' | 'web', pushToken: string): Promise<void>;
  /** Records that this meal was asked about today. Null when it already was (the question is sent once per meal per day). */
  claimMealCheckin(input: { journeyId: string; ownerId: string; meal: Meal; localDay: string; askedAt: string }): Promise<MealCheckin | null>;
  /** Places already told about on this journey, oldest first. */
  listPlaceAlerts(journeyId: string): Promise<PlaceAlertRecord[]>;
  /** Remembers a place was told about. False when it already was (two uploads at once tell once). */
  recordPlaceAlert(journeyId: string, placeKey: string, title: string, sentAt: string): Promise<boolean>;
  getMealCheckin(id: string): Promise<MealCheckin | null>;
  /** The question already asked for this journey, meal and local day (used by the admin test). */
  findMealCheckin(journeyId: string, meal: Meal, localDay: string): Promise<MealCheckin | null>;
  /** Saves an answer. A later answer adds to the earlier one (a reply, then a photo). Null when it is not this person's. */
  recordMealAnswer(
    id: string,
    ownerId: string,
    a: { answer: MealAnswerKind; replyText: string | null; photoUrl: string | null; answeredAt: string },
  ): Promise<MealCheckin | null>;
  /** Saves an answer to a notification with buttons. The same [NewPushReply.clientId] from the same person is saved once. */
  savePushReply(ownerId: string, input: NewPushReply): Promise<void>;
  /**
   * Saves a journey pass. A payment that already made a pass makes no second one: the existing pass comes
   * back with `created: false` (webhooks are sent more than once).
   */
  createJourneyPass(p: Omit<JourneyPass, 'id' | 'createdAt'>): Promise<{ pass: JourneyPass; created: boolean }>;
  /** Every pass this person bought, newest first. */
  listJourneyPasses(userId: string): Promise<JourneyPass[]>;
  /** Remembers which pass a journey was paid from (null: the free allowance or unlimited access). */
  setJourneyPass(journeyId: string, passId: string | null): Promise<void>;
  /** Journeys started on each pass, not counting cancelled ones, by pass id. */
  countJourneysByPass(userId: string): Promise<Record<string, number>>;
  /** Journeys started since [sinceIso] on no pass (the free ones), not counting cancelled ones. */
  countFreeJourneysSince(userId: string, sinceIso: string): Promise<number>;
  /** System-wide settings (live or test payments). Null when the row is missing. */
  getSystemSetting(): Promise<SystemSetting | null>;
  setLivePayments(live: boolean, adminId: string): Promise<SystemSetting>;

  getSubscription(userId: string): Promise<Subscription | null>;
  getSubscriptionByDodoId(dodoSubscriptionId: string): Promise<Subscription | null>;
  upsertSubscription(sub: Subscription): Promise<void>;

  createBillingTicket(t: BillingTicket): Promise<void>;
  getBillingTicket(tokenHash: string): Promise<BillingTicket | null>;
  deleteExpiredBillingTickets(nowIso: string): Promise<void>;
  /** Remembers a checkout we started, to tie the payment back to the person. */
  recordCheckout(c: { userId: string; email: string; planKey: PlanKey; sessionId: string | null }): Promise<void>;
  /** The newest checkout started with this email since [sinceIso]. */
  findLatestCheckoutByEmail(email: string, sinceIso: string): Promise<{ userId: string; planKey: PlanKey } | null>;

  /** Discount offers (coupons). Only the admin routes write them; signed-in people read the live ones. */
  createCoupon(c: Omit<Coupon, 'id' | 'createdAt'> & { createdBy: string }): Promise<Coupon>;
  /** Every offer, newest first. */
  listCoupons(): Promise<Coupon[]>;
  getCoupon(id: string): Promise<Coupon | null>;
  getCouponByCode(code: string): Promise<Coupon | null>;
  /** Marks the offer as ended early. Returns it, or null when there is no such offer. */
  endCoupon(id: string): Promise<Coupon | null>;

  /** Arrivo Plus Family: everyone the owner invited, newest last (cancelled ones too). */
  listFamilyMembers(ownerId: string): Promise<FamilyMember[]>;
  addFamilyMember(ownerId: string, email: string): Promise<FamilyMember>;
  getFamilyMember(id: string): Promise<FamilyMember | null>;
  /** Pending invitations for this email (lower case). */
  listFamilyInvitesByEmail(email: string): Promise<FamilyMember[]>;
  /** The Family this person accepted, if any. */
  getFamilyMembershipOf(userId: string): Promise<FamilyMember | null>;
  /** Only an invitation still waiting changes; returns null otherwise. */
  answerFamilyInvite(id: string, userId: string, status: 'accepted' | 'declined'): Promise<FamilyMember | null>;
  /** The owner withdraws an invitation nobody answered yet. Null when it cannot. */
  cancelFamilyInvite(ownerId: string, id: string): Promise<FamilyMember | null>;

  getHousehold(ownerId: string): Promise<Household | null>;
  /** Creates or replaces the owner's household. */
  saveHousehold(ownerId: string, name: string, contactIds: string[]): Promise<Household>;
  deleteHousehold(ownerId: string): Promise<void>;

  listPushTokens(ownerId: string): Promise<string[]>;
  /** The phones registered for a person, newest first, for the admin push test. */
  listDevicesForAdmin(ownerId: string): Promise<AdminDevice[]>;
  /** Removes the token. With [ownerId] only that person's copy goes (sign-out). */
  deletePushToken(pushToken: string, ownerId?: string): Promise<void>;

  /** The phone confirmed for two-step sign-in (E.164), or null before the first time. */
  getTwoStepPhone(userId: string): Promise<string | null>;
  /** Saves the number the first time it is confirmed. Does nothing if one is already saved. */
  saveTwoStepPhone(userId: string, phone: string): Promise<void>;
  /** Whether this sign-in session has entered its SMS code. */
  isTwoStepConfirmed(userId: string, sessionKey: string): Promise<boolean>;
  confirmTwoStep(userId: string, sessionKey: string): Promise<void>;

  /** Optional: a hint shown to the client when a token is rejected. */
  rejectHint?(token: string): string | undefined;
}
